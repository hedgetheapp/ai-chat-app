import { type AcceptanceSnapshot, acceptanceGuard } from "../jobs/acceptance";
import { nextUpdatedAtSql } from "../jobs/shared";
import { AUDIT_EVENT_TYPES, auditInsertStatementGuarded } from "../observability/audit";
import { incrementTaskListVersionStatement, type SqlGuard } from "./list-versions";
import { makeVersionGuard } from "./write-batches";

export type OrganizeItemStatus =
  | "applied"
  | "already_applied"
  | "conflict"
  | "requires_reconfirmation"
  | "invalid_item"
  | "dependency_unmet";

export type OrganizeItemResult = {
  item_key: string;
  status: OrganizeItemStatus;
  task_id?: string;
  job_id?: string;
  document_id?: string;
  reason?: string;
};

export type PlannedAddUserTask = {
  itemKey: string;
  taskId: string;
  title: string;
  descriptionMd: string;
  projectId: string | null;
  estimatedSec: number | null;
  scheduledDate: string;
  linkedConversationId: string;
};

export type PlannedDelegateAiTask = {
  itemKey: string;
  taskId: string;
  instructionMessageId: string;
  jobId: string;
  title: string;
  descriptionMd: string;
  ownerMemberId: string;
  projectId: string | null;
  estimatedSec: number | null;
  scheduledDate: string;
  conversationId: string;
  conversationProjectId: string | null;
  acceptance: AcceptanceSnapshot;
  retryPolicy: string;
  maxAttempts: number;
};

export type PlannedReorderUpdate = {
  taskId: string;
  expectedRevision: number;
  newSortOrder: number;
};

export type PlannedReorderUserTasks = {
  itemKey: string;
  scheduledDate: string;
  baseListVersion: number;
  updates: PlannedReorderUpdate[];
};

export type PlannedLinkDocument = {
  itemKey: string;
  taskId: string;
  documentId: string;
  projectId: string | null;
  expectedRevision: number;
  alreadyLinked: boolean;
  affectedUserDate: string | null;
};

export type ApplyOrganizationWriteBatchParams = {
  appUserId: string;
  operationId: string;
  fingerprint: string;
  proposalId: string;
  targetDate: string;
  approvalBasisKind: "card" | "instruction";
  approvalRef: string;
  nowIso: string;
  adds: PlannedAddUserTask[];
  delegations: PlannedDelegateAiTask[];
  reorder: PlannedReorderUserTasks | null;
  links: PlannedLinkDocument[];
  results: OrganizeItemResult[];
};

export type DelegatedJobNotification = {
  jobId: string;
  providerId: string;
  appliedItemStatementIndex: number;
};

export type ApplyOrganizationWriteBatch = {
  statements: D1PreparedStatement[];
  delegatedNotifications: DelegatedJobNotification[];
  operationStatementIndex: number;
};

function notYetAppliedGuard(proposalId: string, itemKey: string): SqlGuard {
  return {
    sql: `NOT EXISTS (
      SELECT 1 FROM task_organization_applied_items
      WHERE proposal_message_id = ? AND item_key = ?
    )`,
    binds: [proposalId, itemKey],
  };
}

/**
 * B2 整理案反映（apply-organization）の単一書き込みバッチを構築する。
 * 追加 -> 委任 -> 並び替え -> リンク -> 影響日付別一覧版加算 -> D-5b 監査 -> operations 保存
 * の順で全書き込みを単一 db.batch に収める。
 */
