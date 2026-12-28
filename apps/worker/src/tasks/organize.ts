import { defaultWebCryptoSha256Hex, toUtcIsoString } from "@ai-chat-app/shared";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../env";
import { checkMemberAcceptance } from "../jobs/acceptance";
import { getJobCommitHandler } from "../jobs/registry";
import { resolveNotifyConversationIds } from "../jobs/shared";
import { notifyJobQueued, notifySeatJobQueued } from "../runner-hub";
import { newId } from "../settings/members";
import { notifyConversationChanged } from "../web-sync-notify";
import { selectTaskListVersionStatement, type TaskOwnerType } from "./list-versions";
import {
  isExistingTaskRef,
  isServerGeneratedMessage,
  type NormalizedTaskOrganizeProposal,
  parseNormalizedProposal,
} from "./organize-proposal";
import {
  buildApplyOrganizationWriteBatch,
  type OrganizeItemStatus,
  type PlannedAddUserTask,
  type PlannedDelegateAiTask,
  type PlannedItemOutcome,
  type PlannedLinkDocument,
  type PlannedReorderExpectedTask,
  type PlannedReorderUpdate,
  type PlannedReorderUserTasks,
} from "./organize-write-batch";
import type { TaskRouteOptions } from "./routes";

const MAX_APPLY_ITEMS = 40;
const MAX_BATCH_STATEMENTS = 100;
const COMMAND_TYPE_APPLY_ORGANIZATION = "apply_organization";

type Input = Record<string, unknown>;
type Detail = { field: string; reason: string };

type SavedOperation = {
  command_type: string;
  request_fingerprint: string;
  response_json: string;
};

type ProposalMessageRow = {
  id: string;
  conversation_id: string;
  conversation_project_id: string | null;
  server_seq: number;
  created_at: string;
  structured_actions_json: string | null;
  job_project_id: string | null;
};

type ApprovalMessageRow = {
  id: string;
  conversation_id: string;
  sender_type: string;
  server_seq: number;
  created_at: string;
  structured_actions_json: string | null;
};

type AppliedItemRow = {
  item_key: string;
  operation_id: string;
  result_json: string;
  applied_at: string;
};

type ExistingTaskInfo = {
  id: string;
  owner_type: TaskOwnerType;
  project_id: string | null;
  scheduled_date: string | null;
  sort_order: number;
  revision: number;
};

type ProjectStatusRow = {
  id: string;
  status: string;
};

type DocumentInfoRow = {
  id: string;
  project_id: string | null;
  doc_status: string;
};

type LinkRow = {
  task_id: string;
  document_id: string;
};

type SelectionInput = { mode: "all" } | { mode: "selected"; item_keys: string[] };

type ApprovalBasisInput = { kind: "card" } | { kind: "instruction"; approval_message_id: string };

type ResolvedNewTask = {
  taskId: string;
  isNewThisBatch: boolean;
  projectId: string | null;
  scheduledDate: string | null;
  ownerType: TaskOwnerType;
};

function validationError(details: Detail[]): never {
  throw new HTTPException(400, {
    res: Response.json({ error: "validation_error", details }, { status: 400 }),
  });
}

function invalid(field: string, reason: string): never {
  return validationError([{ field, reason }]);
}

async function readInput(request: Request): Promise<Input> {
  const value: unknown = await request.json().catch(() => null);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid("body", "expected_object");
  }
  return value as Input;
}

function requiredString(input: Input, field: string): string {
  const value = input[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    return invalid(field, "expected_nonempty_string");
  }
  return value.trim();
}

function requiredNonNegativeInt(input: Input, field: string): number {
  const value = input[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return invalid(field, "expected_nonnegative_integer");
  }
  return value;
}

function resolveItemProjectId(
  itemProjectId: string | null | undefined,
  defaultProjectId: string | null,
): string | null {
  return itemProjectId === undefined ? defaultProjectId : itemProjectId;
}

