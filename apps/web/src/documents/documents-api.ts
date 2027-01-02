import { extractDocumentSummary, generateUuidV7 } from "@ai-chat-app/shared";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { detectUserTimeZone } from "../components/time";
import { invalid, request } from "../tasks/api";
import { isDay, type Status, statuses } from "../tasks/types";

export const statusNames = {
  canonical: "正本",
  draft: "下書き",
  proposal: "提案",
  minutes: "議事録",
  archived: "アーカイブ",
};
export const kindNames = {
  standalone: "未所属ノート",
  project_note: "一般ノート",
  project_primary: "主要資料",
  ai_artifact: "AI 成果物",
};
export type Doc = {
  id: string;
  project_id: string | null;
  doc_kind: keyof typeof kindNames;
  title: string;
  content_md: string;
  doc_status: keyof typeof statusNames;
  is_pinned_context: 0 | 1;
  is_favorite: 0 | 1;
  revision: number;
  created_at: string;
  updated_at: string;
  base_document_id: string | null;
  base_document_revision: number | null;
  author: {
    type: "user" | "ai_member";
    member_id: string | null;
    display_name: string | null;
    model_snapshot: string | null;
    effort_snapshot: string | null;
  };
};
export type PendingRevision = { id: string; title: string };
export type Detail = Doc & {
  pending_revisions?: PendingRevision[];
  base_document: { id: string; revision: number; doc_status: Doc["doc_status"] } | null;
  successor_document_id: string | null;
  latest_canonical_document_id: string | null;
};
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;
const nullable = (x: unknown) => x === null || typeof x === "string";
function row(x: unknown): x is Doc {
  return (
    object(x) &&
    typeof x.id === "string" &&
    !!x.id &&
    nullable(x.project_id) &&
    typeof x.title === "string" &&
    typeof x.content_md === "string" &&
    typeof x.doc_status === "string" &&
    Object.hasOwn(statusNames, x.doc_status) &&
    typeof x.doc_kind === "string" &&
    Object.hasOwn(kindNames, x.doc_kind) &&
    Number.isSafeInteger(x.revision) &&
    (x.is_favorite === 1 || x.is_favorite === 0) &&
    (x.is_pinned_context === 1 || x.is_pinned_context === 0) &&
    (x.base_document_revision === null || Number.isSafeInteger(x.base_document_revision)) &&
    nullable(x.base_document_id) &&
    typeof x.updated_at === "string" &&
    typeof x.created_at === "string" &&
    object(x.author) &&
    (x.author.type === "ai_member" || x.author.type === "user") &&
    nullable(x.author.member_id) &&
    nullable(x.author.display_name) &&
    nullable(x.author.model_snapshot) &&
    nullable(x.author.effort_snapshot)
  );
}
const id = encodeURIComponent;
export const docPath = (key: string) => `documents/${id(key)}`;
export async function listing(project: string | null, archived: boolean, signal: AbortSignal) {
  const x = await request(
    (project === null ? "documents/unaffiliated" : `projects/${id(project)}/documents`) +
      (archived ? "?include_archived=true" : ""),
    signal,
  );
  if (
    !Array.isArray(x.documents) ||
    !x.documents.every(row) ||
    !x.documents.every((d) => d.project_id === project)
  )
    return invalid();
  return x.documents;
}
export function validPending(value: unknown, base: string): value is PendingRevision[] {
  return (
    Array.isArray(value) &&
    value.every(
      (p) =>
        object(p) &&
        typeof p.id === "string" &&
        p.id.trim() !== "" &&
        p.id !== base &&
        typeof p.title === "string" &&
        p.title.trim() !== "",
    ) &&
    new Set(value.map((p) => p.id)).size === value.length
  );
}
export async function detail(key: string, signal?: AbortSignal) {
  const { document: d } = await request(docPath(key), signal);
  return decodeDetail(key, d);
}
function decodeDetail(key: string, d: unknown) {
  if (
    !row(d) ||
    d.id !== key ||
    ("pending_revisions" in d && !validPending(d.pending_revisions, key)) ||
    !("base_document" in d) ||
    !("latest_canonical_document_id" in d) ||
    !("successor_document_id" in d) ||
    !nullable(d.latest_canonical_document_id) ||
    !nullable(d.successor_document_id) ||
    (d.base_document !== null &&
      (!object(d.base_document) ||
        typeof d.base_document.id !== "string" ||
        typeof d.base_document.doc_status !== "string" ||
        !Object.hasOwn(statusNames, d.base_document.doc_status)))
  )
    return invalid();
  return d as Detail;
}
export async function write(path: string, method: "PATCH" | "POST", body: object, key?: string) {
  const { document: d } = await request(path, undefined, method, body);
  if (!row(d) || (key && d.id !== key)) return invalid();
  return d;
}
// Use the same authenticated request and response decoder as other document writes.
export async function setFavorite(doc: Doc, isFavorite: boolean) {
  const saved = await write(
    `${docPath(doc.id)}/favorite`,
    "POST",
    { expected_revision: doc.revision, is_favorite: isFavorite },
    doc.id,
  );
  if (saved.is_favorite !== Number(isFavorite) || saved.revision < doc.revision) return invalid();
  return saved;
}
export const authorText = (a: Doc["author"]) =>
  a.type === "user"
    ? "清志"
    : (a.display_name || `AI メンバー（ID：${a.member_id ?? ""}）`) +
      "（モデル：" +
      (a.model_snapshot || "記録なし") +
      "／推論レベル：" +
      (a.effort_snapshot || "記録なし") +
      "）";
