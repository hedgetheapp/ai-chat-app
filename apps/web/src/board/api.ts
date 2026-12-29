import { ConversationApiError, cancelJobApi, fetchConversations } from "../conversation/api";
import { ApiBodyReadError, fetchJson } from "../lib/api-client";
import {
  type Card,
  type Group,
  groups,
  parseBoard,
  parseDetail,
  parsePage,
  parseVerifiedApprovalTargetDetailed,
  type VerifiedApprovalTargetParse,
} from "./types";

export const cancelJob = cancelJobApi;
export const listConversations = (signal: AbortSignal) => fetchConversations(undefined, signal);

export class PageConflict extends Error {}

function invalid(): never {
  throw new ConversationApiError("Invalid response", 500, "invalid_response");
}

async function get<T>(path: string, signal: AbortSignal, parse: (raw: unknown) => T) {
  const res = await fetch(`/api/v1/${path}`, {
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!res.ok) throw new ConversationApiError("取得失敗", res.status);
  try {
    return parse(await res.json());
  } catch {
    return invalid();
  }
}

// Ordinary board display reads use the shared transport. The existing job
// detail, empty-tail and blocked-queue evidence paths retain their own get().
async function getUi<T>(path: string, signal: AbortSignal, parse: (raw: unknown) => T) {
  let res: Awaited<ReturnType<typeof fetchJson>>;
  try {
    res = await fetchJson(`/api/v1/${path}`, {
      signal,
      readBody: (info) => info.ok,
      captureBodyFailure: true,
    });
  } catch (error) {
    if (error instanceof ApiBodyReadError) return invalid();
    throw error;
  }
  if (!res.ok) throw new ConversationApiError("取得失敗", res.status);
  if (res.parseFailed) return invalid();
  try {
    return parse(res.raw);
  } catch {
    return invalid();
  }
}

function checkCards(cards: Card[], member: string, group: Group) {
  for (const card of cards) {
    if (card.member_id !== member || card.group !== group) invalid();
  }
}

const projectPath = (id: string) => `projects/${encodeURIComponent(id)}/board`;

export async function fetchBoard(projectId: string, signal: AbortSignal) {
  const data = await getUi(projectPath(projectId), signal, parseBoard);
  if (data.project.id !== projectId) invalid();
  const ids = new Set<string>();
  for (const column of data.columns) {
    if (ids.has(column.member_id) || column.groups.completed.window_days <= 0) invalid();
    ids.add(column.member_id);
    for (const key of groups) checkCards(column.groups[key].cards, column.member_id, key);
  }
  return data;
}

export async function fetchBoardCards(
  projectId: string,
  member: string,
  group: Group,
  cursor: string | null,
  signal: AbortSignal,
) {
  const query = new URLSearchParams({ member_id: member, group, limit: "20" });
  if (cursor !== null) query.set("cursor", cursor);
  const data = await getUi(`${projectPath(projectId)}/cards?${query}`, signal, parsePage);
  if (data.member_id !== member || data.group !== group) invalid();
  if (data.has_more !== !!data.next_cursor || (data.has_more && data.next_cursor === cursor)) {
    throw new PageConflict();
  }
  checkCards(data.cards, member, group);
  return data;
}

export async function fetchJobDetail(jobId: string, signal: AbortSignal) {
  const data = await get(`jobs/${encodeURIComponent(jobId)}`, signal, parseDetail);
  if (data.job.id !== jobId) invalid();
  if (
    data.conversation &&
    (data.conversation.id !== data.job.conversation_id ||
      data.conversation.project_id !== data.job.project_id)
  )
    invalid();
  return data;
}

export type ApprovalTargetState = {
  jobStatus: string;
  target: VerifiedApprovalTargetParse;
};

// U-28 §2.6/§5 re-check after approval_target_changed / invalid_state. Unlike
// fetchJobDetail this keeps the raw verified_approval_target distinction:
// an explicit server null vs. a value that fails to parse ("invalid").
// Throws on any fetch/parse failure so callers keep the unconfirmed record.
export async function fetchApprovalTargetState(
  jobId: string,
  signal: AbortSignal,
): Promise<ApprovalTargetState> {
  const raw = await get(`jobs/${encodeURIComponent(jobId)}`, signal, (value) => value);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid();
  const job = (raw as Record<string, unknown>).job;
  if (!job || typeof job !== "object" || Array.isArray(job)) return invalid();
  const row = job as Record<string, unknown>;
  if (row.id !== jobId || typeof row.status !== "string") return invalid();
  return {
    jobStatus: row.status,
    target: Object.hasOwn(row, "verified_approval_target")
      ? parseVerifiedApprovalTargetDetailed(row.verified_approval_target)
      : { state: "invalid" },
  };
}

// No message row exists to bind a view sync on an empty tail. Verify the boundary.
export async function confirmEmptyTail(id: string, signal: AbortSignal) {
  const path = `conversations/${encodeURIComponent(id)}/sync?after_seq=0`;
  const raw = await get(path, signal, (value) => value);
  return (
    !!raw &&
    typeof raw === "object" &&
    "conversation_id" in raw &&
    raw.conversation_id === id &&
    "boundary_seq" in raw &&
    raw.boundary_seq === 0 &&
    "has_more" in raw &&
    raw.has_more === false &&
    "reset_required" in raw &&
    raw.reset_required === false &&
    "messages" in raw &&
    Array.isArray(raw.messages) &&
    raw.messages.length === 0
  );
}

// SRC-15 の summary。全部の候補が同じ取得境界で確認できた場合だけ停止の証拠にする。
// 本文は利用・保持しない。未追随、抜け、古い状態、失敗は停止の根拠にならない。
export async function blockedQueue(
  conversationId: string,
  after: number,
  jobs: Card[],
  signal: AbortSignal,
) {
  const path = `conversations/${encodeURIComponent(conversationId)}/sync?after_seq=${after}`;
  const data = await get(path, signal, (raw) => raw);
  if (
    !data ||
    typeof data !== "object" ||
    !("conversation_id" in data) ||
    data.conversation_id !== conversationId ||
    !("has_more" in data) ||
    data.has_more !== false ||
    !("reset_required" in data) ||
    data.reset_required !== false ||
    !("boundary_seq" in data) ||
    data.boundary_seq !== after ||
    !("applied_last_seq" in data) ||
    data.applied_last_seq !== after ||
    !("summary" in data) ||
    !data.summary ||
    typeof data.summary !== "object" ||
    !("needs_attention" in data.summary) ||
    data.summary.needs_attention !== true ||
    !("auto_progressing" in data.summary) ||
    data.summary.auto_progressing !== false ||
    !("job_snapshot" in data) ||
    !Array.isArray(data.job_snapshot)
  )
    return false;
  const rows: unknown[] = data.job_snapshot;
  return jobs.every(
    (job) =>
      rows.filter(
        (row) => !!row && typeof row === "object" && "job_id" in row && row.job_id === job.card_key,
      ).length === 1 &&
      rows.some(
        (row) =>
          !!row &&
          typeof row === "object" &&
          "job_id" in row &&
          row.job_id === job.card_key &&
          "status" in row &&
          row.status === "queued" &&
          "updated_at" in row &&
          row.updated_at === job.updated_at,
      ),
  );
}
