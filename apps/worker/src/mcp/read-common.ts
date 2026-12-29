import { decodeIndexCursor, encodeIndexCursor, newIndexCursor } from "./cursor";
import { toolError } from "./errors";
import { openPage, PageKeyUnavailable, sealPage } from "./read-page-token";
import { currentConversationPredicate } from "./scope";
import { buildSnapshot, fingerprintOf } from "./snapshot";
import { isToolResultWithinLimit } from "./tool-wire";
import type { McpToolCallContext } from "./tools";
import type { McpErrorCode, McpSnapshotObject, McpToolResult } from "./types";
export type C = McpToolCallContext;
export type R = Record<string, unknown>;
export type V = string | number | null;
export type Row = Record<string, V>;
export class Refusal {
  constructor(readonly code: McpErrorCode) {}
}
export function reject(code: McpErrorCode): never {
  throw new Refusal(code);
}
export async function guarded(
  work: () => Promise<McpToolResult<unknown>>,
): Promise<McpToolResult<unknown>> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof Refusal) {
      const error = toolError(e.code);
      if (e.code === "response_too_large")
        error.message =
          "One indivisible item exceeds 64 KiB. Read a smaller source item or split the source; no partial content was returned.";
      return { ok: false, error };
    }
    throw e;
  }
}
export function obj(v: unknown, keys: string[]): R {
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).some((k) => !keys.includes(k))
  )
    reject("validation_error");
  return v as R;
}
export function str(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) reject("validation_error");
  return v;
}
export function int(v: unknown, lo: number, hi = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < lo || v > hi)
    reject("validation_error");
  return v;
}
// Check both the authenticated grant set and the live grant at the data read.
const base = `WITH viewer AS MATERIALIZED (
 SELECT k.member_id, (k.include_main=1 AND ?5=1) AS include_main
 FROM mcp_connections k JOIN ai_members m ON m.id=k.member_id
 WHERE k.id=?1 AND k.member_id=?2 AND k.status='active' AND k.qualification='viewer'
 AND (k.expires_at IS NULL OR k.expires_at>?3) AND m.is_archived=0),
 permitted AS MATERIALIZED (SELECT p.id FROM projects p JOIN project_members pm ON pm.project_id=p.id
 JOIN mcp_connection_project_grants g ON g.project_id=p.id AND g.connection_id=?1
 JOIN viewer ON viewer.member_id=pm.member_id
 WHERE p.status='active' AND pm.is_active=1 AND g.is_active=1 AND g.revoked_at IS NULL
 AND p.id IN (SELECT value FROM json_each(?4))),
 conv AS (SELECT c.id,c.project_id,c.title,c.scope_type,c.last_server_seq,c.last_turn_seq,c.last_message_at
 FROM conversations c LEFT JOIN conversations parent ON parent.id=c.parent_conversation_id CROSS JOIN viewer v
 WHERE ${currentConversationPredicate()}) `;
export function q(c: C, sql: string, ...v: V[]) {
  return c.db
    .prepare(base + sql)
    .bind(
      c.principal.connection_id,
      c.principal.member_id,
      c.observedAt,
      JSON.stringify(c.principal.project_grants),
      Number(c.principal.include_main),
      ...v,
    );
}
export function cursor(kind: string, bind: string, pos: string): string {
  return encodeIndexCursor(
    newIndexCursor({
      object_type: kind,
      sort: bind,
      id: pos,
      project_id: null,
      object_types: [kind],
    }),
  );
}
export function position(raw: unknown, kind: string, bind: string): string | null {
  if (raw === undefined) return null;
  const s = str(raw);
  if (s.length > 8192) reject("validation_error");
  const v = decodeIndexCursor(s);
  if (
    !v ||
    v.object_type !== kind ||
    v.project_id !== null ||
    v.object_types.length !== 1 ||
    v.object_types[0] !== kind
  )
    reject("validation_error");
  if (v.sort !== bind) reject("snapshot_changed");
  return v.id;
}
async function key(c: C): Promise<CryptoKey> {
  if (!c.readPageKey) throw new PageKeyUnavailable();
  return c.readPageKey();
}
// The MAC covers exactly the transmitted payload, including kind, binding and position.
export async function readCursor(c: C, kind: string, bind: string, pos: string): Promise<string> {
  return sealPage(await key(c), cursor(kind, bind, pos));
}
export async function readPosition(
  c: C,
  raw: unknown,
  kind: string,
  bind: string,
): Promise<string | null> {
  if (raw === undefined) return null;
  const payload = await openPage(await key(c), str(raw));
  if (!payload) return reject("validation_error");
  return position(payload, kind, bind);
}
export async function binding(c: C, target: unknown) {
  return fingerprintOf([c.principal.connection_id, c.principal.member_id, target]);
}
export async function snap(
  type: string,
  id: string,
  version: string,
  content: unknown,
): Promise<McpSnapshotObject> {
  return { type, id, version, fingerprint: await fingerprintOf(content) };
}
export async function result(
  c: C,
  objects: McpSnapshotObject[],
  data: unknown,
  next: string | null,
): Promise<McpToolResult<unknown>> {
  const e = {
    principal: {
      member_id: c.principal.member_id,
      display_name: c.displayName,
      qualification: c.principal.qualification,
    },
    observed_at: c.observedAt,
    snapshot: await buildSnapshot(objects),
    data,
    next_cursor: next,
  };
  const out = { ok: true as const, envelope: e };
  if (!isToolResultWithinLimit(c.rpcId ?? null, out)) reject("response_too_large");
  return out;
}
export async function fit(max: number, render: (n: number) => Promise<McpToolResult<unknown>>) {
  const attempt = async (n: number) => {
    try {
      return await render(n);
    } catch (e) {
      if (e instanceof Refusal && e.code === "response_too_large") return null;
      throw e;
    }
  };
  const full = await attempt(max);
  if (full) return full;
  let lo = 1,
    hi = max - 1,
    best: McpToolResult<unknown> | null = null;
  while (lo <= hi) {
    const n = Math.floor((lo + hi) / 2),
      r = await attempt(n);
    if (r) {
      best = r;
      lo = n + 1;
    } else hi = n - 1;
  }
  return best ?? reject("response_too_large");
}
