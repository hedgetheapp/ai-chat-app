export const statuses = {
  todo: "未着手",
  in_progress: "実行中",
  done: "完了",
  deferred: "延期",
  cancelled: "取り消し",
} as const;
export type Status = keyof typeof statuses;
export type Day = string | null;
export type Task = {
  id: string;
  owner_type: "user";
  owner_member_id: null;
  title: string;
  description_md: string | null;
  project_id: string | null;
  scheduled_date: Day;
  sort_order: number;
  status: Status;
  source_type: string;
  estimated_sec: number | null;
  started_at: string | null;
  ended_at: string | null;
  actual_sec: number | null;
  linked_conversation_id: string | null;
  linked_job_id: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
};
export type Snapshot = {
  day: Day;
  version: number | null;
  rows: Task[];
  any: boolean;
  undated: number;
};
export type Fields = Pick<Task, "title" | "description_md" | "project_id" | "estimated_sec">;
export type Edit = Partial<Fields & { status: Status }>;
export type Option = { id: string; name: string };
export type DocumentInfo = {
  id: string;
  title: string;
  doc_status: string;
  project_id: string | null;
};
export type Saved = { task: Task; list_version: number | null };
export type Position = { before_task_id: string | null; after_task_id: string | null };
export type Move = { task: Task; from_list_version: number | null; to_list_version: number | null };
export function record(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}
export function text(x: unknown): x is string {
  return typeof x === "string" && x.trim().length > 0;
}
export function id(x: unknown): x is string {
  return text(x) && x !== "." && x !== "..";
}
export function count(x: unknown): x is number {
  return typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
}
export function isDay(x: unknown): x is string {
  if (typeof x !== "string" || !/^\d{4}-\d\d-\d\d$/.test(x)) return false;
  const d = new Date(x + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === x;
}
export function task(x: unknown): x is Task {
  if (!record(x)) return false;
  return (
    x.owner_type === "user" &&
    x.owner_member_id === null &&
    id(x.id) &&
    text(x.title) &&
    count(x.revision) &&
    typeof x.sort_order === "number" &&
    Number.isFinite(x.sort_order) &&
    typeof x.status === "string" &&
    Object.hasOwn(statuses, x.status) &&
    id(x.source_type) &&
    (x.scheduled_date === null || isDay(x.scheduled_date)) &&
    (x.description_md === null || typeof x.description_md === "string") &&
    [x.project_id, x.linked_conversation_id, x.linked_job_id, x.started_at, x.ended_at].every(
      (v) => v === null || id(v),
    ) &&
    [x.estimated_sec, x.actual_sec].every((v) => v === null || count(v)) &&
    id(x.created_at) &&
    id(x.updated_at)
  );
}
export function matchesDayVersion(day: Day, n: unknown): n is number | null {
  return day === null ? n === null : count(n);
}
export function list<T>(x: unknown, guard: (y: unknown) => y is T): T[] {
  if (!Array.isArray(x) || !x.every(guard)) throw new Error("形式を確認できません");
  return x;
}
export function unique<T extends { id: string }>(rows: T[]) {
  if (new Set(rows.map((r) => r.id)).size !== rows.length) throw new Error("IDが重複しています");
  return rows;
}
