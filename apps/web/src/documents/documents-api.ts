import { extractDocumentSummary } from "@ai-chat-app/shared";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { invalid, request } from "../tasks/api";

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
export type Detail = Doc & {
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
export async function detail(key: string, signal?: AbortSignal) {
  const { document: d } = await request(docPath(key), signal);
  if (
    !row(d) ||
    d.id !== key ||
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
export type Filters = { archived: boolean; status: string; kind: string; pinned: boolean };
export function visible(rows: Doc[], f: Filters) {
  return rows
    .filter(
      (d) =>
        (d.doc_status === "archived") === f.archived &&
        (!f.kind || d.doc_kind === f.kind) &&
        (f.archived ||
          ((!f.status || f.status === d.doc_status) &&
            (!f.pinned || (d.doc_status === "canonical" && d.is_pinned_context === 1)))),
    )
    .sort(
      (a, b) =>
        Date.parse(b.updated_at) - Date.parse(a.updated_at) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}
export function changes(base: Doc, title: string, body: string) {
  return {
    ...(title !== base.title && { title }),
    ...(body !== base.content_md && { content_md: body }),
  };
}
