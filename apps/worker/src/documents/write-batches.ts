import {
  type DocumentKind,
  defaultWebCryptoSha256Hex,
  extractDocumentSummary,
  SUMMARY_ALGO_VERSION,
} from "@ai-chat-app/shared";
import { AUDIT_EVENT_TYPES, auditInsertStatementGuarded } from "../observability/audit";
import {
  incrementTaskListVersionStatement,
  type SqlGuard,
  selectTaskListVersionStatement,
  type TaskOwnerType,
} from "../tasks/list-versions";

export type ApproveRevisionWriteBatchParams = {
  appUserId: string;
  proposalId: string;
  baseId: string;
  projectId: string | null;
  baseDocumentRevision: number;
  expectedProposalRevision: number;
  expectedBaseRevision: number;
  inheritPinnedContext: boolean;
  approvalMessageId: string;
  nowIso: string;
};

export type ApproveRevisionWriteBatch = {
  statements: D1PreparedStatement[];
  auditResultIndex: number;
  proposalResultIndex: number;
  baseResultIndex: number;
};

/**
 * 改訂案承認の書き込みバッチを構築する。
 * 監査記録の挿入・改訂案の canonical 化・元正本の archived 化を単一バッチに収める。
 * 先頭の監査挿入と改訂案更新は両行の事前状態を完全検証し、
 * 末尾の元文書更新は元文書の状態と改訂案が canonical になったことを検証する。
 */
export function buildApproveRevisionWriteBatch(
  db: D1Database,
  params: ApproveRevisionWriteBatchParams,
): ApproveRevisionWriteBatch {
  const {
    appUserId,
    proposalId,
    baseId,
    projectId,
    baseDocumentRevision,
    expectedProposalRevision,
    expectedBaseRevision,
    inheritPinnedContext,
    approvalMessageId,
    nowIso,
  } = params;
  if (baseDocumentRevision !== expectedBaseRevision) {
    throw new RangeError("baseDocumentRevision must match expectedBaseRevision");
  }
  const inheritFlag = inheritPinnedContext ? 1 : 0;

  const preGuard = {
    sql: `EXISTS (
            SELECT 1 FROM documents
            WHERE id = ?
              AND doc_status = 'proposal'
              AND base_document_id = ?
              AND base_document_revision = ?
              AND revision = ?
          ) AND EXISTS (
            SELECT 1 FROM documents
            WHERE id = ?
              AND doc_status = 'canonical'
              AND project_id IS ?
              AND revision = ?
          )`,
    binds: [
      proposalId,
      baseId,
      baseDocumentRevision,
      expectedProposalRevision,
      baseId,
      projectId,
      expectedBaseRevision,
    ],
  };

  return {
    statements: [
      auditInsertStatementGuarded(
        db,
        {
          actorType: "user",
          actorId: appUserId,
          eventType: AUDIT_EVENT_TYPES.documentRevisionApproved,
          targetType: "document",
          targetId: proposalId,
          traceId: approvalMessageId,
          summary: {
            base_document_id: baseId,
            approval_message_id: approvalMessageId,
            approved_at: nowIso,
            inherit_pinned_context: inheritPinnedContext,
          },
        },
        nowIso,
        preGuard,
      ),
      db
        .prepare(
          `UPDATE documents
           SET doc_status = 'canonical',
               is_favorite = 0,
               is_pinned_context = CASE
                 WHEN ? = 1 THEN (SELECT is_pinned_context FROM documents WHERE id = ?)
                 ELSE 0
               END,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?
             AND doc_status = 'proposal'
             AND base_document_id = ?
             AND base_document_revision = ?
             AND revision = ?
             AND EXISTS (
               SELECT 1 FROM documents
               WHERE id = ?
                 AND doc_status = 'canonical'
                 AND project_id IS ?
                 AND revision = ?
             )
           RETURNING *`,
        )
        .bind(
          inheritFlag,
          baseId,
          nowIso,
          proposalId,
          baseId,
          baseDocumentRevision,
          expectedProposalRevision,
          baseId,
          projectId,
          expectedBaseRevision,
        ),
      db
        .prepare(
          `UPDATE documents
           SET doc_status = 'archived',
               is_pinned_context = 0,
               is_favorite = 0,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?
             AND doc_status = 'canonical'
             AND project_id IS ?
             AND revision = ?
             AND EXISTS (
               SELECT 1 FROM documents
               WHERE id = ?
                 AND doc_status = 'canonical'
                 AND base_document_id = ?
                 AND revision = ?
             )
           RETURNING id, revision`,
        )
        .bind(
          nowIso,
          baseId,
          projectId,
          expectedBaseRevision,
          proposalId,
          baseId,
          expectedProposalRevision + 1,
        ),
    ],
    auditResultIndex: 0,
    proposalResultIndex: 1,
    baseResultIndex: 2,
  };
}