export const parser = unified().use(remarkParse).use(remarkGfm);
export const excerpt = (md: string) => extractDocumentSummary(md) ?? "";
export type Filters = { archived: boolean; query: string };
export const noteAuthor = (a: Doc["author"]): string =>
  a.type === "user" ? "清志" : a.display_name?.trim() || `AI メンバー（ID：${a.member_id ?? ""}）`;

const updatedTime = (x: string): number => {
  const ms = Date.parse(x);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
};

export function formatNoteDateTime(iso: string): string {
  // Stored timestamps identify instants. Do not invent an offset, or allow
  // Date.parse to normalize an impossible date (e.g. February 30).
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(
      iso,
    );
  if (!match) return "日時不明";
  const year = Number(match[1]),
    month = Number(match[2]),
    day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lastDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (lastDay === undefined || day < 1 || day > lastDay) return "日時不明";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "日時不明";
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: detectUserTimeZone(),
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(ms);
    const field = (key: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === key)?.value;
    return `${field("year")}/${field("month")}/${field("day")} ${field("hour")}:${field("minute")}`;
  } catch {
    return "日時不明";
  }
}
// The center and panel use the same sorting/search with only the row fields needed by each UI.
export function visible<
  T extends Pick<Doc, "id" | "title" | "doc_status" | "is_favorite" | "updated_at">,
