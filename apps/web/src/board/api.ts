import { ConversationApiError, cancelJobApi, fetchConversations } from "../conversation/api";
import { type Card, type Group, groups, parseBoard, parseDetail, parsePage } from "./types";

export const cancelJob = cancelJobApi;
export const listConversations = (signal: AbortSignal) => fetchConversations(undefined, signal);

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

function checkCards(cards: Card[], member: string, group: Group) {
  for (const card of cards) {
    if (card.member_id !== member || card.group !== group) invalid();
  }
}

const projectPath = (id: string) => `projects/${encodeURIComponent(id)}/board`;

export async function fetchBoard(projectId: string, signal: AbortSignal) {
  const data = await get(projectPath(projectId), signal, parseBoard);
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
  const data = await get(`${projectPath(projectId)}/cards?${query}`, signal, parsePage);
  if (data.member_id !== member || data.group !== group) invalid();
  if (data.has_more && (!data.next_cursor || data.next_cursor === cursor)) invalid();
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