export type CreateAndLinkWriteBatchParams = {
  taskId: string;
  documentId: string;
  projectId: string | null;
  docKind: DocumentKind;
  title: string;
  contentMd: string;
  expectedRevision: number;
  scheduledDate: string | null;
  ownerType: TaskOwnerType;
  nowIso: string;
};

export type CreateAndLinkWriteBatch = {
  statements: D1PreparedStatement[];
  docInsertIndex: number;
  linkInsertIndex: number;
  taskUpdateIndex: number;
  versionSelectIndex: number | null;
};

/**
 * 新規文書作成＋タスク紐づけ（create-and-link）の書き込みバッチを構築する。
 * 文書 INSERT は存在ガードなしの通常 INSERT（タスク条件のみ）とし、
 * 同一 ID の競合作成は主キー一意制約違反でバッチ全体をロールバックさせる。
 * タスク側の revision / scheduled_date / owner_type 不一致時は、
 * すべての更新系 statement が changes = 0 となる（末尾の一覧版取得 SELECT は除く）。
 */
export async function buildCreateAndLinkWriteBatch(
  db: D1Database,
  params: CreateAndLinkWriteBatchParams,
): Promise<CreateAndLinkWriteBatch> {
  const {
    taskId,
    documentId,
    projectId,
    docKind,
    title,
    contentMd,
    expectedRevision,
    scheduledDate,
    ownerType,
    nowIso,
  } = params;

  const taskGuard: SqlGuard = {
    sql: `EXISTS (
            SELECT 1 FROM tasks
            WHERE id = ? AND revision = ? AND scheduled_date IS ? AND owner_type = ?
          )`,
    binds: [taskId, expectedRevision, scheduledDate, ownerType],
  };

  const statements: D1PreparedStatement[] = [];
  if (scheduledDate !== null) {
    statements.push(incrementTaskListVersionStatement(db, ownerType, scheduledDate, taskGuard));
  }

  const cache = await documentCacheBinds(contentMd);
  const docInsertIndex = statements.length;
  statements.push(
    db
      .prepare(
        `INSERT INTO documents (
           id, project_id, doc_kind, title, content_md, content_sha256, summary_cache, summary_source_sha256, summary_algo_version,
           author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
           doc_status, base_document_id, base_document_revision,
           is_pinned_context, revision, created_at, updated_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?,
                'user', NULL, NULL, NULL,
                'draft', NULL, NULL,
                0, 1, ?, ?
         WHERE ${taskGuard.sql}`,
      )
      .bind(
        documentId,
        projectId,
        docKind,
        title,
        contentMd,
        ...cache,
        nowIso,
        nowIso,
        ...taskGuard.binds,
      ),
  );

  const linkInsertIndex = statements.length;
  statements.push(
    db
      .prepare(
        `INSERT INTO task_document_links (
           task_id, document_id, link_type, created_by_type, created_at
         )
         SELECT ?, ?, 'manual', 'user', ?
         WHERE (${taskGuard.sql})
           AND EXISTS (SELECT 1 FROM documents WHERE id = ?)
           AND NOT EXISTS (
                 SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
               )`,
      )
      .bind(taskId, documentId, nowIso, ...taskGuard.binds, documentId, taskId, documentId),
  );

  const taskUpdateIndex = statements.length;
  statements.push(
    db
      .prepare(
        `UPDATE tasks
         SET revision = revision + 1, updated_at = ?
         WHERE id = ?
           AND revision = ?
           AND scheduled_date IS ?
           AND owner_type = ?
           AND EXISTS (SELECT 1 FROM documents WHERE id = ?)
           AND EXISTS (
                 SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
               )
         RETURNING *`,
      )
      .bind(
        nowIso,
        taskId,
        expectedRevision,
        scheduledDate,
        ownerType,
        documentId,
        taskId,
        documentId,
      ),
  );

  let versionSelectIndex: number | null = null;
  if (scheduledDate !== null) {
    versionSelectIndex = statements.length;
    statements.push(selectTaskListVersionStatement(db, ownerType, scheduledDate));
  }

  return {
    statements,
    docInsertIndex,
    linkInsertIndex,
    taskUpdateIndex,
    versionSelectIndex,
  };
}

/** Values are bound into the same statement as the exact contentMd used here. */
export async function documentCacheBinds(
  contentMd: string,
): Promise<[string, string | null, string, number]> {
  const hash = await defaultWebCryptoSha256Hex(contentMd);
  return [hash, extractDocumentSummary(contentMd), hash, SUMMARY_ALGO_VERSION];
}