function parseSelection(raw: unknown): SelectionInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return invalid("selection", "expected_object");
  }
  const obj = raw as Input;
  if (obj.mode === "all") {
    return { mode: "all" };
  }
  if (obj.mode === "selected") {
    if (!Array.isArray(obj.item_keys) || obj.item_keys.length === 0) {
      return invalid("selection.item_keys", "expected_nonempty_string_array");
    }
    const keys: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < obj.item_keys.length; i++) {
      const key = obj.item_keys[i];
      if (typeof key !== "string" || key.trim().length === 0) {
        return invalid(`selection.item_keys[${i}]`, "expected_nonempty_string");
      }
      const trimmed = key.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        keys.push(trimmed);
      }
    }
    keys.sort();
    return { mode: "selected", item_keys: keys };
  }
  return invalid("selection.mode", "invalid_selection_mode");
}

function parseApprovalBasis(
  raw: unknown,
): { ok: true; value: ApprovalBasisInput } | { ok: false; status: 400 | 409; error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return invalid("approval_basis", "expected_object");
  }
  const obj = raw as Input;
  if (obj.kind === "card") {
    if (obj.approval_message_id !== undefined && obj.approval_message_id !== null) {
      return { ok: false, status: 409, error: "approval_basis_invalid" };
    }
    return { ok: true, value: { kind: "card" } };
  }
  if (obj.kind === "instruction") {
    const msgId = obj.approval_message_id;
    if (typeof msgId !== "string" || msgId.trim().length === 0) {
      return { ok: false, status: 409, error: "approval_basis_invalid" };
    }
    return {
      ok: true,
      value: { kind: "instruction", approval_message_id: msgId.trim() },
    };
  }
  return invalid("approval_basis.kind", "invalid_approval_basis_kind");
}

function getOperation(
  db: D1Database,
  appUserId: string,
  operationId: string,
): Promise<SavedOperation | null> {
  return db
    .prepare(
      `SELECT command_type, request_fingerprint, response_json FROM operations
       WHERE app_user_id = ? AND operation_id = ?`,
    )
    .bind(appUserId, operationId)
    .first<SavedOperation>();
}

function replayOperation(operation: SavedOperation, fingerprint: string): Response {
  if (
    operation.command_type !== COMMAND_TYPE_APPLY_ORGANIZATION ||
    operation.request_fingerprint !== fingerprint
  ) {
    return Response.json({ error: "fingerprint_mismatch" }, { status: 409 });
  }
  return new Response(operation.response_json, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /UNIQUE constraint failed|SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)/i.test(error.message)
  );
}

function collectAllProposalKeys(proposal: NormalizedTaskOrganizeProposal): Set<string> {
  const keys = new Set<string>();
  for (const item of proposal.add_user_tasks) keys.add(item.item_key);
  for (const item of proposal.delegate_ai_tasks) keys.add(item.item_key);
  for (const item of proposal.reorder_user_tasks) keys.add(item.item_key);
  for (const item of proposal.link_documents) keys.add(item.item_key);
  return keys;
}

function parseAppliedResultJson(raw: string): {
  task_id?: string;
  job_id?: string;
  document_id?: string;
} {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      ...(typeof parsed.task_id === "string" ? { task_id: parsed.task_id } : {}),
      ...(typeof parsed.job_id === "string" ? { job_id: parsed.job_id } : {}),
      ...(typeof parsed.document_id === "string" ? { document_id: parsed.document_id } : {}),
    };
  } catch {
    return {};
  }
}

