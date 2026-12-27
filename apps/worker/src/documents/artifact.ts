import { generateUuidV7 } from "@ai-chat-app/shared";
import type { GenerationGuard, JobRow } from "../jobs/shared";
import { documentCacheBinds } from "./write-batches";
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
 * - doc_status と base_document_id / base_document_revision の入力組み合わせ契約は
 *   readCompleteArtifact で 400 検証済み。
 * - base_document_id が指定されている場合（改訂案）は元文書が存在し、
 *   doc_status = 'canonical' かつ project_id がジョブと一致（NULL 同士も一致）し、
 *   宣言された base_document_revision が元正本の現行 revision 以下であること
 *   （過去版の宣言は受理し、未来の基準版は拒否する）。
 */
export async function validateArtifactBase(
  db: D1Database,
  job: Pick<JobRow, "project_id">,
  artifact: CompleteArtifact,
): Promise<ArtifactBaseValidationResult> {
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
  if (artifact.base_document_revision === null || artifact.base_document_revision > base.revision) {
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
  documentId?: string;
};

/**
 * B1 complete バッチ内に組み込む AI 成果物保存の INSERT...SELECT 文を構築する。
 * 世代ガード（および base_document_id がある場合は元正本条件）を満たす場合のみ1行挿入する。
 */
export async function buildAiArtifactInsertStatements(
  db: D1Database,
  { job, artifact, actualModel, nowIso, guard, documentId }: BuildAiArtifactInsertParams,
): Promise<D1PreparedStatement[]> {
  const cache = await documentCacheBinds(artifact.content_md);
  const docId =
    documentId ??
    generateUuidV7({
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
             id, project_id, doc_kind, title, content_md, content_sha256, summary_cache, summary_source_sha256, summary_algo_version,
             author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
             doc_status, base_document_id, base_document_revision,
             is_pinned_context, revision, created_at, updated_at
           )
           SELECT ?, ?, 'ai_artifact', ?, ?, ?, ?, ?, ?,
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
          ...cache,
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

  if (artifact.base_document_revision === null) {
    throw new RangeError("base_document_revision is required when base_document_id is set");
  }

  const baseGuard = buildArtifactBaseGuard(job.project_id, artifact.base_document_id);

  // 保存する base_document_revision は起案時の宣言値そのまま。
  // 保存時点の元正本 revision でのフォールバック置換は行わない（D-2 競合検出のため）。
  return [
    db
      .prepare(
        `INSERT INTO documents (
           id, project_id, doc_kind, title, content_md, content_sha256, summary_cache, summary_source_sha256, summary_algo_version,
           author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
           doc_status, base_document_id, base_document_revision,
           is_pinned_context, revision, created_at, updated_at
         )
         SELECT ?, ?, 'ai_artifact', ?, ?, ?, ?, ?, ?,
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
        ...cache,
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
