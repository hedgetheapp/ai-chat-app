import { fetchJson } from "../lib/api-client";
import {
  count,
  type Day,
  type DocumentInfo,
  type Edit,
  type Fields,
  id,
  isDay,
  list,
  type Move,
  matchesDayVersion,
  type Option,
  type Position,
  record,
  type Saved,
  type Snapshot,
  type Task,
  task,
  text,
  unique,
} from "./types";

export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly current: unknown,
  ) {
    super(code);
  }
}
export function invalid(): never {
  throw new Error("応答の形式を確認できません");
}
export async function request(path: string, signal?: AbortSignal, method = "GET", body?: unknown) {
  const ctl = new AbortController();
  const cancel = () => ctl.abort();
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  // A client timeout never proves that a write was rejected.
  const timer = setTimeout(cancel, 30000);
  try {
    const r = await fetchJson("/api/v1/" + path, {
      cache: "no-store",
      method,
      signal: ctl.signal,
      body: body ? body : undefined,
      emptyBody: null,
    });
    // The original request() propagated the native JSON syntax exception.
    if (r.parseFailed) throw r.parseError;
    const x = r.raw;
    if (!record(x) || r.redirected) return invalid();
    if (!r.ok) {
      if ([400, 401, 403, 404, 405, 409, 422].includes(r.status) && id(x.error))
        throw new Refusal(r.status, x.error, x.current);
      return invalid();
    }
    return x;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
function rows(x: unknown, day: Day) {
  const result = unique(list(x, task));
  if (!result.every((r) => r.scheduled_date === day)) return invalid();
  return result;
}
export async function dated(day: string, s?: AbortSignal) {
  if (!isDay(day)) return invalid();
  const x = await request("tasks/dates/" + day, s);
  if (x.date !== day || !count(x.list_version)) return invalid();
  return { rows: rows(x.tasks, day), version: x.list_version };
}
export async function undated(s?: AbortSignal) {
  const x = await request("tasks/undated", s);
  const items = rows(x.tasks, null);
  if (typeof x.has_any_tasks !== "boolean" || (!x.has_any_tasks && items.length)) return invalid();
  return { rows: items, any: x.has_any_tasks };
}
export async function read(day: Day, s?: AbortSignal): Promise<Snapshot> {
  const [u, d] = await Promise.all([undated(s), day === null ? null : dated(day, s)]);
  return {
    day,
    version: d?.version ?? null,
    rows: d?.rows ?? u.rows,
    any: u.any || !!d?.rows.length,
    undated: u.rows.length,
  };
}
export function encode(value: string) {
  if (!id(value)) return invalid();
  return encodeURIComponent(value);
}
function saved(x: Record<string, unknown>, day: Day, key?: string): Saved {
  if (
    !task(x.task) ||
    x.task.scheduled_date !== day ||
    (key !== undefined && x.task.id !== key) ||
    !matchesDayVersion(day, x.list_version)
  )
    return invalid();
  return { task: x.task, list_version: x.list_version };
}
const path = (r: Task) => "tasks/" + encode(r.id);
export async function add(day: Day, values: Fields, op: string) {
  return saved(
    await request("tasks", undefined, "POST", { ...values, scheduled_date: day, operation_id: op }),
    day,
  );
}
export async function patch(row: Task, values: Edit) {
  const reply = saved(
    await request(path(row), undefined, "PATCH", { ...values, expected_revision: row.revision }),
    row.scheduled_date,
    row.id,
  );
  if (reply.task.revision < row.revision) return invalid();
  return reply;
}
export async function move(
  row: Task,
  day: Day,
  source: number | null,
  destination: number | null,
): Promise<Move> {
  const from = row.scheduled_date;
  if (!matchesDayVersion(from, source) || !matchesDayVersion(day, destination)) return invalid();
  const x = await request(path(row) + "/move-date", undefined, "POST", {
    expected_revision: row.revision,
    from_date: from,
    to_date: day,
    from_list_version: source,
    to_list_version: destination,
  });
  if (
    !task(x.task) ||
    x.task.id !== row.id ||
    x.task.scheduled_date !== day ||
    !matchesDayVersion(from, x.from_list_version) ||
    !matchesDayVersion(day, x.to_list_version)
  )
    return invalid();
  return {
    task: x.task,
    from_list_version: x.from_list_version,
    to_list_version: x.to_list_version,
  };
}
export async function reorder(row: Task, version: number, neighbors: Position) {
  if (row.scheduled_date === null) return invalid();
  return saved(
    await request(path(row) + "/reorder", undefined, "POST", {
      scheduled_date: row.scheduled_date,
      expected_revision: row.revision,
      expected_list_version: version,
      ...neighbors,
    }),
    row.scheduled_date,
    row.id,
  );
}
const named = (value: unknown): value is Option =>
  record(value) && id(value.id) && text(value.name);
export async function projects(s?: AbortSignal) {
  return unique(list((await request("projects", s)).projects, named));
}
export async function members(s?: AbortSignal) {
  return unique(list((await request("members", s)).members, named));
}
const doc = (value: unknown): value is DocumentInfo =>
  record(value) &&
  id(value.id) &&
  text(value.title) &&
  id(value.doc_status) &&
  (value.project_id === null || id(value.project_id));
const links = (r: Task) => path(r) + "/document-links";
export async function linked(row: Task, s?: AbortSignal) {
  const x = await request(links(row), s);
  if (x.task_id !== row.id) return invalid();
  return unique(list(x.documents, doc));
}
export async function documents(project: string | null, s?: AbortSignal) {
  const x = await request(
    project === null ? "documents/unaffiliated" : "projects/" + encode(project) + "/documents",
    s,
  );
  if (!Array.isArray(x.documents)) return invalid();
  const items = unique(
    list(
      x.documents.map((y: unknown) => (record(y) ? { project_id: project, ...y } : y)),
      doc,
    ),
  );
  if (!items.every((item) => item.project_id === project)) return invalid();
  return items;
}
export async function createNote(project: string | null, title: string, op: string) {
  const x = await request("documents", undefined, "POST", {
    project_id: project,
    title,
    operation_id: op,
  });
  const y = x.document ?? x;
  if (!record(y) || !id(y.id) || ("project_id" in y && y.project_id !== project)) return invalid();
  return { id: y.id, title: text(y.title) ? y.title : title, project_id: project };
}
export async function link(row: Task, key: string, remove: boolean) {
  const x = await request(
    links(row) + (remove ? "/" + encode(key) : ""),
    undefined,
    remove ? "DELETE" : "POST",
    { ...(!remove && { document_id: key }), expected_revision: row.revision },
  );
  if (remove ? typeof x.removed !== "boolean" : !record(x.link)) return invalid();
  return saved(x, row.scheduled_date, row.id);
}