>(rows: readonly T[], f: Filters): T[] {
  const needle = f.query.trim().toLowerCase();
  return rows
    .filter(
      (d) => (d.doc_status === "archived") === f.archived && d.title.toLowerCase().includes(needle),
    )
    .sort(
      (a, b) =>
        b.is_favorite - a.is_favorite ||
        updatedTime(b.updated_at) - updatedTime(a.updated_at) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}
export function changes(base: Doc, title: string, body: string) {
  return {
    ...(title !== base.title && { title }),
    ...(body !== base.content_md && { content_md: body }),
  };
}

type LinkMeta = {
  link_type: "manual" | "ai_generated" | "inline_wikilink";
  created_by_type: "user" | "ai_member";
  linked_at: string;
};
export type LinkedNote = Pick<Doc, "id" | "title" | "project_id" | "doc_kind" | "doc_status"> &
  LinkMeta;
export type TaskCandidate = {
  id: string;
  title: string;
  scheduled_date: string | null;
  owner_type: "user" | "ai_member";
  project_id: string | null;
  owner_member_id: string | null;
  status: Status;
  revision: number;
};
export type LinkedTask = Omit<TaskCandidate, "status"> &
  LinkMeta & {
    task_status: Status;
    linked_job_id: string | null;
  };
const nonempty = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
const positive = (x: unknown): x is number =>
  typeof x === "number" && Number.isSafeInteger(x) && x > 0;
function taskCommon(x: unknown): x is Omit<TaskCandidate, "status"> {
  return (
    object(x) &&
    nonempty(x.id) &&
    typeof x.title === "string" &&
    (x.owner_type === "user" || x.owner_type === "ai_member") &&
    nullable(x.project_id) &&
    nullable(x.owner_member_id) &&
    (x.scheduled_date === null || isDay(x.scheduled_date)) &&
    positive(x.revision)
  );
}
function taskStatus(x: unknown): x is Status {
  return typeof x === "string" && Object.hasOwn(statuses, x);
}
function linkMeta(x: Record<string, unknown>): boolean {
  return (
    (x.link_type === "manual" ||
      x.link_type === "ai_generated" ||
      x.link_type === "inline_wikilink") &&
    (x.created_by_type === "user" || x.created_by_type === "ai_member") &&
    nonempty(x.linked_at)
  );
}
function array<T extends { id: string }>(x: unknown, isItem: (value: unknown) => value is T): T[] {
  if (!Array.isArray(x) || !x.every(isItem) || new Set(x.map((y) => y.id)).size !== x.length)
    return invalid();
  return x;
}
const taskPath = (key: string) => `tasks/${id(key)}/document-links`;
export async function noteLinks(key: string, signal?: AbortSignal) {
  const x = await request(taskPath(key), signal);
  if (x.task_id !== key) return invalid();
  return array(
    x.documents,
    (y): y is LinkedNote =>
      object(y) &&
      nonempty(y.id) &&
      typeof y.title === "string" &&
      nullable(y.project_id) &&
      typeof y.doc_kind === "string" &&
      Object.hasOwn(kindNames, y.doc_kind) &&
      typeof y.doc_status === "string" &&
      Object.hasOwn(statusNames, y.doc_status) &&
      linkMeta(y),
  );
}
export async function relatedTasks(key: string, signal?: AbortSignal) {
  const x = await request(`${docPath(key)}/task-links`, signal);
  if (x.document_id !== key) return invalid();
  return array(
    x.tasks,
    (y): y is LinkedTask =>
      object(y) &&
      taskStatus(y.task_status) &&
      nullable(y.linked_job_id) &&
      linkMeta(y) &&
      taskCommon(y),
  );
}
export async function taskCandidates(signal?: AbortSignal) {
  const x = await request("tasks/candidates", signal);
  return array(
    x.tasks,
    (y): y is TaskCandidate => object(y) && taskStatus(y.status) && taskCommon(y),
  );
}
function linkResult(x: Record<string, unknown>, key: string) {
  if (
    !object(x.task) ||
    !taskStatus(x.task.status) ||
    !taskCommon(x.task) ||
    x.task.id !== key ||
    (x.task.scheduled_date === null
      ? x.list_version !== null
      : !Number.isSafeInteger(x.list_version))
  )
    return invalid();
  return { task: x.task as TaskCandidate, listVersion: x.list_version as number | null };
}
export async function changeLink(taskId: string, docId: string, revision: number, remove: boolean) {
  if (!positive(revision)) return invalid();
  const x = await request(
    taskPath(taskId) + (remove ? `/${id(docId)}` : ""),
    undefined,
    remove ? "DELETE" : "POST",
    { expected_revision: revision, ...(!remove && { document_id: docId }) },
  );
  if (remove ? typeof x.removed !== "boolean" : !object(x.link)) return invalid();
  return linkResult(x, taskId);
}
export type CreateLinkedRequest = Readonly<{
  document_id: string;
  title: string;
  content_md: string;
  expected_revision: number;
}>;
export function operationId() {
  return generateUuidV7({
    timestampMs: Date.now(),
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
}
export function linkedRequest(title: string, body: string, revision: number): CreateLinkedRequest {
  return {
    document_id: operationId(),
    title: title.trim(),
    content_md: body,
    expected_revision: revision,
  };
}
export async function createLinkedNote(taskId: string, payload: CreateLinkedRequest) {
  const x = await request(`${taskPath(taskId)}/create-and-link`, undefined, "POST", payload);
  if (!row(x.document) || x.document.id !== payload.document_id || !object(x.link))
    return invalid();
  return { ...linkResult(x, taskId), document: x.document };
}

type RevisionAuthor = Pick<Doc["author"], "type" | "member_id" | "display_name">;
type RevisionMeta = {
  revision: number;
  title: string;
  author: RevisionAuthor;
  restored_from_revision: number | null;
  created_at: string;
};
export type RevisionItem = RevisionMeta & { added_lines: number; removed_lines: number };
export type RevisionText = RevisionMeta & { content_md: string };
export type RevisionPage = {
  document_id: string;
  current_revision: number;
  revisions: RevisionItem[];
  next_before_revision: number | null;
};
const revisionMeta = (v: unknown): v is RevisionMeta =>
  object(v) &&
  positive(v.revision) &&
  typeof v.title === "string" &&
  object(v.author) &&
  (v.author.type === "user" || v.author.type === "ai_member") &&
  nullable(v.author.display_name) &&
  nullable(v.author.member_id) &&
  (v.restored_from_revision === null || positive(v.restored_from_revision)) &&
  nonempty(v.created_at);
const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const revisionItem = (v: unknown): v is RevisionItem =>
  object(v) && count(v.added_lines) && count(v.removed_lines) && revisionMeta(v);
const revisionBody = (v: unknown): v is RevisionText =>
  object(v) && typeof v.content_md === "string" && revisionMeta(v);
const historyPath = (key: string) => `${docPath(key)}/revisions`;
export async function historyPage(
  key: string,
  before?: number,
  signal?: AbortSignal,
): Promise<RevisionPage> {
  const x = await request(
    `${historyPath(key)}${before ? `?before_revision=${before}` : ""}`,
    signal,
  );
  const rows = x.revisions;
  if (
    x.document_id !== key ||
    !positive(x.current_revision) ||
    !Array.isArray(rows) ||
    !rows.every(revisionItem)
  )
    return invalid();
  const first = rows[0];
  const last = rows.at(-1);
  const cursor = x.next_before_revision;
  if (
    !first ||
    !last ||
    (before ? first.revision >= before : first.revision !== x.current_revision) ||
    rows.some((r, i) => i > 0 && (rows[i - 1]?.revision ?? 0) <= r.revision) ||
    !(
      cursor === null ||
      (positive(cursor) && cursor <= last.revision && (!before || cursor < before))
    )
  )
    return invalid();
  return {
    document_id: key,
    current_revision: x.current_revision,
    revisions: rows,
    next_before_revision: cursor,
  };
}
export async function revisionText(
  key: string,
  rev: number,
  signal?: AbortSignal,
): Promise<RevisionText> {
  const x = await request(`${historyPath(key)}/${rev}`, signal);
  if (!revisionBody(x) || x.revision !== rev) return invalid();
  return { ...x, content_md: x.content_md };
}
export async function restoreRevision(key: string, revision: RevisionText, expected: number) {
  if (revision.revision >= expected) return invalid();
  const x = await request(`${historyPath(key)}/${revision.revision}/restore`, undefined, "POST", {
    expected_revision: expected,
  });
  const d = decodeDetail(key, x.document ?? x);
  if (
    d.revision !== expected + 1 ||
    d.title !== revision.title ||
    d.content_md !== revision.content_md
  )
    return invalid();
  return d;
}

export type Comparison = { proposal: Doc; base: Doc };
export async function comparison(key: string, signal?: AbortSignal): Promise<Comparison> {
  const x = await request(`${docPath(key)}/revision-comparison`, signal);
  if (
    !row(x.proposal) ||
    !row(x.base) ||
    x.proposal.id !== key ||
    x.proposal.base_document_id !== x.base.id
  )
    return invalid();
  return { proposal: x.proposal, base: x.base };
}
export async function approve(pair: Comparison, inherit: boolean, operation: string) {
  const x = await request(`${docPath(pair.proposal.id)}/approve-revision`, undefined, "POST", {
    expected_proposal_revision: pair.proposal.revision,
    expected_base_revision: pair.base.revision,
    inherit_pinned_context: inherit,
    approval_message_id: operation,
  });
  if (
    !row(x.document) ||
    x.document.id !== pair.proposal.id ||
    x.document.doc_status !== "canonical" ||
    !object(x.base_document) ||
    x.base_document.id !== pair.base.id ||
    x.base_document.doc_status !== "archived"
  )
    return invalid();
  return x.document;
}

/** Local list invalidation only: no row payload, identity lookup, write or request of its own. */
export function createDocumentListUpdates() {
  let reads = 0;
  let starts = 0;
  let notifyIdle: (() => void) | undefined;
  return {
    async read<T>(load: () => Promise<T>): Promise<T> {
      reads++;
      starts++;
      try {
        return await load();
      } finally {
        reads--;
        if (reads === 0) notifyIdle?.();
      }
    },
    listen(target: EventTarget, refresh: () => unknown) {
      let attached = true;
      let dirty = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let waitingAt: number | undefined;
      function schedule() {
        if (!attached || !dirty || reads !== 0 || timer !== undefined || waitingAt === starts)
          return;
        // Yield until the resource's completion handlers have unwound; do not cancel an old read.
        timer = setTimeout(() => {
          timer = undefined;
          if (!attached || !dirty || reads !== 0 || waitingAt === starts) return;
          dirty = false;
          const epoch = starts;
          waitingAt = epoch; // several signals before a deferred loader begins share this request
          const release = () => {
            if (waitingAt === epoch) waitingAt = undefined;
          };
          try {
            const result = refresh();
            if (result && typeof (result as PromiseLike<unknown>).then === "function") {
              // Some resources return a completion promise, others schedule a load and return void.
              void Promise.resolve(result).then(release, release);
            }
          } catch {
            release(); // resource owns error/retry UI; a signal never asserts a successful read
          }
        }, 0);
      }
      function receive(event: Event) {
        const detail: unknown = (event as CustomEvent<unknown>).detail;
        if (
          !detail ||
          typeof detail !== "object" ||
          typeof (detail as { id?: unknown }).id !== "string"
        )
          return;
        if (waitingAt === starts) return;
        dirty = true;
        schedule();
      }
      notifyIdle = schedule;
      target.addEventListener("notes:document-updated", receive);
      return () => {
        attached = false;
        dirty = false;
        if (timer !== undefined) clearTimeout(timer);
        target.removeEventListener("notes:document-updated", receive);
        if (notifyIdle === schedule) notifyIdle = undefined;
      };
    },
  };
}
