import type { DocumentKind, DocumentStatus, TaskStatus } from "@ai-chat-app/shared";
import type { TaskOwnerType } from "../tasks/list-versions";

export type DocumentAuthorType = "user" | "ai_member";

export type DocumentRow = {
  id: string;
  project_id: string | null;
  doc_kind: DocumentKind;
  title: string;
  content_md: string;
  author_type: DocumentAuthorType;
  author_member_id: string | null;
  author_model_snapshot: string | null;
  author_effort_snapshot: string | null;
  doc_status: DocumentStatus;
  base_document_id: string | null;
  base_document_revision: number | null;
  is_pinned_context: 0 | 1;
  is_favorite: 0 | 1;
  revision: number;
  created_at: string;
  updated_at: string;
};

export type DocumentRowWithMemberName = DocumentRow & {
  author_member_name: string | null;
};

export type DocumentAuthor = {
  type: DocumentAuthorType;
  member_id: string | null;
  display_name: string | null;
  model_snapshot: string | null;
  effort_snapshot: string | null;
};

export type DocumentWithAuthor = DocumentRow & {
  author: DocumentAuthor;
};

export type BaseDocumentInfo = {
  id: string;
  revision: number;
  base_document_revision: number | null;
  doc_status: DocumentStatus;
};

export type DocumentDetail = DocumentWithAuthor & {
  base_document: BaseDocumentInfo | null;
  successor_document_id: string | null;
  latest_canonical_document_id: string | null;
};

export type TaskDocumentLinkRow = {
  task_id: string;
  document_id: string;
  link_type: "manual" | "ai_generated" | "inline_wikilink";
  created_by_type: "user" | "ai_member";
  created_at: string;
};

export type LinkedDocumentItem = {
  id: string;
  is_favorite: 0 | 1;
  title: string;
  doc_status: DocumentStatus;
  doc_kind: DocumentKind;
  project_id: string | null;
  link_type: "manual" | "ai_generated" | "inline_wikilink";
  created_by_type: "user" | "ai_member";
  linked_at: string;
};

export type LinkedTaskItem = {
  id: string;
  title: string;
  scheduled_date: string | null;
  task_status: TaskStatus;
  owner_type: TaskOwnerType;
  project_id: string | null;
  owner_member_id: string | null;
  linked_job_id: string | null;
  revision: number;
  link_type: "manual" | "ai_generated" | "inline_wikilink";
  created_by_type: "user" | "ai_member";
  linked_at: string;
};

export type CompleteArtifactDocStatus = "draft" | "proposal" | "minutes";

export type CompleteArtifact = {
  title: string;
  content_md: string;
  doc_status: CompleteArtifactDocStatus;
  base_document_id: string | null;
  base_document_revision: number | null;
};

export function formatAiAuthorFallback(memberId: string | null): string {
  return `AI メンバー（ID：${memberId ?? ""}）`;
}

// Migration 0028 adds storage-only columns to SELECT d.* and RETURNING *.
// Use a runtime projection, not a narrower type assertion on the response.
type DocumentProjectionInput = DocumentRowWithMemberName & {
  summary_cache?: string | null;
  summary_source_sha256?: string | null;
  summary_algo_version?: number | null;
  content_sha256?: string | null;
};

export function attachAuthor(row: DocumentProjectionInput): DocumentWithAuthor {
  const {
    author_member_name: memberName,
    summary_cache: _summaryCache,
    summary_source_sha256: _summarySourceSha256,
    summary_algo_version: _summaryAlgoVersion,
    content_sha256: _contentSha256,
    ...doc
  } = row;
  const displayName =
    doc.author_type === "user"
      ? null
      : (memberName ?? formatAiAuthorFallback(doc.author_member_id));

  return {
    ...doc,
    author: {
      type: doc.author_type,
      member_id: doc.author_member_id,
      display_name: displayName,
      model_snapshot: doc.author_model_snapshot,
      effort_snapshot: doc.author_effort_snapshot,
    },
  };
}
