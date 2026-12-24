export type Bucket = "active" | "approval" | "complete";
export type Scope = "all" | "chat";
export type ThreadState = "approval" | "running" | "queued" | "attention" | "complete" | "unknown";
export interface ThreadRef {
  id: string;
  parent_id: string;
  root_id: string;
  project_id: string | null;
}
export interface ThreadCard extends ThreadRef {
  title: string;
  project_name: string | null;
  is_archived: 0 | 1;
  replies: number;
  updated: string;
  excerpt: string | null;
  sender_type: "user" | "ai_member" | null;
  sender_member_id: string | null;
  actors: string[];
  started_at: string | null;
  state: ThreadState;
}
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const nullable = (v: unknown) => v === null || typeof v === "string";
export interface IndexSnapshot {
  items: ThreadCard[];
  as_of: string;
}
export function parseIndex(raw: unknown): IndexSnapshot {
  if (
    !record(raw) ||
    raw.version !== 1 ||
    !str(raw.as_of) ||
    !Number.isFinite(Date.parse(raw.as_of)) ||
    !Array.isArray(raw.items) ||
    raw.items.length > 1000
  )
    throw Error("不正なスレッド一覧");
  const ids = new Set<string>();
  const items = raw.items.map((r: unknown) => {
    if (
      !record(r) ||
      !str(r.id) ||
      ids.has(r.id) ||
      !str(r.parent_id) ||
      !str(r.root_id) ||
      !nullable(r.project_id) ||
      (r.project_id === null
        ? r.project_name !== null
        : !str(r.project_id) || !str(r.project_name)) ||
      typeof r.title !== "string" ||
      (r.is_archived !== 0 && r.is_archived !== 1) ||
      typeof r.replies !== "number" ||
      !Number.isSafeInteger(r.replies) ||
      r.replies < 0 ||
      !str(r.updated) ||
      !Number.isFinite(Date.parse(r.updated)) ||
      !nullable(r.excerpt) ||
      !nullable(r.started_at) ||
      !nullable(r.sender_member_id) ||
      ![null, "user", "ai_member"].some((v) => v === r.sender_type) ||
      !Array.isArray(r.actors) ||
      !r.actors.every((a) => typeof a === "string" && (a === "user" || /^member:.+/.test(a))) ||
      typeof r.state !== "string" ||
      !["approval", "running", "queued", "attention", "complete", "unknown"].includes(r.state)
    )
      throw Error("不正なスレッド項目");
    ids.add(r.id);
    return r as unknown as ThreadCard;
  });
  return { items, as_of: raw.as_of };
}
export function groupCards(
  rows: readonly ThreadCard[],
  scope: Scope,
  project: string | null | undefined,
) {
  const visible = rows.filter((r) => scope === "all" || r.project_id === project);
  return {
    active: visible.filter((r) => ["approval", "queued", "running"].includes(r.state)),
    approval: visible.filter((r) => r.state === "approval"),
    complete: visible.filter((r) => r.state === "complete"),
    other: visible.filter((r) => r.state === "unknown" || r.state === "attention"),
  };
}
export const initialScope = (origin: "nav" | "chat"): Scope => (origin === "nav" ? "all" : "chat");
export const affiliation = (r: ThreadCard) =>
  r.project_id === null ? "# メイン会話" : "# " + r.project_name;
export async function requestIndex(signal: AbortSignal): Promise<IndexSnapshot> {
  const res = await fetch("/api/v1/conversations?view=thread-index-v1", {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal,
  });
  if (!res.ok)
    throw Error(
      res.status === 422
        ? "一覧上限を超えました。部分的な件数は表示しません。"
        : "一覧を取得できません (" + res.status + ")",
    );
  return parseIndex(await res.json());
}