export function registerTaskOrganizeRoutes(
  app: Hono<AppEnv>,
  { now = Date.now }: TaskRouteOptions = {},
): void {
  app.post("/api/v1/tasks/apply-organization", async (c) => {
    const input = await readInput(c.req.raw);
    const proposalId = requiredString(input, "proposal_id");
    const expectedListVersion = requiredNonNegativeInt(input, "expected_list_version");
    const operationId = requiredString(input, "operation_id");
    const selection = parseSelection(input.selection);
    const parsedApproval = parseApprovalBasis(input.approval_basis);
    if (!parsedApproval.ok) {
      return c.json({ error: parsedApproval.error }, parsedApproval.status);
    }
    const approvalBasis = parsedApproval.value;

    const db = c.env.APP_DB;
    const appUserId = c.get("appUserId");

    // 1. 冪等性チェック（operations）
    const fingerprint = await defaultWebCryptoSha256Hex(
      JSON.stringify({
        proposal_id: proposalId,
        expected_list_version: expectedListVersion,
        selection,
        approval_basis: approvalBasis,
      }),
    );

    const existingOp = await getOperation(db, appUserId, operationId);
    if (existingOp) {
      return replayOperation(existingOp, fingerprint);
    }

    // 2. 提案の特定
    const proposalMsg = await db
      .prepare(
        `SELECT m.id, m.conversation_id, c.project_id AS conversation_project_id,
                m.server_seq, m.created_at, m.structured_actions_json,
                j.project_id AS job_project_id
         FROM messages AS m
         JOIN conversations AS c ON c.id = m.conversation_id
         JOIN ai_jobs AS j ON j.result_message_id = m.id
         WHERE m.id = ? AND j.job_type = 'task_organize' AND j.status = 'completed'`,
      )
      .bind(proposalId)
      .first<ProposalMessageRow>();
    if (!proposalMsg) {
      return c.json({ error: "proposal_not_found" }, 404);
    }
    const proposal = parseNormalizedProposal(proposalMsg.structured_actions_json);
    if (!proposal) {
      return c.json({ error: "proposal_not_found" }, 404);
    }

    // 3. 基準版照合
    if (expectedListVersion !== proposal.base_list_version) {
      return c.json(
        {
          error: "base_version_mismatch",
          expected_list_version: expectedListVersion,
          base_list_version: proposal.base_list_version,
        },
        409,
      );
    }

    // 4. 選択の検証
    const allProposalKeys = collectAllProposalKeys(proposal);
    let selectedKeys: Set<string>;
    if (selection.mode === "all") {
      selectedKeys = allProposalKeys;
    } else {
      for (const key of selection.item_keys) {
        if (!allProposalKeys.has(key)) {
          return invalid("selection.item_keys", "unknown_item_key");
        }
      }
      selectedKeys = new Set(selection.item_keys);
    }

    // 5. 承認の根拠検証（サーバー生成メッセージは除外）
    let approvalRef: string;
    if (approvalBasis.kind === "card") {
      approvalRef = proposalId;
    } else {
      const approvalMsg = await db
        .prepare(
          `SELECT id, conversation_id, sender_type, server_seq, created_at,
                  structured_actions_json
           FROM messages WHERE id = ?`,
        )
        .bind(approvalBasis.approval_message_id)
        .first<ApprovalMessageRow>();
      if (
        !approvalMsg ||
        approvalMsg.sender_type !== "user" ||
        approvalMsg.conversation_id !== proposalMsg.conversation_id ||
        approvalMsg.server_seq <= proposalMsg.server_seq ||
        approvalMsg.created_at < proposalMsg.created_at ||
        isServerGeneratedMessage(approvalMsg.structured_actions_json)
      ) {
        return c.json({ error: "approval_basis_invalid" }, 409);
      }
      approvalRef = approvalBasis.approval_message_id;
    }

    // 6. 上限チェック（項目数）
    if (selectedKeys.size > MAX_APPLY_ITEMS) {
      return c.json(
        { error: "apply_limit_exceeded", reason: "item_count_exceeded", limit: MAX_APPLY_ITEMS },
        400,
      );
    }

    // 7. 事前読み取り（同一スナップショットで一覧版・対象日タスク・反映済み記録を読む）
    const selectedAdds = proposal.add_user_tasks.filter((item) => selectedKeys.has(item.item_key));
    const selectedDelegations = proposal.delegate_ai_tasks.filter((item) =>
      selectedKeys.has(item.item_key),
    );
    const selectedReorders = proposal.reorder_user_tasks.filter((item) =>
      selectedKeys.has(item.item_key),
    );
    const selectedLinks = proposal.link_documents.filter((item) => selectedKeys.has(item.item_key));

    const [appliedRes, versionRes, targetDateTasksRes] = await db.batch([
      db
        .prepare(
          `SELECT item_key, operation_id, result_json, applied_at
           FROM task_organization_applied_items
           WHERE proposal_message_id = ?`,
        )
        .bind(proposalId),
      selectTaskListVersionStatement(db, "user", proposal.target_date),
      db
        .prepare(
          `SELECT id, owner_type, project_id, scheduled_date, sort_order, revision
           FROM tasks
           WHERE owner_type = 'user' AND scheduled_date = ?
           ORDER BY sort_order ASC, id ASC`,
        )
        .bind(proposal.target_date),
    ]);

    const appliedItemsMap = new Map<string, AppliedItemRow>();
    for (const row of (appliedRes?.results ?? []) as AppliedItemRow[]) {
      appliedItemsMap.set(row.item_key, row);
    }
    const currentListVersion =
      (versionRes?.results[0] as { version: number } | undefined)?.version ?? 0;
    const currentTargetDateTasks = (targetDateTasksRes?.results ?? []) as ExistingTaskInfo[];

    // 参照されるプロジェクト・タスク・文書・既存リンクを一括読み取り
    const referencedProjectIds = new Set<string>();
    const referencedTaskIds = new Set<string>();
    const referencedDocIds = new Set<string>();

    for (const add of selectedAdds) {
      const pid = resolveItemProjectId(add.project_id, proposalMsg.job_project_id);
      if (pid !== null) referencedProjectIds.add(pid);
    }
    for (const row of appliedItemsMap.values()) {
      const parsed = parseAppliedResultJson(row.result_json);
      if (parsed.task_id) referencedTaskIds.add(parsed.task_id);
    }
    for (const link of selectedLinks) {
      if (isExistingTaskRef(link.task)) {
        referencedTaskIds.add(link.task.task_id);
      }
      referencedDocIds.add(link.document_id);
    }
    for (const reorder of selectedReorders) {
      for (const ref of reorder.ordered_tasks) {
        if (isExistingTaskRef(ref)) {
          referencedTaskIds.add(ref.task_id);
        }
      }
    }

    const extraReadStmts: D1PreparedStatement[] = [];
    const projReadIdx = referencedProjectIds.size > 0 ? extraReadStmts.length : -1;
    if (referencedProjectIds.size > 0) {
      extraReadStmts.push(
        db
          .prepare("SELECT id, status FROM projects WHERE id IN (SELECT value FROM json_each(?))")
          .bind(JSON.stringify([...referencedProjectIds])),
      );
    }
    const taskReadIdx = referencedTaskIds.size > 0 ? extraReadStmts.length : -1;
    if (referencedTaskIds.size > 0) {
      extraReadStmts.push(
        db
          .prepare(
            `SELECT id, owner_type, project_id, scheduled_date, sort_order, revision
             FROM tasks WHERE id IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify([...referencedTaskIds])),
      );
    }
    const docReadIdx = referencedDocIds.size > 0 ? extraReadStmts.length : -1;
    if (referencedDocIds.size > 0) {
      extraReadStmts.push(
        db
          .prepare(
            `SELECT id, project_id, doc_status
             FROM documents WHERE id IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify([...referencedDocIds])),
      );
    }
    const linkReadIdx =
      referencedTaskIds.size > 0 && referencedDocIds.size > 0 ? extraReadStmts.length : -1;
    if (linkReadIdx >= 0) {
      extraReadStmts.push(
        db
          .prepare(
            `SELECT task_id, document_id FROM task_document_links
             WHERE task_id IN (SELECT value FROM json_each(?))
               AND document_id IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify([...referencedTaskIds]), JSON.stringify([...referencedDocIds])),
      );
    }

    const extraResults = extraReadStmts.length > 0 ? await db.batch(extraReadStmts) : [];
    const projectsMap = new Map<string, ProjectStatusRow>();
    if (projReadIdx >= 0) {
      for (const row of (extraResults[projReadIdx]?.results ?? []) as ProjectStatusRow[]) {
        projectsMap.set(row.id, row);
      }
    }
    const tasksMap = new Map<string, ExistingTaskInfo>();
    for (const row of currentTargetDateTasks) {
      tasksMap.set(row.id, row);
    }
    if (taskReadIdx >= 0) {
      for (const row of (extraResults[taskReadIdx]?.results ?? []) as ExistingTaskInfo[]) {
        tasksMap.set(row.id, row);
      }
    }
    const docsMap = new Map<string, DocumentInfoRow>();
    if (docReadIdx >= 0) {
      for (const row of (extraResults[docReadIdx]?.results ?? []) as DocumentInfoRow[]) {
        docsMap.set(row.id, row);
      }
    }
    const existingLinkSet = new Set<string>();
    if (linkReadIdx >= 0) {
      for (const row of (extraResults[linkReadIdx]?.results ?? []) as LinkRow[]) {
        existingLinkSet.add(`${row.task_id}:${row.document_id}`);
      }
    }

    // 計画構築
    const timestampMs = now();
    const nowIso = toUtcIsoString(timestampMs);

    const plannedOutcomes: PlannedItemOutcome[] = [];
    const pushOutcome = (
      itemKey: string,
      status: OrganizeItemStatus,
      options?: { reason?: string; documentId?: string },
    ) => {
      plannedOutcomes.push({
        seq: plannedOutcomes.length,
        item_key: itemKey,
        planned_status: status,
        ...(options?.reason !== undefined ? { planned_reason: options.reason } : {}),
        ...(options?.documentId !== undefined ? { document_id: options.documentId } : {}),
      });
    };

    const plannedAdds: PlannedAddUserTask[] = [];
    const plannedDelegations: PlannedDelegateAiTask[] = [];
    let plannedReorder: PlannedReorderUserTasks | null = null;
    const plannedLinks: PlannedLinkDocument[] = [];

    // 仮キー解決マップ（今回追加・委任したタスク、または既に反映済みのタスク）
    const resolvedNewTasks = new Map<string, ResolvedNewTask>();
    for (const addItem of proposal.add_user_tasks) {
      const applied = appliedItemsMap.get(addItem.item_key);
      if (applied) {
        const parsed = parseAppliedResultJson(applied.result_json);
        if (parsed.task_id) {
          const existing = tasksMap.get(parsed.task_id);
          resolvedNewTasks.set(addItem.item_key, {
            taskId: parsed.task_id,
            isNewThisBatch: false,
            projectId: existing?.project_id ?? null,
            scheduledDate: existing?.scheduled_date ?? null,
            ownerType: existing?.owner_type ?? "user",
          });
        }
      }
    }
    for (const delItem of proposal.delegate_ai_tasks) {
      const applied = appliedItemsMap.get(delItem.item_key);
      if (applied) {
        const parsed = parseAppliedResultJson(applied.result_json);
        if (parsed.task_id) {
          const existing = tasksMap.get(parsed.task_id);
          resolvedNewTasks.set(delItem.item_key, {
            taskId: parsed.task_id,
            isNewThisBatch: false,
            projectId: existing?.project_id ?? null,
            scheduledDate: existing?.scheduled_date ?? null,
            ownerType: existing?.owner_type ?? "ai_member",
          });
        }
      }
    }

    let currentMaxSortOrder = 0;
    for (const task of currentTargetDateTasks) {
      if (task.sort_order > currentMaxSortOrder) {
        currentMaxSortOrder = task.sort_order;
      }
    }
    const addedUserTasksInBatch = new Map<string, { taskId: string; insertedSortOrder: number }>();

    // (1) add_user_tasks
    for (const item of selectedAdds) {
      if (appliedItemsMap.has(item.item_key)) {
        pushOutcome(item.item_key, "already_applied");
        continue;
      }

      const projectId = resolveItemProjectId(item.project_id, proposalMsg.job_project_id);
      if (projectId !== null) {
        const proj = projectsMap.get(projectId);
        if (!proj) {
          pushOutcome(item.item_key, "invalid_item", { reason: "project_not_found" });
          continue;
        }
        if (proj.status === "archived") {
          pushOutcome(item.item_key, "invalid_item", { reason: "project_archived" });
          continue;
        }
      }

      const taskId = newId(timestampMs);
      currentMaxSortOrder += 1;
      plannedAdds.push({
        itemKey: item.item_key,
        taskId,
        title: item.title,
        descriptionMd: item.description_md ?? "",
        projectId,
        estimatedSec: item.estimated_sec ?? null,
        scheduledDate: proposal.target_date,
        linkedConversationId: proposalMsg.conversation_id,
      });
      addedUserTasksInBatch.set(item.item_key, { taskId, insertedSortOrder: currentMaxSortOrder });
      resolvedNewTasks.set(item.item_key, {
        taskId,
        isNewThisBatch: true,
        projectId,
        scheduledDate: proposal.target_date,
        ownerType: "user",
      });
      pushOutcome(item.item_key, "applied");
    }

    // (2) delegate_ai_tasks（実行所属は会話の project_id に統一。不一致は project_mismatch で未反映）
    const chatReplyHandler = getJobCommitHandler("chat_reply");
    if (!chatReplyHandler) {
      throw new Error("chat_reply commit handler is missing");
    }

    for (const item of selectedDelegations) {
      if (appliedItemsMap.has(item.item_key)) {
        pushOutcome(item.item_key, "already_applied");
        continue;
      }

      const projectId = resolveItemProjectId(item.project_id, proposalMsg.conversation_project_id);
      if (projectId !== proposalMsg.conversation_project_id) {
        pushOutcome(item.item_key, "invalid_item", { reason: "project_mismatch" });
        continue;
      }

      const checked = await checkMemberAcceptance(db, projectId, item.owner_member_id);
      if (checked instanceof Response) {
        pushOutcome(item.item_key, "conflict", { reason: "member_not_available" });
        continue;
      }

      const taskId = newId(timestampMs);
      const instructionMessageId = newId(timestampMs);
      const jobId = newId(timestampMs);
      plannedDelegations.push({
        itemKey: item.item_key,
        taskId,
        instructionMessageId,
        jobId,
        title: item.title,
        descriptionMd: item.description_md ?? "",
        ownerMemberId: item.owner_member_id,
        projectId,
        estimatedSec: item.estimated_sec ?? null,
        scheduledDate: proposal.target_date,
        conversationId: proposalMsg.conversation_id,
        conversationProjectId: proposalMsg.conversation_project_id,
        acceptance: checked,
        retryPolicy: chatReplyHandler.defaults.retry_policy,
        maxAttempts: chatReplyHandler.defaults.max_attempts,
      });
      resolvedNewTasks.set(item.item_key, {
        taskId,
        isNewThisBatch: true,
        projectId,
        scheduledDate: proposal.target_date,
        ownerType: "ai_member",
      });
      pushOutcome(item.item_key, "applied");
    }

    // (3) reorder_user_tasks
    for (const item of selectedReorders) {
      if (appliedItemsMap.has(item.item_key)) {
        pushOutcome(item.item_key, "already_applied");
        continue;
      }

      // 依存チェック（ordered_tasks 内の追加項目仮キーがすべて解決済みであること）
      let unmetDependency = false;
      const dependentAddItemKeys: string[] = [];
      for (const ref of item.ordered_tasks) {
        if (!isExistingTaskRef(ref)) {
          if (!resolvedNewTasks.has(ref.item_key)) {
            unmetDependency = true;
            break;
          }
          dependentAddItemKeys.push(ref.item_key);
        }
      }
      if (unmetDependency) {
        pushOutcome(item.item_key, "dependency_unmet", { reason: "dependency_not_applied" });
        continue;
      }

      // 一覧版照合
      if (currentListVersion !== proposal.base_list_version) {
        pushOutcome(item.item_key, "conflict", { reason: "list_version_changed" });
        continue;
      }

      // 全件カバー・既存行 revision 照合
      const currentTargetDateMap = new Map<string, ExistingTaskInfo>();
      for (const t of currentTargetDateTasks) {
        currentTargetDateMap.set(t.id, t);
      }
      const expectedIds = new Set<string>(currentTargetDateMap.keys());
      for (const added of addedUserTasksInBatch.values()) {
        expectedIds.add(added.taskId);
      }

      const resolvedOrder: Array<{
        taskId: string;
        currentSortOrder: number;
        currentRevision: number;
      }> = [];
      let conflictReason: string | null = null;
      const seenIds = new Set<string>();

      for (const ref of item.ordered_tasks) {
        if (isExistingTaskRef(ref)) {
          const existing = currentTargetDateMap.get(ref.task_id);
          if (!existing) {
            conflictReason = "task_missing_or_moved";
            break;
          }
          if (existing.revision !== ref.expected_revision) {
            conflictReason = "task_revision_mismatch";
            break;
          }
          if (seenIds.has(existing.id)) {
            conflictReason = "duplicate_task_in_order";
            break;
          }
          seenIds.add(existing.id);
          resolvedOrder.push({
            taskId: existing.id,
            currentSortOrder: existing.sort_order,
            currentRevision: ref.expected_revision,
          });
        } else {
          const addedInBatch = addedUserTasksInBatch.get(ref.item_key);
          if (addedInBatch) {
            if (seenIds.has(addedInBatch.taskId)) {
              conflictReason = "duplicate_task_in_order";
              break;
            }
            seenIds.add(addedInBatch.taskId);
            resolvedOrder.push({
              taskId: addedInBatch.taskId,
              currentSortOrder: addedInBatch.insertedSortOrder,
              currentRevision: 1,
            });
          } else {
            const resolved = resolvedNewTasks.get(ref.item_key);
            const existing = resolved ? currentTargetDateMap.get(resolved.taskId) : undefined;
            if (!existing) {
              conflictReason = "task_missing_or_moved";
              break;
            }
            if (seenIds.has(existing.id)) {
              conflictReason = "duplicate_task_in_order";
              break;
            }
            seenIds.add(existing.id);
            resolvedOrder.push({
              taskId: existing.id,
              currentSortOrder: existing.sort_order,
              currentRevision: existing.revision,
            });
          }
        }
      }

      if (conflictReason === null && seenIds.size !== expectedIds.size) {
        conflictReason = "task_set_mismatch";
      }

      if (conflictReason !== null) {
        pushOutcome(item.item_key, "conflict", { reason: conflictReason });
        continue;
      }

      const expectedTasks: PlannedReorderExpectedTask[] = [];
      const updates: PlannedReorderUpdate[] = [];
      for (let i = 0; i < resolvedOrder.length; i++) {
        const entry = resolvedOrder[i];
        if (!entry) continue;
        expectedTasks.push({
          taskId: entry.taskId,
          expectedRevision: entry.currentRevision,
        });
        const newSortOrder = i + 1;
        if (entry.currentSortOrder !== newSortOrder) {
          updates.push({
            taskId: entry.taskId,
            newSortOrder,
          });
        }
      }

      plannedReorder = {
        itemKey: item.item_key,
        scheduledDate: proposal.target_date,
        baseListVersion: proposal.base_list_version,
        dependentAddItemKeys,
        expectedTasks,
        updates,
      };
      pushOutcome(item.item_key, "applied");
    }

    // (4) link_documents
    const plannedLinkKeys = new Set<string>(existingLinkSet);
    for (const item of selectedLinks) {
      if (appliedItemsMap.has(item.item_key)) {
        pushOutcome(item.item_key, "already_applied", { documentId: item.document_id });
        continue;
      }

      // タスク参照の解決
      let taskId: string;
      let taskProjectId: string | null;
      let taskOwnerType: TaskOwnerType;
      let taskScheduledDate: string | null;
      let isExistingRef = false;
      let readTimeRevision: number;
      let baseExpectedRevision: number;
      let dependentItemKey: string | null = null;

      if (isExistingTaskRef(item.task)) {
        isExistingRef = true;
        const existing = tasksMap.get(item.task.task_id);
        if (!existing) {
          pushOutcome(item.item_key, "conflict", { reason: "task_not_found" });
          continue;
        }
        taskId = existing.id;
        taskProjectId = existing.project_id;
        taskOwnerType = existing.owner_type;
        taskScheduledDate = existing.scheduled_date;
        readTimeRevision = existing.revision;
        baseExpectedRevision = item.task.expected_revision;
      } else {
        const resolved = resolvedNewTasks.get(item.task.item_key);
        if (!resolved) {
          pushOutcome(item.item_key, "dependency_unmet", { reason: "dependency_not_applied" });
          continue;
        }
        dependentItemKey = item.task.item_key;
        if (resolved.isNewThisBatch) {
          taskId = resolved.taskId;
          taskProjectId = resolved.projectId;
          taskOwnerType = resolved.ownerType;
          taskScheduledDate = resolved.scheduledDate;
          readTimeRevision = 1;
          baseExpectedRevision = 1;
        } else {
          const existing = tasksMap.get(resolved.taskId);
          if (!existing) {
            pushOutcome(item.item_key, "invalid_item", { reason: "task_not_found" });
            continue;
          }
          taskId = existing.id;
          taskProjectId = existing.project_id;
          taskOwnerType = existing.owner_type;
          taskScheduledDate = existing.scheduled_date;
          readTimeRevision = existing.revision;
          baseExpectedRevision = existing.revision;
        }
      }

      // Q-02: 既存リンクの優先は最優先（アーカイブ・所属・revision 判定より先に成功として記録）
      const linkPairKey = `${taskId}:${item.document_id}`;
      if (plannedLinkKeys.has(linkPairKey)) {
        plannedLinks.push({
          itemKey: item.item_key,
          taskId,
          documentId: item.document_id,
          projectId: taskProjectId,
          baseExpectedRevision,
          dependentItemKey,
          alreadyLinked: true,
          affectedUserDate: null,
        });
        pushOutcome(item.item_key, "applied", { documentId: item.document_id });
        continue;
      }

      // 新規リンクの場合のみ、文書の実在・アーカイブ・同一所属・revision を検証する
      const doc = docsMap.get(item.document_id);
      if (!doc) {
        pushOutcome(item.item_key, "invalid_item", { reason: "document_not_found" });
        continue;
      }
      if (doc.doc_status === "archived") {
        pushOutcome(item.item_key, "invalid_item", { reason: "document_archived" });
        continue;
      }
      if (doc.project_id !== taskProjectId) {
        pushOutcome(item.item_key, "invalid_item", { reason: "project_mismatch" });
        continue;
      }

      // 既存タスク参照の revision 照合
      if (isExistingRef && isExistingTaskRef(item.task)) {
        if (readTimeRevision !== item.task.expected_revision) {
          pushOutcome(item.item_key, "requires_reconfirmation", {
            reason: "task_revision_mismatch",
          });
          continue;
        }
      }

      const affectedUserDate =
        taskOwnerType === "user" && taskScheduledDate !== null ? taskScheduledDate : null;

      plannedLinks.push({
        itemKey: item.item_key,
        taskId,
        documentId: item.document_id,
        projectId: taskProjectId,
        baseExpectedRevision,
        dependentItemKey,
        alreadyLinked: false,
        affectedUserDate,
      });
      plannedLinkKeys.add(linkPairKey);
      pushOutcome(item.item_key, "applied", { documentId: item.document_id });
    }

    // バッチ構築と文数上限チェック（100文超は書き込み前に 400 で拒否）
    const batch = buildApplyOrganizationWriteBatch(db, {
      appUserId,
      operationId,
      fingerprint,
      proposalId,
      targetDate: proposal.target_date,
      approvalBasisKind: approvalBasis.kind,
      approvalRef,
      nowIso,
      adds: plannedAdds,
      delegations: plannedDelegations,
      reorder: plannedReorder,
      links: plannedLinks,
      plannedOutcomes,
    });

    if (batch.statements.length > MAX_BATCH_STATEMENTS) {
      return c.json(
        {
          error: "apply_limit_exceeded",
          reason: "batch_statement_limit_exceeded",
          limit: MAX_BATCH_STATEMENTS,
        },
        400,
      );
    }

    let batchResults: D1Result[];
    try {
      batchResults = await db.batch(batch.statements);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const winner = await getOperation(db, appUserId, operationId);
        if (winner) {
          return replayOperation(winner, fingerprint);
        }
      }
      throw error;
    }

    // 委任ジョブの通知（このバッチで反映済み記録が作られたもののみ）
    const notifyConversationIds: string[] = [];
    for (const notif of batch.delegatedNotifications) {
      if (batchResults[notif.appliedItemStatementIndex]?.meta.changes === 1) {
        await notifyJobQueued(c.env, {
          job_id: notif.jobId,
          provider_id: notif.providerId,
          queued_at: nowIso,
        });
        // U1: 席宛て（muse_gadget）の委任ジョブ作成を席へも知らせる。
        await notifySeatJobQueued(c.env, {
          job_id: notif.jobId,
          provider_id: notif.providerId,
          queued_at: nowIso,
        });
        // 指示メッセージ＋ジョブの確定を証拠（反映済み記録の新規挿入）で確かめた会話を集める。
        // 委任の対象会話はスレッド子会話にもなり得るため、親会話も含めて解決する。
        try {
          notifyConversationIds.push(
            ...(await resolveNotifyConversationIds(db, notif.conversationId)),
          );
        } catch {
          // 通知対象の解決失敗は確定済みの業務応答へ波及させない。
        }
      }
    }
    // 1 バッチの確定後にまとめて 1 回だけ通知する。
    try {
      await notifyConversationChanged(c.env, notifyConversationIds);
    } catch {
      // 通知経路の失敗は確定済みの業務応答へ波及させない。
    }

    const saved = await getOperation(db, appUserId, operationId);
    if (!saved) {
      throw new Error("Applied organization operation is missing after commit");
    }
    return replayOperation(saved, fingerprint);
  });
}
