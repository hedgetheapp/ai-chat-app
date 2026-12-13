import { generateUuidV7 } from "@ai-chat-app/shared";
import type { GenerationGuard, JobRow } from "../jobs/shared";
import type { CompleteArtifact } from "./types";

export const COMPLETE_ARTIFACT_DOC_STATUSES = ["draft", "proposal", "minutes"] as const;

type BaseDocumentCheckRow = {
  id: string;
  project_id: string | null;
  doc_status: string;
  revision: number;
};

export type ArtifactBaseValidationResult =
  | { ok: true }
  | { ok: false; error: "artifact_base_invalid" };

/**
 * complete ハンドラでの事前検証：
 * - doc_status === 'proposal' なら base_document_id が必須。
 * - base_document_id が指定されている場合は元文書が存在し、
 *   doc_status = 'canonical' かつ project_id がジョブと一致（NULL 同士も一致）すること。
 */
export async function validateArtifactBase(
  db: D1Database,
  job: Pick<JobRow, "project_id">,
  artifact: CompleteArtifact,
): Promise<ArtifactBaseValidationResult> {
  if (artifact.doc_status === "proposal" && artifact.base_document_id === null) {
    return { ok: false, error: "artifact_base_invalid" };
  }
  if (artifact.base_document_id === null) {
    return { ok: true };
  }
  const base = await db
    .prepare("SELECT id, project_id, doc_status, revision FROM documents WHERE id = ?")
    .bind(artifact.base_document_id)
    .first<BaseDocumentCheckRow>();
  if (base?.doc_status !== "canonical" || base.project_id !== job.project_id) {
    return { ok: false, error: "artifact_base_invalid" };
  }
  return { ok: true };
}

/**
 * base_document_id が指定された成果物について、書き込み時点でも元正本が
 * canonical かつ同一プロジェクトであることを確認する SQL ガードを返す。
 */
export function buildArtifactBaseGuard(
  jobProjectId: string | null,
  baseDocumentId: string,
): GenerationGuard {
  return {
    sql: `EXISTS (
      SELECT 1 FROM documents
      WHERE id = ? AND doc_status = 'canonical' AND project_id IS ?
    )`,
    binds: [baseDocumentId, jobProjectId],
  };
}

export type BuildAiArtifactInsertParams = {
  job: JobRow;
  artifact: CompleteArtifact;
  actualModel: string | null;
  nowIso: string;
  guard: GenerationGuard;
};

/**
 * B1 complete バッチ内に組み込む AI 成果物保存の INSERT...SELECT 文を構築する。
 * 世代ガード（および base_document_id がある場合は元正本条件）を満たす場合のみ1行挿入する。
 */
export function buildAiArtifactInsertStatements(
  db: D1Database,
  { job, artifact, actualModel, nowIso, guard }: BuildAiArtifactInsertParams,
): D1PreparedStatement[] {
  const docId = generateUuidV7({
    timestampMs: Date.parse(nowIso),
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
  const modelSnapshot = actualModel ?? job.effective_model;
  const effortSnapshot = job.effective_effort;

  if (artifact.base_document_id === null) {
    return [
      db
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
             doc_status, base_document_id, base_document_revision,
             is_pinned_context, revision, created_at, updated_at
           )
           SELECT ?, ?, 'ai_artifact', ?, ?,
                  'ai_member', ?, ?, ?,
                  ?, NULL, NULL,
                  0, 1, ?, ?
           WHERE ${guard.sql}`,
        )
        .bind(
          docId,
          job.project_id,
          artifact.title,
          artifact.content_md,
          job.target_member_id,
          modelSnapshot,
          effortSnapshot,
          artifact.doc_status,
          nowIso,
          nowIso,
          ...guard.binds,
        ),
    ];
  }

  const baseGuard = buildArtifactBaseGuard(job.project_id, artifact.base_document_id);

  if (artifact.base_document_revision !== null) {
    return [
      db
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
             doc_status, base_document_id, base_document_revision,
             is_pinned_context, revision, created_at, updated_at
           )
           SELECT ?, ?, 'ai_artifact', ?, ?,
                  'ai_member', ?, ?, ?,
                  ?, ?, ?,
                  0, 1, ?, ?
           WHERE (${guard.sql}) AND (${baseGuard.sql})`,
        )
        .bind(
          docId,
          job.project_id,
          artifact.title,
          artifact.content_md,
          job.target_member_id,
          modelSnapshot,
          effortSnapshot,
          artifact.doc_status,
          artifact.base_document_id,
          artifact.base_document_revision,
          nowIso,
          nowIso,
          ...guard.binds,
          ...baseGuard.binds,
        ),
    ];
  }

  // base_document_revision が未宣言の場合は、保存時点の元正本 revision をフォールバックとして記録する。
  return [
    db
      .prepare(
        `INSERT INTO documents (
           id, project_id, doc_kind, title, content_md,
           author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
           doc_status, base_document_id, base_document_revision,
           is_pinned_context, revision, created_at, updated_at
         )
         SELECT ?, ?, 'ai_artifact', ?, ?,
                'ai_member', ?, ?, ?,
                ?, ?, (SELECT revision FROM documents WHERE id = ?),
                0, 1, ?, ?
         WHERE (${guard.sql}) AND (${baseGuard.sql})`,
      )
      .bind(
        docId,
        job.project_id,
        artifact.title,
        artifact.content_md,
        job.target_member_id,
        modelSnapshot,
        effortSnapshot,
        artifact.doc_status,
        artifact.base_document_id,
        artifact.base_document_id,
        nowIso,
        nowIso,
        ...guard.binds,
        ...baseGuard.binds,
      ),
  ];
}
