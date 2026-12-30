import type { WorkerEnv } from "../env";
import { resolveMcpPrincipal } from "../mcp/auth";
import { runReadJobSignalState } from "../mcp/job-signal-tool";
import { runListCandidates } from "../mcp/read-tools";
import { dict, type Observed, type Pair, type Scan, validFingerprint } from "./core";

// Use the same scoped viewer tool as MCP; shadow observations never return message bodies.
// Pin BOTH connection identity and member; successful auth alone is not binding proof.
async function principal(db: D1Database, p: Pair, member: string | undefined, viewer: boolean) {
  const observedAt = new Date().toISOString();
  const a = await resolveMcpPrincipal(db, "Bearer " + p.secret, observedAt);
  if (
    !a.ok ||
    a.principal.connection_id !== p.id ||
    a.principal.member_id !== member ||
    (viewer && a.principal.qualification !== "viewer")
  )
    throw new Error("connection_refused");
  return {
    db,
    principal: a.principal,
    displayName: a.displayName,
    projects: a.projects,
    observedAt,
  };
}
export async function authorize(env: WorkerEnv, p: Pair, viewer: boolean) {
  const c = await principal(env.APP_DB, p, env.GADGET_MEMBER_ID, viewer);
  if (!viewer) {
    const row = await env.APP_DB.prepare(
      "SELECT p.provider_key AS k FROM ai_members m JOIN ai_providers p ON p.id=m.provider_id WHERE m.id=?1",
    )
      .bind(c.principal.member_id)
      .first<{ k: string }>();
    if (row?.k !== "muse_gadget") throw new Error("seat_refused");
  }
}
// Only read capabilities needed by resolveMcpPrincipal and list_candidates. Unknown
// operations fail closed instead of yielding a misleading zero-row measurement.
function metered(real: D1Database) {
  let rows: number | null = 0;
  const tally = (r: D1Result<unknown>) => {
    const n = r.meta?.rows_read;
    if (rows !== null && Number.isSafeInteger(n) && n >= 0) rows += n;
    else rows = null;
  };
  const unwrap = new WeakMap<object, D1PreparedStatement>();
  function stmt(s: D1PreparedStatement): D1PreparedStatement {
    const w = {
      bind: (...xs: unknown[]) => stmt(s.bind(...xs)),
      all: async () => {
        const r = await s.all();
        tally(r);
        return r;
      },
    } as D1PreparedStatement;
    unwrap.set(w, s);
    return w;
  }
  const db = {
    prepare: (q: string) => stmt(real.prepare(q)),
    batch: async (xs: D1PreparedStatement[]) => {
      const orig = xs.map((v) => {
        const s = unwrap.get(v);
        if (!s) throw new Error("unknown_statement");
        return s;
      });
      const rs = await real.batch(orig);
      rs.forEach(tally);
      return rs;
    },
  } as D1Database;
  return { db, count: () => rows };
}
export async function scan(env: WorkerEnv, v: Pair): Promise<Scan> {
  const m = metered(env.APP_DB);
  let items = 0;
  try {
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const ctx = await principal(m.db, v, env.GADGET_MEMBER_ID, true);
      const r = await runListCandidates(ctx, cursor ? { cursor } : {});
      if (!r.ok || !dict(r.envelope.data) || !Array.isArray(r.envelope.data.items))
        throw new Error("scan_unavailable");
      items += r.envelope.data.items.length;
      cursor = r.envelope.next_cursor ?? undefined;
      if (cursor) {
        if (cursors.has(cursor)) throw new Error("cursor_repeat");
        cursors.add(cursor);
      }
    } while (cursor);
    return { rows: m.count(), items, more: false, ok: true };
  } catch {
    return { rows: null, items: null, more: null, ok: false };
  }
}
export async function observe(env: WorkerEnv, v: Pair, id: string): Promise<Observed> {
  try {
    const ctx = await principal(env.APP_DB, v, env.GADGET_MEMBER_ID, true);
    const r = await runReadJobSignalState(ctx, { job_id: id });
    if (!r.ok) return { kind: r.error.code === "not_found" ? "not_found" : "unavailable" };
    const d = r.envelope.data;
    if (!dict(d) || d.job_id !== id) return { kind: "unavailable" };
    switch (d.state) {
      case "claimed":
      case "terminal":
      case "other":
        return { kind: d.state };
      case "queued":
        if (
          typeof d.attempt_generation !== "number" ||
          !Number.isSafeInteger(d.attempt_generation) ||
          d.attempt_generation < 0 ||
          !validFingerprint(d.origin_fingerprint) ||
          typeof d.cancel_requested !== "boolean"
        )
          return { kind: "unavailable" };
        return {
          kind: "queued",
          id,
          generation: d.attempt_generation,
          originFingerprint: d.origin_fingerprint,
          cancelRequested: d.cancel_requested,
        };
    }
  } catch {
    /* fixed outcome; never serialize backend errors */
  }
  return { kind: "unavailable" };
}