export function buildApplyOrganizationWriteBatch(
  db: D1Database,
  params: ApplyOrganizationWriteBatchParams,
): ApplyOrganizationWriteBatch {
  const {
    appUserId,
    operationId,
    fingerprint,
    proposalId,
    targetDate,
    approvalBasisKind,
    approvalRef,
    nowIso,
    adds,
    delegations,
    reorder,
    links,
    results,
  } = params;

  const statements: D1PreparedStatement[] = [];
  const delegatedNotifications: DelegatedJobNotification[] = [];
  const affectedDateKeys = new Map<string, string[]>();

  const registerAffectedDate = (date: string, itemKey: string) => {
    const keys = affectedDateKeys.get(date);
    if (keys) {
      keys.push(itemKey);
    } else {
      affectedDateKeys.set(date, [itemKey]);
    }
  };

  // 1. add_user_tasks
  for (const add of adds) {
    const notApplied = notYetAppliedGuard(proposalId, add.itemKey);
    const projectCondition =
      add.projectId !== null
        ? "AND EXISTS (SELECT 1 FROM projects WHERE id = ? AND status = 'active')"
        : "";
    const projectBinds = add.projectId !== null ? [add.projectId] : [];

    statements.push(
      db
        .prepare(
          `INSERT INTO tasks (
             id, owner_type, owner_member_id, project_id, title, description_md,
             scheduled_date, sort_order, status, source_type, estimated_sec,
             linked_conversation_id, revision, created_at, updated_at
           )
           SELECT ?, 'user', NULL, ?, ?, ?,
                  ?, COALESCE((SELECT MAX(sort_order) FROM tasks WHERE owner_type = 'user' AND scheduled_date = ?), 0) + 1,
                  'todo', 'ai_organized_approved', ?,
                  ?, 1, ?, ?
           WHERE ${notApplied.sql}
             ${projectCondition}`,
        )
        .bind(
          add.taskId,
          add.projectId,
          add.title,
          add.descriptionMd,
          add.scheduledDate,
          add.scheduledDate,
          add.estimatedSec,
          add.linkedConversationId,
          nowIso,
          nowIso,
          ...notApplied.binds,
          ...projectBinds,
        ),
    );

    const appliedResultJson = JSON.stringify({
      task_id: add.taskId,
      affected_date: add.scheduledDate,
    });
    statements.push(
      db
        .prepare(
          `INSERT INTO task_organization_applied_items (
             proposal_message_id, item_key, operation_id, result_json, applied_at
           )
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ?)
             AND (${notApplied.sql})`,
        )
        .bind(
          proposalId,
          add.itemKey,
          operationId,
          appliedResultJson,
          nowIso,
          add.taskId,
          ...notApplied.binds,
        ),
    );
    registerAffectedDate(add.scheduledDate, add.itemKey);
  }

  // 2. delegate_ai_tasks
  for (const del of delegations) {
    const accGuard = acceptanceGuard(del.acceptance);
    const notApplied = notYetAppliedGuard(proposalId, del.itemKey);
    const combinedSql = `(${accGuard.sql}) AND (${notApplied.sql})`;
    const combinedBinds = [...accGuard.binds, ...notApplied.binds];

    const instructionContent = del.descriptionMd
      ? `${del.title}\n\n${del.descriptionMd}`
      : del.title;
    const instructionActionsJson = JSON.stringify({
      kind: "delegation_instruction",
      task_id: del.taskId,
      proposal_id: proposalId,
      item_key: del.itemKey,
    });

    // (a) 会話の順序採番
    statements.push(
      db
        .prepare(
          `UPDATE conversations
           SET last_server_seq = last_server_seq + 1,
               last_turn_seq = last_turn_seq + 1,
               updated_at = ${nextUpdatedAtSql}
           WHERE id = ? AND ${combinedSql}`,
        )
        .bind(nowIso, del.conversationId, ...combinedBinds),
    );

    // (b) 指示メッセージ作成
    statements.push(
      db
        .prepare(
          `INSERT INTO messages (
             id, conversation_id, project_id, server_seq, turn_seq,
             sender_type, content_md, delivery_status, structured_actions_json,
             created_at, updated_at
           )
           SELECT ?, ?, ?, last_server_seq, last_turn_seq,
                  'user', ?, 'accepted', ?, ?, ?
           FROM conversations
           WHERE id = ? AND ${combinedSql}`,
        )
        .bind(
          del.instructionMessageId,
          del.conversationId,
          del.conversationProjectId,
          instructionContent,
          instructionActionsJson,
          nowIso,
          nowIso,
          del.conversationId,
          ...combinedBinds,
        ),
    );

    // (c) ai_jobs 作成（受付規則 + user_approval）
    statements.push(
      db
        .prepare(
          `INSERT INTO ai_jobs (
             id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
             target_member_id, provider_id, effective_model, effective_effort,
             effective_custom_prompt, effective_config_hash, job_type, status,
             retry_policy, max_attempts, baton_source_type, estimated_sec,
             created_at, updated_at
           )
           SELECT ?, m.id, ?, m.conversation_id, m.id, m.turn_seq,
                  ?, ?, ?, ?, ?, ?, 'chat_reply', 'queued',
                  ?, ?, 'user_approval', ?, ?, ?
           FROM messages AS m
           WHERE m.id = ? AND ${combinedSql}`,
        )
        .bind(
          del.jobId,
          del.projectId,
          del.ownerMemberId,
          del.acceptance.member.provider_id,
          del.acceptance.effective.model,
          del.acceptance.effective.effort,
          del.acceptance.effective.custom_prompt,
          del.acceptance.effective.config_hash,
          del.retryPolicy,
          del.maxAttempts,
          del.estimatedSec,
          nowIso,
          nowIso,
          del.instructionMessageId,
          ...combinedBinds,
        ),
    );

    // (d) AI 担当タスク行作成（linked_job_id でジョブと結合）
    statements.push(
      db
        .prepare(
          `INSERT INTO tasks (
             id, owner_type, owner_member_id, project_id, title, description_md,
             scheduled_date, sort_order, status, source_type, estimated_sec,
             linked_conversation_id, linked_job_id, revision, created_at, updated_at
           )
           SELECT ?, 'ai_member', ?, ?, ?, ?,
                  ?, 0, 'todo', 'ai_delegated', ?,
                  ?, ?, 1, ?, ?
           WHERE EXISTS (SELECT 1 FROM ai_jobs WHERE id = ?)
             AND ${combinedSql}`,
        )
        .bind(
          del.taskId,
          del.ownerMemberId,
          del.projectId,
          del.title,
          del.descriptionMd,
          del.scheduledDate,
          del.estimatedSec,
          del.conversationId,
          del.jobId,
          nowIso,
          nowIso,
          del.jobId,
          ...combinedBinds,
        ),
    );

    // (e) 反映済み記録
    const appliedResultJson = JSON.stringify({
      task_id: del.taskId,
      job_id: del.jobId,
    });
    const appliedItemStatementIndex = statements.length;
    statements.push(
      db
        .prepare(
          `INSERT INTO task_organization_applied_items (
             proposal_message_id, item_key, operation_id, result_json, applied_at
           )
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ? AND linked_job_id = ?)
             AND (${notApplied.sql})`,
        )
        .bind(
          proposalId,
          del.itemKey,
          operationId,
          appliedResultJson,
          nowIso,
          del.taskId,
          del.jobId,
          ...notApplied.binds,
        ),
    );
    delegatedNotifications.push({
      jobId: del.jobId,
      providerId: del.acceptance.member.provider_id,
      appliedItemStatementIndex,
    });
  }

  // 3. reorder_user_tasks
  if (reorder !== null) {
    const versionGuard = makeVersionGuard(reorder.scheduledDate, reorder.baseListVersion);
    const notApplied = notYetAppliedGuard(proposalId, reorder.itemKey);

    for (const upd of reorder.updates) {
      statements.push(
        db
          .prepare(
            `UPDATE tasks
             SET sort_order = ?, revision = revision + 1, updated_at = ?
             WHERE id = ? AND owner_type = 'user' AND scheduled_date = ? AND revision = ?
               AND (${versionGuard.sql})
               AND (${notApplied.sql})`,
          )
          .bind(
            upd.newSortOrder,
            nowIso,
            upd.taskId,
            reorder.scheduledDate,
            upd.expectedRevision,
            ...versionGuard.binds,
            ...notApplied.binds,
          ),
      );
    }

    const appliedResultJson = JSON.stringify({
      affected_date: reorder.scheduledDate,
    });
    statements.push(
      db
        .prepare(
          `INSERT INTO task_organization_applied_items (
             proposal_message_id, item_key, operation_id, result_json, applied_at
           )
           SELECT ?, ?, ?, ?, ?
           WHERE (${versionGuard.sql})
             AND (${notApplied.sql})`,
        )
        .bind(
          proposalId,
          reorder.itemKey,
          operationId,
          appliedResultJson,
          nowIso,
          ...versionGuard.binds,
          ...notApplied.binds,
        ),
    );
    if (reorder.updates.length > 0) {
      registerAffectedDate(reorder.scheduledDate, reorder.itemKey);
    }
  }

  // 4. link_documents
  for (const link of links) {
    const notApplied = notYetAppliedGuard(proposalId, link.itemKey);

    if (link.alreadyLinked) {
      const appliedResultJson = JSON.stringify({
        task_id: link.taskId,
        document_id: link.documentId,
        already_linked: true,
      });
      statements.push(
        db
          .prepare(
            `INSERT INTO task_organization_applied_items (
               proposal_message_id, item_key, operation_id, result_json, applied_at
             )
             SELECT ?, ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
             )
               AND (${notApplied.sql})`,
          )
          .bind(
            proposalId,
            link.itemKey,
            operationId,
            appliedResultJson,
            nowIso,
            link.taskId,
            link.documentId,
            ...notApplied.binds,
          ),
      );
      continue;
    }

    statements.push(
      db
        .prepare(
          `INSERT INTO task_document_links (
             task_id, document_id, link_type, created_by_type, created_at
           )
           SELECT ?, ?, 'manual', 'user', ?
           WHERE EXISTS (
             SELECT 1 FROM tasks WHERE id = ? AND revision = ? AND project_id IS ?
           )
             AND EXISTS (
               SELECT 1 FROM documents WHERE id = ? AND doc_status <> 'archived' AND project_id IS ?
             )
             AND NOT EXISTS (
               SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
             )
             AND (${notApplied.sql})`,
        )
        .bind(
          link.taskId,
          link.documentId,
          nowIso,
          link.taskId,
          link.expectedRevision,
          link.projectId,
          link.documentId,
          link.projectId,
          link.taskId,
          link.documentId,
          ...notApplied.binds,
        ),
    );

    statements.push(
      db
        .prepare(
          `UPDATE tasks
           SET revision = revision + 1, updated_at = ?
           WHERE id = ? AND revision = ?
             AND EXISTS (
               SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
             )
             AND (${notApplied.sql})`,
        )
        .bind(
          nowIso,
          link.taskId,
          link.expectedRevision,
          link.taskId,
          link.documentId,
          ...notApplied.binds,
        ),
    );

    const appliedResultJson = JSON.stringify({
      task_id: link.taskId,
      document_id: link.documentId,
      ...(link.affectedUserDate !== null ? { affected_date: link.affectedUserDate } : {}),
    });
    statements.push(
      db
        .prepare(
          `INSERT INTO task_organization_applied_items (
             proposal_message_id, item_key, operation_id, result_json, applied_at
           )
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
           )
             AND (${notApplied.sql})`,
        )
        .bind(
          proposalId,
          link.itemKey,
          operationId,
          appliedResultJson,
          nowIso,
          link.taskId,
          link.documentId,
          ...notApplied.binds,
        ),
    );

    if (link.affectedUserDate !== null) {
      registerAffectedDate(link.affectedUserDate, link.itemKey);
    }
  }

  // 5. 影響日付ごとの一覧版加算（1コミット・1日付につき最大1回、全項目書き込みの後）
  for (const [date, itemKeys] of affectedDateKeys) {
    const placeholders = itemKeys.map(() => "?").join(", ");
    const dateGuard: SqlGuard = {
      sql: `EXISTS (
        SELECT 1 FROM task_organization_applied_items
        WHERE proposal_message_id = ? AND operation_id = ?
          AND item_key IN (${placeholders})
      )`,
      binds: [proposalId, operationId, ...itemKeys],
    };
    statements.push(incrementTaskListVersionStatement(db, "user", date, dateGuard));
  }

  // 6. D-5b 監査記録（operations 挿入と同じ条件に連動）
  const opNotExistsGuard: SqlGuard = {
    sql: `NOT EXISTS (
      SELECT 1 FROM operations WHERE app_user_id = ? AND operation_id = ?
    )`,
    binds: [appUserId, operationId],
  };
  const appliedItemKeys = results
    .filter((entry) => entry.status === "applied")
    .map((entry) => entry.item_key);

  statements.push(
    auditInsertStatementGuarded(
      db,
      {
        actorType: "user",
        actorId: appUserId,
        eventType: AUDIT_EVENT_TYPES.taskOrganizationApplied,
        targetType: "message",
        targetId: proposalId,
        traceId: approvalRef,
        summary: {
          operation_id: operationId,
          target_date: targetDate,
          approval_basis_kind: approvalBasisKind,
          applied_item_keys: appliedItemKeys,
          approved_at: nowIso,
        },
      },
      nowIso,
      { sql: opNotExistsGuard.sql, binds: [...opNotExistsGuard.binds] },
    ),
  );

  // 7. operations 保存（コミット後の対象日一覧版を SQL で取得して応答 JSON を確定）
  const operationStatementIndex = statements.length;
  statements.push(
    db
      .prepare(
        `INSERT INTO operations (
           app_user_id, operation_id, command_type, request_fingerprint,
           response_json, created_at
         )
         SELECT ?, ?, 'apply_organization', ?,
                json_object(
                  'proposal_id', ?,
                  'operation_id', ?,
                  'target_date', ?,
                  'list_version', COALESCE(
                    (SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?),
                    0
                  ),
                  'results', json(?)
                ),
                ?
         WHERE ${opNotExistsGuard.sql}`,
      )
      .bind(
        appUserId,
        operationId,
        fingerprint,
        proposalId,
        operationId,
        targetDate,
        targetDate,
        JSON.stringify(results),
        nowIso,
        ...opNotExistsGuard.binds,
      ),
  );

  return {
    statements,
    delegatedNotifications,
    operationStatementIndex,
  };
}
