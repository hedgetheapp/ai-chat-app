import { type AcceptanceSnapshot, acceptanceGuard } from "../jobs/acceptance";
import { nextUpdatedAtSql } from "../jobs/shared";
import { AUDIT_EVENT_TYPES, auditInsertStatementSqlSummary } from "../observability/audit";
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

export type PlannedItemOutcome = {
  seq: number;
  item_key: string;
  planned_status: OrganizeItemStatus;
  planned_reason?: string;
  document_id?: string;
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

export type PlannedReorderExpectedTask = {
  taskId: string;
  expectedRevision: number;
};

export type PlannedReorderUpdate = {
  taskId: string;
  newSortOrder: number;
};

export type PlannedReorderUserTasks = {
  itemKey: string;
  scheduledDate: string;
  baseListVersion: number;
  dependentAddItemKeys: string[];
  expectedTasks: PlannedReorderExpectedTask[];
  updates: PlannedReorderUpdate[];
};

export type PlannedLinkDocument = {
  itemKey: string;
  taskId: string;
  documentId: string;
  projectId: string | null;
  baseExpectedRevision: number;
  dependentItemKey: string | null;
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
  plannedOutcomes: PlannedItemOutcome[];
};

export type DelegatedJobNotification = {
  jobId: string;
  providerId: string;
  conversationId: string;
  appliedItemStatementIndex: number;
};

export type ApplyOrganizationWriteBatch = {
  statements: D1PreparedStatement[];
  delegatedNotifications: DelegatedJobNotification[];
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

function buildDependentAddsGuard(proposalId: string, dependentAddItemKeys: string[]): SqlGuard {
  if (dependentAddItemKeys.length === 0) {
    return { sql: "1 = 1", binds: [] };
  }
  return {
    sql: `(
      SELECT COUNT(*)
      FROM json_each(?) AS dep
      JOIN task_organization_applied_items AS a
        ON a.proposal_message_id = ?
       AND a.item_key = dep.value
    ) = ?`,
    binds: [JSON.stringify(dependentAddItemKeys), proposalId, dependentAddItemKeys.length],
  };
}

function buildLinkExpectedRevisionExpr(params: {
  proposalId: string;
  operationId: string;
  link: PlannedLinkDocument;
  reorderItemKey: string | null;
  reorderRenumbersTask: boolean;
  priorLinkKeys: readonly string[];
}): { sql: string; binds: unknown[] } {
  const parts: string[] = ["?"];
  const binds: unknown[] = [params.link.baseExpectedRevision];

  if (params.reorderItemKey !== null && params.reorderRenumbersTask) {
    parts.push(
      `(CASE WHEN EXISTS (
        SELECT 1 FROM task_organization_applied_items AS r
        WHERE r.proposal_message_id = ?
          AND r.operation_id = ?
          AND r.item_key = ?
          AND EXISTS (
            SELECT 1 FROM json_each(r.result_json, '$.renumbered_task_ids')
            WHERE value = ?
          )
      ) THEN 1 ELSE 0 END)`,
    );
    binds.push(params.proposalId, params.operationId, params.reorderItemKey, params.link.taskId);
  }

  if (params.priorLinkKeys.length > 0) {
    parts.push(
      `(SELECT COUNT(*)
        FROM task_organization_applied_items AS pl
        WHERE pl.proposal_message_id = ?
          AND pl.operation_id = ?
          AND pl.item_key IN (SELECT value FROM json_each(?))
          AND json_extract(pl.result_json, '$.changed') = 1)`,
    );
    binds.push(params.proposalId, params.operationId, JSON.stringify(params.priorLinkKeys));
  }

  return { sql: `(${parts.join(" + ")})`, binds };
}

/**
 * B2 整理案反映（apply-organization）の単一書き込みバッチを構築する。
 * 追加 -> 委任 -> 並び替え -> リンク -> 影響日付別一覧版加算 -> D-5b 監査 -> operations 保存
 * の順で全書き込みを単一 db.batch に収め、一覧版・監査・operations の応答 JSON を
 * バッチ内で確定した task_organization_applied_items から SQL で導出する。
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
    plannedOutcomes,
  } = params;

  const statements: D1PreparedStatement[] = [];
  const delegatedNotifications: DelegatedJobNotification[] = [];
  const candidateAffectedDates = new Set<string>();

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
      affects_date: add.scheduledDate,
      changed: 1,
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
    candidateAffectedDates.add(add.scheduledDate);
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

    // (e) 反映済み記録（AI 担当タスクは本人一覧版に影響しないため affects_date=null, changed=0）
    const appliedResultJson = JSON.stringify({
      task_id: del.taskId,
      job_id: del.jobId,
      affects_date: null,
      changed: 0,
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
      conversationId: del.conversationId,
      appliedItemStatementIndex,
    });
  }

  // 3. reorder_user_tasks（項目全体共通ガードで全件成功または全件停止）
  const reorderRenumberedTaskIdSet = new Set<string>();
  if (reorder !== null) {
    const versionGuard = makeVersionGuard(reorder.scheduledDate, reorder.baseListVersion);
    const notApplied = notYetAppliedGuard(proposalId, reorder.itemKey);
    const depAddsGuard = buildDependentAddsGuard(proposalId, reorder.dependentAddItemKeys);

    const preExpectedJson = JSON.stringify(
      reorder.expectedTasks.map((t) => ({ id: t.taskId, rev: t.expectedRevision })),
    );
    const preTasksGuard: SqlGuard = {
      sql: `(
        SELECT COUNT(*)
        FROM json_each(?) AS exp
        JOIN tasks AS t
          ON t.id = json_extract(exp.value, '$.id')
         AND t.owner_type = 'user'
         AND t.scheduled_date = ?
         AND t.revision = json_extract(exp.value, '$.rev')
      ) = ?
      AND (SELECT COUNT(*) FROM tasks WHERE owner_type = 'user' AND scheduled_date = ?) = ?`,
      binds: [
        preExpectedJson,
        reorder.scheduledDate,
        reorder.expectedTasks.length,
        reorder.scheduledDate,
        reorder.expectedTasks.length,
      ],
    };

    const renumberedTaskIds = reorder.updates.map((u) => u.taskId);
    for (const id of renumberedTaskIds) {
      reorderRenumberedTaskIdSet.add(id);
    }

    if (reorder.updates.length > 0) {
      const updatesJson = JSON.stringify(
        reorder.updates.map((u) => ({ id: u.taskId, sort_order: u.newSortOrder })),
      );
      statements.push(
        db
          .prepare(
            `WITH guard AS MATERIALIZED (
               SELECT 1 AS ok
               WHERE (${versionGuard.sql})
                 AND (${notApplied.sql})
                 AND (${depAddsGuard.sql})
                 AND (${preTasksGuard.sql})
             ),
             updates(id, new_sort_order) AS (
               SELECT json_extract(value, '$.id'), json_extract(value, '$.sort_order')
               FROM json_each(?)
             )
             UPDATE tasks
             SET sort_order = (SELECT u.new_sort_order FROM updates AS u WHERE u.id = tasks.id),
                 revision = revision + 1,
                 updated_at = ?
             WHERE owner_type = 'user'
               AND scheduled_date = ?
               AND id IN (SELECT id FROM updates)
               AND EXISTS (SELECT 1 FROM guard)`,
          )
          .bind(
            ...versionGuard.binds,
            ...notApplied.binds,
            ...depAddsGuard.binds,
            ...preTasksGuard.binds,
            updatesJson,
            nowIso,
            reorder.scheduledDate,
          ),
      );

      const updateMap = new Map(reorder.updates.map((u) => [u.taskId, u]));
      const postExpectedJson = JSON.stringify(
        reorder.expectedTasks.map((t) => {
          const upd = updateMap.get(t.taskId);
          return upd
            ? { id: t.taskId, rev: t.expectedRevision + 1, sort_order: upd.newSortOrder }
            : { id: t.taskId, rev: t.expectedRevision, sort_order: null };
        }),
      );
      const postTasksGuard: SqlGuard = {
        sql: `(
          SELECT COUNT(*)
          FROM json_each(?) AS exp
          JOIN tasks AS t
            ON t.id = json_extract(exp.value, '$.id')
           AND t.owner_type = 'user'
           AND t.scheduled_date = ?
           AND t.revision = json_extract(exp.value, '$.rev')
           AND (
             json_extract(exp.value, '$.sort_order') IS NULL
             OR t.sort_order = json_extract(exp.value, '$.sort_order')
           )
        ) = ?
        AND (SELECT COUNT(*) FROM tasks WHERE owner_type = 'user' AND scheduled_date = ?) = ?`,
        binds: [
          postExpectedJson,
          reorder.scheduledDate,
          reorder.expectedTasks.length,
          reorder.scheduledDate,
          reorder.expectedTasks.length,
        ],
      };

      const appliedResultJson = JSON.stringify({
        affects_date: reorder.scheduledDate,
        changed: 1,
        renumbered_task_ids: renumberedTaskIds,
      });
      // 直前の reorder UPDATE が計画対象件数どおり実更新した場合にのみ反映済み記録を作成する
      statements.push(
        db
          .prepare(
            `INSERT INTO task_organization_applied_items (
               proposal_message_id, item_key, operation_id, result_json, applied_at
             )
             SELECT ?, ?, ?, ?, ?
             WHERE changes() = ?
               AND (${versionGuard.sql})
               AND (${notApplied.sql})
               AND (${depAddsGuard.sql})
               AND (${postTasksGuard.sql})`,
          )
          .bind(
            proposalId,
            reorder.itemKey,
            operationId,
            appliedResultJson,
            nowIso,
            reorder.updates.length,
            ...versionGuard.binds,
            ...notApplied.binds,
            ...depAddsGuard.binds,
            ...postTasksGuard.binds,
          ),
      );
      candidateAffectedDates.add(reorder.scheduledDate);
    } else {
      const appliedResultJson = JSON.stringify({
        affects_date: reorder.scheduledDate,
        changed: 0,
        renumbered_task_ids: [],
      });
      statements.push(
        db
          .prepare(
            `INSERT INTO task_organization_applied_items (
               proposal_message_id, item_key, operation_id, result_json, applied_at
             )
             SELECT ?, ?, ?, ?, ?
             WHERE (${versionGuard.sql})
               AND (${notApplied.sql})
               AND (${depAddsGuard.sql})
               AND (${preTasksGuard.sql})`,
          )
          .bind(
            proposalId,
            reorder.itemKey,
            operationId,
            appliedResultJson,
            nowIso,
            ...versionGuard.binds,
            ...notApplied.binds,
            ...depAddsGuard.binds,
            ...preTasksGuard.binds,
          ),
      );
    }
  }

  // 4. link_documents
  const priorLinkKeysByTask = new Map<string, string[]>();
  for (const link of links) {
    const notApplied = notYetAppliedGuard(proposalId, link.itemKey);
    const depGuard: SqlGuard =
      link.dependentItemKey !== null
        ? {
            sql: `EXISTS (
              SELECT 1 FROM task_organization_applied_items
              WHERE proposal_message_id = ? AND item_key = ?
            )`,
            binds: [proposalId, link.dependentItemKey],
          }
        : { sql: "1 = 1", binds: [] };

    // (a) 既存リンク優先（既にペアが存在する場合は変更なし・changed=0 で成功記録）
    const existingLinkResultJson = JSON.stringify({
      task_id: link.taskId,
      document_id: link.documentId,
      affects_date: null,
      changed: 0,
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
             AND (${depGuard.sql})
             AND (${notApplied.sql})`,
        )
        .bind(
          proposalId,
          link.itemKey,
          operationId,
          existingLinkResultJson,
          nowIso,
          link.taskId,
          link.documentId,
          ...depGuard.binds,
          ...notApplied.binds,
        ),
    );

    if (link.alreadyLinked) {
      continue;
    }

    const priorLinkKeys = priorLinkKeysByTask.get(link.taskId) ?? [];
    const expectedRev = buildLinkExpectedRevisionExpr({
      proposalId,
      operationId,
      link,
      reorderItemKey: reorder?.itemKey ?? null,
      reorderRenumbersTask: reorderRenumberedTaskIdSet.has(link.taskId),
      priorLinkKeys,
    });

    // (b) 新規リンク作成
    statements.push(
      db
        .prepare(
          `INSERT INTO task_document_links (
             task_id, document_id, link_type, created_by_type, created_at
           )
           SELECT ?, ?, 'manual', 'user', ?
           WHERE EXISTS (
             SELECT 1 FROM tasks WHERE id = ? AND revision = ${expectedRev.sql} AND project_id IS ?
           )
             AND EXISTS (
               SELECT 1 FROM documents WHERE id = ? AND doc_status <> 'archived' AND project_id IS ?
             )
             AND NOT EXISTS (
               SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
             )
             AND (${depGuard.sql})
             AND (${notApplied.sql})`,
        )
        .bind(
          link.taskId,
          link.documentId,
          nowIso,
          link.taskId,
          ...expectedRev.binds,
          link.projectId,
          link.documentId,
          link.projectId,
          link.taskId,
          link.documentId,
          ...depGuard.binds,
          ...notApplied.binds,
        ),
    );

    // (c) タスク revision 加算
    statements.push(
      db
        .prepare(
          `UPDATE tasks
           SET revision = revision + 1, updated_at = ?
           WHERE id = ? AND revision = ${expectedRev.sql}
             AND EXISTS (
               SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
             )
             AND (${depGuard.sql})
             AND (${notApplied.sql})`,
        )
        .bind(
          nowIso,
          link.taskId,
          ...expectedRev.binds,
          link.taskId,
          link.documentId,
          ...depGuard.binds,
          ...notApplied.binds,
        ),
    );

    // (d) 新規リンクの反映済み記録（リンク存在＋タスク revision 更新後値と連鎖）
    const createdLinkResultJson = JSON.stringify({
      task_id: link.taskId,
      document_id: link.documentId,
      affects_date: link.affectedUserDate,
      changed: 1,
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
             AND EXISTS (
               SELECT 1 FROM tasks WHERE id = ? AND revision = (${expectedRev.sql}) + 1
             )
             AND (${depGuard.sql})
             AND (${notApplied.sql})`,
        )
        .bind(
          proposalId,
          link.itemKey,
          operationId,
          createdLinkResultJson,
          nowIso,
          link.taskId,
          link.documentId,
          link.taskId,
          ...expectedRev.binds,
          ...depGuard.binds,
          ...notApplied.binds,
        ),
    );

    const existingPrior = priorLinkKeysByTask.get(link.taskId);
    if (existingPrior) {
      existingPrior.push(link.itemKey);
    } else {
      priorLinkKeysByTask.set(link.taskId, [link.itemKey]);
    }

    if (link.affectedUserDate !== null) {
      candidateAffectedDates.add(link.affectedUserDate);
    }
  }

  // 5. 影響日付ごとの一覧版加算（この operation_id で affects_date=date かつ changed=1 の記録がある場合のみ）
  for (const date of candidateAffectedDates) {
    const dateGuard: SqlGuard = {
      sql: `EXISTS (
        SELECT 1 FROM task_organization_applied_items
        WHERE proposal_message_id = ?
          AND operation_id = ?
          AND json_extract(result_json, '$.affects_date') = ?
          AND json_extract(result_json, '$.changed') = 1
      )`,
      binds: [proposalId, operationId, date],
    };
    statements.push(incrementTaskListVersionStatement(db, "user", date, dateGuard));
  }

  const plannedOutcomesJson = JSON.stringify(plannedOutcomes);

  // 6. D-5b 監査記録（applied_item_keys をこの operation_id の反映済み記録から SQL で導出）
  statements.push(
    auditInsertStatementSqlSummary(
      db,
      {
        actorType: "user",
        actorId: appUserId,
        eventType: AUDIT_EVENT_TYPES.taskOrganizationApplied,
        targetType: "message",
        targetId: proposalId,
        traceId: approvalRef,
      },
      {
        sql: `json_object(
          'operation_id', ?,
          'target_date', ?,
          'approval_basis_kind', ?,
          'applied_item_keys', json(COALESCE(
            (
              SELECT json_group_array(item_key)
              FROM (
                SELECT json_extract(p.value, '$.item_key') AS item_key
                FROM json_each(?) AS p
                JOIN task_organization_applied_items AS a
                  ON a.proposal_message_id = ?
                 AND a.operation_id = ?
                 AND a.item_key = json_extract(p.value, '$.item_key')
                ORDER BY CAST(json_extract(p.value, '$.seq') AS INTEGER) ASC
              )
            ),
            '[]'
          )),
          'approved_at', ?
        )`,
        binds: [
          operationId,
          targetDate,
          approvalBasisKind,
          plannedOutcomesJson,
          proposalId,
          operationId,
          nowIso,
        ],
      },
      nowIso,
    ),
  );

  // 7. operations 保存（一意制約付き通常 INSERT。応答 JSON をバッチ内確定事実から SQL で導出）
  statements.push(
    db
      .prepare(
        `INSERT INTO operations (
           app_user_id, operation_id, command_type, request_fingerprint,
           response_json, created_at
         )
         VALUES (
           ?, ?, 'apply_organization', ?,
           json_object(
             'proposal_id', ?,
             'operation_id', ?,
             'target_date', ?,
             'list_version', COALESCE(
               (SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?),
               0
             ),
             'results', json(COALESCE(
               (
                 SELECT json_group_array(json(item_obj))
                 FROM (
                   SELECT json_patch(
                     '{}',
                     json_object(
                       'item_key', json_extract(p.value, '$.item_key'),
                       'status', CASE
                         WHEN a.operation_id = ? THEN 'applied'
                         WHEN a.operation_id IS NOT NULL THEN 'already_applied'
                         WHEN json_extract(p.value, '$.planned_status') = 'applied' THEN 'conflict'
                         ELSE json_extract(p.value, '$.planned_status')
                       END,
                       'task_id', CASE
                         WHEN a.operation_id IS NOT NULL THEN json_extract(a.result_json, '$.task_id')
                         ELSE NULL
                       END,
                       'job_id', CASE
                         WHEN a.operation_id IS NOT NULL THEN json_extract(a.result_json, '$.job_id')
                         ELSE NULL
                       END,
                       'document_id', CASE
                         WHEN a.operation_id = ? THEN json_extract(a.result_json, '$.document_id')
                         WHEN a.operation_id IS NOT NULL THEN COALESCE(
                           json_extract(a.result_json, '$.document_id'),
                           json_extract(p.value, '$.document_id')
                         )
                         ELSE NULL
                       END,
                       'reason', CASE
                         WHEN a.operation_id IS NOT NULL THEN NULL
                         WHEN json_extract(p.value, '$.planned_status') = 'applied' THEN 'write_condition_not_met'
                         ELSE json_extract(p.value, '$.planned_reason')
                       END
                     )
                   ) AS item_obj
                   FROM json_each(?) AS p
                   LEFT JOIN task_organization_applied_items AS a
                     ON a.proposal_message_id = ?
                    AND a.item_key = json_extract(p.value, '$.item_key')
                   ORDER BY CAST(json_extract(p.value, '$.seq') AS INTEGER) ASC
                 )
               ),
               '[]'
             ))
           ),
           ?
         )`,
      )
      .bind(
        appUserId,
        operationId,
        fingerprint,
        proposalId,
        operationId,
        targetDate,
        targetDate,
        operationId,
        operationId,
        plannedOutcomesJson,
        proposalId,
        nowIso,
      ),
  );

  return {
    statements,
    delegatedNotifications,
  };
}
