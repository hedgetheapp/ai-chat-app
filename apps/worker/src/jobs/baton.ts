import {
  calculateJobCompletedExp,
  defaultWebCryptoSha256Hex,
  EXP_REWARDS,
  type JobReportConflictReason,
} from "@ai-chat-app/shared";
import type { Hono } from "hono";
import { notifyConversationTargets } from "../conversations/notify-targets";
import { incrementThreadReplyCountStatement } from "../conversations/reply-count";
import type { AppEnv, WorkerEnv } from "../env";
import { buildExpCreditStatements } from "../exp";
import { AUDIT_EVENT_TYPES, auditInsertStatementGuarded } from "../observability/audit";
import { acceptanceDetail, explanation } from "../observability/diagnostics";
import { notifyJobQueued, notifySeatJobQueued } from "../runner-hub";
import { newId as generateId, invalid, readInput, requiredString } from "../settings/members";
import { notifyConversationChanged } from "../web-sync-notify";
import { acceptanceGuard, checkMemberAcceptance, type RouteOptions } from "./acceptance";
import {
  currentTarget,
  type RevisionTarget,
  requestedTarget,
  revisionExists,
  revisionTarget,
} from "./approval-target";
import { replyMessageCommitted, replyStatements } from "./runner-api";
import {
  actualSecExprSql,
  addTotalActiveSecStatement,
  arrivalRecordStatement,
  classifyReportConflict,
  generationGuardNoCancel,
  getJob,
  type JobRow,
  nextUpdatedAtSql,
} from "./shared";

type Ownership = {
  leaseToken: string;
  generation: number;
};

type SavedOperation = {
  command_type: string;
  request_fingerprint: string;
  response_json: string;
};

export const HANDOFF_CONFIRM_RETRY_DELAY_MS = 300_000;

const runnerJobsPath = "/api/v1/runner/jobs";
const ownedRunning = "id = ? AND status = 'running' AND lease_token = ? AND attempt_generation = ?";

function readOwnership(input: Record<string, unknown>): Ownership {
  const generation = input.attempt_generation;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
    return invalid("attempt_generation", "expected_positive_integer");
  }
  return { leaseToken: requiredString(input, "lease_token"), generation };
}

function ownsRunning(job: JobRow | null, { leaseToken, generation }: Ownership): job is JobRow {
  return (
    job?.status === "running" &&
    job.lease_token === leaseToken &&
    job.attempt_generation === generation
  );
}

function reportConflict(
  job: JobRow | null,
  { generation, leaseToken }: Ownership,
  fallback: JobReportConflictReason = "already_disposed",
): Response {
  const reason = classifyReportConflict(job, generation, leaseToken) ?? fallback;
  return Response.json({ error: "conflict", reason }, { status: 409 });
}

function nonemptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return invalid(field, "expected_nonempty_string");
  }
  return value;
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
  if (operation.request_fingerprint !== fingerprint) {
    return Response.json({ error: "fingerprint_mismatch" }, { status: 409 });
  }
  return new Response(operation.response_json, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// U-28 §2.6: 受入条件による確定拒否は、成功応答と同じ operations の一意性の上に
// 封筒形（rejection）で記録する。成功記録と拒否記録は同一 operation_id で排他。
type DefinitiveRejection = {
  status: number;
  body: Record<string, unknown>;
  error_code: string;
  rejected_at: string;
};

function parseDefinitiveRejection(operation: SavedOperation): DefinitiveRejection | null {
  if (operation.command_type !== "approve_job") return null;
  try {
    const parsed = JSON.parse(operation.response_json) as Record<string, unknown>;
    if (!parsed || Object.keys(parsed).length !== 1) return null;
    const rejection = parsed.rejection as Partial<DefinitiveRejection> | undefined;
    if (
      !rejection ||
      typeof rejection.status !== "number" ||
      typeof rejection.error_code !== "string" ||
      typeof rejection.rejected_at !== "string" ||
      !rejection.body ||
      typeof rejection.body !== "object"
    ) {
      return null;
    }
    return rejection as DefinitiveRejection;
  } catch {
    return null;
  }
}

// approve 専用のリプレイ：確定拒否が記録済みなら記録された 409 を返す（§2.6）。
function replayApproveOperation(operation: SavedOperation, fingerprint: string): Response {
  if (operation.request_fingerprint !== fingerprint) {
    return Response.json({ error: "fingerprint_mismatch" }, { status: 409 });
  }
  const rejection = parseDefinitiveRejection(operation);
  if (rejection) {
    return Response.json(rejection.body, { status: rejection.status });
  }
  return new Response(operation.response_json, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const ACCEPTANCE_REJECTION_CODES = new Set([
  "acceptance_conditions_changed",
  "project_archived",
  "member_not_nominatable",
  "settings_require_adjustment",
]);

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /UNIQUE constraint failed|SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)/i.test(error.message)
  );
}

type HandoffPayload = {
  target_member_id: string;
  successor_prompt: string;
};

function parseHandoffPayload(raw: string | null): HandoffPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.kind === "handoff_request" &&
      typeof parsed.target_member_id === "string" &&
      parsed.target_member_id.trim().length > 0 &&
      typeof parsed.successor_prompt === "string" &&
      parsed.successor_prompt.trim().length > 0
    ) {
      return {
        target_member_id: parsed.target_member_id,
        successor_prompt: parsed.successor_prompt,
      };
    }
  } catch {
    // ignore invalid JSON
  }
  return null;
}

type ConfirmHandoffResult =
  | { kind: "completed"; jobId: string; successorJobId: string; providerId: string; nowIso: string }
  | { kind: "hop_limit_exceeded" }
  | { kind: "invalid_state"; currentStatus: string | null }
  | { kind: "payload_missing" }
  | { kind: "acceptance_failed"; response: Response }
  | { kind: "acceptance_changed" };

export async function confirmHandoffJob(
  env: WorkerEnv,
  db: D1Database,
  job: JobRow,
  timestampMs: number,
  newId: (timestampMs: number) => string = generateId,
): Promise<ConfirmHandoffResult> {
  const id = job.id;
  const nowIso = new Date(timestampMs).toISOString();

  if (job.status !== "handoff") {
    return { kind: "invalid_state", currentStatus: job.status };
  }

  // ホップ上限超過：後継を作らず元ジョブを failed(BATON_HOP_LIMIT) とし、EXP は発行しない。
  if (job.baton_hop_count >= job.baton_max_hops) {
    const guard = {
      sql: "EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND status = 'handoff')",
      binds: [id],
    };
    const results = await db.batch([
      ...arrivalRecordStatement(db, {
        conversationId: job.conversation_id,
        job,
        status: "failed",
        errorCode: "BATON_HOP_LIMIT",
        nowIso,
        newMessageId: newId(timestampMs),
        guard,
      }),
      db
        .prepare(
          `UPDATE ai_jobs
           SET status = 'failed',
               error_code = 'BATON_HOP_LIMIT',
               error_message = 'Baton hop limit exceeded',
               updated_at = ${nextUpdatedAtSql}
           WHERE id = ? AND status = 'handoff'`,
        )
        .bind(nowIso, id),
    ]);
    if (results.at(-1)?.meta.changes === 1) {
      // 到達記録（system 発言）の確定後に、その会話の変更を通知する（親へは通知しない）。
      try {
        await notifyConversationChanged(env, [job.conversation_id]);
      } catch {
        // 通知経路の失敗は確定済みの状態遷移へ波及させない。
      }
      return { kind: "hop_limit_exceeded" };
    }
    const latest = await getJob(db, id);
    return { kind: "invalid_state", currentStatus: latest?.status ?? null };
  }

  if (!job.result_message_id) {
    return { kind: "payload_missing" };
  }
  const resultMsg = await db
    .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
    .bind(job.result_message_id)
    .first<{ structured_actions_json: string | null }>();
  const payload = parseHandoffPayload(resultMsg?.structured_actions_json ?? null);
  if (!payload) {
    return { kind: "payload_missing" };
  }

  const checked = await checkMemberAcceptance(db, job.project_id, payload.target_member_id);
  if (checked instanceof Response) {
    return { kind: "acceptance_failed", response: checked };
  }

  const accGuard = acceptanceGuard(checked);
  const combinedGuard = {
    sql: `EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND status = 'handoff') AND (${accGuard.sql})`,
    binds: [id, ...accGuard.binds],
  };
  const successorJobId = newId(timestampMs);
  const nextHopCount = job.baton_hop_count + 1;

  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO ai_jobs (
           id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
           target_member_id, provider_id, effective_model, effective_effort,
           effective_custom_prompt, effective_config_hash, job_type, status,
           retry_policy, max_attempts, baton_source_type, baton_source_member_id,
           baton_source_job_id, baton_hop_count, baton_max_hops,
           created_at, updated_at
         )
         SELECT ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?, ?, 'queued',
                'at_least_once', 3, 'ai_handoff', ?,
                ?, ?, ?,
                ?, ?
         WHERE ${combinedGuard.sql}`,
      )
      .bind(
        successorJobId,
        job.result_message_id,
        job.project_id,
        job.conversation_id,
        job.turn_group_id,
        job.turn_seq,
        payload.target_member_id,
        checked.member.provider_id,
        checked.effective.model,
        checked.effective.effort,
        checked.effective.custom_prompt,
        checked.effective.config_hash,
        job.job_type,
        job.target_member_id,
        job.id,
        nextHopCount,
        job.baton_max_hops,
        nowIso,
        nowIso,
        ...combinedGuard.binds,
      ),
    ...buildExpCreditStatements(
      db,
      [
        {
          target_type: "ai_member",
          target_id: job.target_member_id,
          event_type: "job_completed",
          exp_delta: calculateJobCompletedExp(job.actual_sec),
          source_ref_type: "ai_job",
          source_ref_id: job.id,
        },
        {
          target_type: "ai_member",
          target_id: job.target_member_id,
          event_type: "handoff",
          exp_delta: EXP_REWARDS.handoff,
          source_ref_type: "ai_job",
          source_ref_id: successorJobId,
        },
      ],
      nowIso,
      combinedGuard,
    ),
    db
      .prepare(
        `UPDATE ai_jobs
         SET status = 'completed',
             error_code = NULL,
             error_message = NULL,
             updated_at = ${nextUpdatedAtSql}
         WHERE id = ? AND status = 'handoff' AND (${accGuard.sql})`,
      )
      .bind(nowIso, id, ...accGuard.binds),
  ]);

  if (results.at(-1)?.meta.changes === 1) {
    return {
      kind: "completed",
      jobId: job.id,
      successorJobId,
      providerId: checked.member.provider_id,
      nowIso,
    };
  }

  const latest = await getJob(db, id);
  if (latest?.status !== "handoff") {
    return { kind: "invalid_state", currentStatus: latest?.status ?? null };
  }
  return { kind: "acceptance_changed" };
}

type HandoffDeferReasonCode =
  | "HANDOFF_PAYLOAD_MISSING"
  | "HANDOFF_ACCEPTANCE_FAILED"
  | "HANDOFF_ACCEPTANCE_CHANGED"
  | "HANDOFF_CONFIRM_ERROR";

// 受理失敗の詳細は発行元（acceptance.ts）の有限なコード集合で検証できた場合だけ保持する。
// 検証できない応答は定型説明に落とし、応答本文の自由文は保存しない。
async function readAcceptanceFailureDetail(response: Response): Promise<string> {
  try {
    const body = (await response.clone().json()) as { error?: unknown; reason?: unknown };
    return acceptanceDetail(body?.error, body?.reason) ?? explanation("HANDOFF_ACCEPTANCE_FAILED");
  } catch {
    return explanation("HANDOFF_ACCEPTANCE_FAILED");
  }
}

async function recordHandoffConfirmDeferred(
  env: AppEnv["Bindings"],
  job: JobRow,
  timestampMs: number,
  reasonCode: HandoffDeferReasonCode,
  reasonDetail: string = explanation(reasonCode),
): Promise<void> {
  const db = env.APP_DB;
  try {
    const nowIso = new Date(timestampMs).toISOString();
    const prevMs = Date.parse(job.updated_at);
    const deferredAtMs = Number.isFinite(prevMs) ? Math.max(timestampMs, prevMs + 1) : timestampMs;
    const deferredAtIso = new Date(deferredAtMs).toISOString();
    const nextRetryAtIso = new Date(deferredAtMs + HANDOFF_CONFIRM_RETRY_DELAY_MS).toISOString();
    const guard = {
      sql: "EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND status = 'handoff')",
      binds: [job.id],
    };
    const results = await db.batch([
      auditInsertStatementGuarded(
        db,
        {
          actorType: "worker",
          actorId: "worker",
          eventType: AUDIT_EVENT_TYPES.handoffConfirmDeferred,
          targetType: "ai_job",
          targetId: job.id,
          summary: {
            reason_code: reasonCode,
            reason_detail: reasonDetail,
            deferred_at: deferredAtIso,
            next_retry_at: nextRetryAtIso,
          },
        },
        nowIso,
        guard,
      ),
      db
        .prepare(
          `UPDATE ai_jobs
           SET error_code = ?,
               error_message = ?,
               updated_at = ${nextUpdatedAtSql}
           WHERE id = ? AND status = 'handoff'`,
        )
        .bind(reasonCode, reasonDetail, nowIso, job.id),
    ]);
    // B8: 保留の記録が実際に適用された（ジョブの更新が1件を変更した）時だけ、その会話を通知する。
    if (results.at(-1)?.meta.changes === 1) {
      await notifyConversationTargets(env, db, [job.conversation_id]);
    }
  } catch {
    // 記録の書き込み自体が失敗しても claim 全体は失敗させない。
  }
}

/**
 * claim ハンドラの先頭から呼び出され、handoff 状態のジョブ（未記録を優先して最大5件）について
 * confirm-handoff と同一の確定処理を試行する。確定不能は理由付きで記録して再試行間隔を空け、
 * 1件の失敗で claim 全体を失敗させない。
 */
export async function processPendingHandoffs(
  env: AppEnv["Bindings"],
  timestampMs: number,
  newId: (timestampMs: number) => string = generateId,
): Promise<void> {
  const db = env.APP_DB;
  const retryCutoffIso = new Date(timestampMs - HANDOFF_CONFIRM_RETRY_DELAY_MS).toISOString();
  const { results: handoffJobs } = await db
    .prepare(
      `SELECT * FROM ai_jobs
       WHERE status = 'handoff'
         AND (error_code IS NULL OR updated_at <= ?)
       ORDER BY CASE WHEN error_code IS NULL THEN 0 ELSE 1 END ASC, created_at ASC, id ASC
       LIMIT 5`,
    )
    .bind(retryCutoffIso)
    .all<JobRow>();

  for (const job of handoffJobs) {
    let outcome: ConfirmHandoffResult;
    try {
      outcome = await confirmHandoffJob(env, db, job, timestampMs, newId);
    } catch {
      await recordHandoffConfirmDeferred(env, job, timestampMs, "HANDOFF_CONFIRM_ERROR");
      continue;
    }

    switch (outcome.kind) {
      case "completed":
        try {
          await notifyJobQueued(env, {
            job_id: outcome.successorJobId,
            provider_id: outcome.providerId,
            queued_at: outcome.nowIso,
          });
          // U1: 席宛て（muse_gadget）の後継ジョブ作成を席へも知らせる。
          await notifySeatJobQueued(env, {
            job_id: outcome.successorJobId,
            provider_id: outcome.providerId,
            queued_at: outcome.nowIso,
          });
        } catch {
          // 通知失敗はジョブ単位で隔離する（後継は確定済み、Runner はポーリング回復で拾う）。
        }
        try {
          await notifyConversationChanged(env, [job.conversation_id]);
        } catch {
          // 通知経路の失敗は確定済みの引き継ぎ処理へ波及させない。
        }
        break;
      case "payload_missing":
        await recordHandoffConfirmDeferred(env, job, timestampMs, "HANDOFF_PAYLOAD_MISSING");
        break;
      case "acceptance_failed": {
        await recordHandoffConfirmDeferred(
          env,
          job,
          timestampMs,
          "HANDOFF_ACCEPTANCE_FAILED",
          await readAcceptanceFailureDetail(outcome.response),
        );
        break;
      }
      case "acceptance_changed":
        await recordHandoffConfirmDeferred(env, job, timestampMs, "HANDOFF_ACCEPTANCE_CHANGED");
        break;
      case "hop_limit_exceeded":
      case "invalid_state":
        break;
    }
  }
}

export function registerBatonRoutes(
  app: Hono<AppEnv>,
  { now = Date.now, newId = generateId }: RouteOptions = {},
): void {
  // 1. Runner handoff 報告（running -> handoff、区間終了＋lease 解放）
  app.post(`${runnerJobsPath}/:id/handoff`, async (c) => {
    const input = await readInput(c.req.raw);
    const ownership = readOwnership(input);
    const targetMemberId = nonemptyString(input.target_member_id, "target_member_id");
    const contentMd = input.content_md;
    if (typeof contentMd !== "string") {
      return invalid("content_md", "expected_string");
    }
    const successorPrompt = nonemptyString(input.successor_prompt, "successor_prompt");

    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const timestampMs = now();
    const nowIso = new Date(timestampMs).toISOString();

    const job = await getJob(db, id);
    if (!ownsRunning(job, ownership) || job.cancel_requested !== 0) {
      return reportConflict(job, ownership);
    }

    const guard = generationGuardNoCancel(id, ownership.leaseToken, ownership.generation);
    const messageId = newId(timestampMs);
    const structuredActionsJson = JSON.stringify({
      kind: "handoff_request",
      target_member_id: targetMemberId,
      successor_prompt: successorPrompt,
    });

    const results = await db.batch<JobRow>([
      ...replyStatements(
        db,
        job,
        messageId,
        contentMd,
        "completed",
        nowIso,
        guard,
        structuredActionsJson,
      ),
      ...arrivalRecordStatement(db, {
        conversationId: job.conversation_id,
        job,
        status: "handoff",
        nowIso,
        newMessageId: newId(timestampMs),
        guard,
        extraActions: { target_member_id: targetMemberId },
      }),
      db
        .prepare(
          `UPDATE ai_execution_sessions
           SET in_flight_job_id = NULL, in_flight_generation = NULL, updated_at = ${nextUpdatedAtSql}
           WHERE in_flight_job_id = ? AND ${guard.sql}`,
        )
        .bind(nowIso, job.id, ...guard.binds),
      addTotalActiveSecStatement(db, job, nowIso, guard),
      db
        .prepare(
          `UPDATE ai_jobs
           SET status = 'handoff',
               result_message_id = ?,
               ended_at = ?,
               actual_sec = ${actualSecExprSql},
               lease_token = NULL,
               lease_expires_at = NULL,
               claimed_by_runner_id = NULL,
               error_code = NULL,
               error_message = NULL,
               updated_at = ${nextUpdatedAtSql}
           WHERE ${ownedRunning} AND cancel_requested = 0
           RETURNING *`,
        )
        .bind(messageId, nowIso, nowIso, nowIso, ...guard.binds),
    ]);

    const updated = results.at(-1)?.results[0];
    if (updated) {
      // A2: 返信文の確定が結果メタで確かめられた時だけ、その会話を通知する。
      if (replyMessageCommitted(results)) {
        try {
          await notifyConversationTargets(c.env, db, [job.conversation_id]);
        } catch {
          // 通知経路の失敗は確定済みの業務応答へ波及させない。
        }
      }
      return c.json({
        status: "handoff",
        result_message_id: messageId,
        ended_at: updated.ended_at,
        actual_sec: updated.actual_sec,
      });
    }

    return reportConflict(await getJob(db, id), ownership);
  });

  // 2. Runner 承認依頼報告（running -> waiting_approval、区間終了＋lease 解放）
  app.post(`${runnerJobsPath}/:id/request-approval`, async (c) => {
    const input = await readInput(c.req.raw);
    const ownership = readOwnership(input);
    const contentMd = input.content_md;
    if (typeof contentMd !== "string") {
      return invalid("content_md", "expected_string");
    }
    const approvalPayload = input.approval_payload;
    if (approvalPayload === undefined) {
      return invalid("approval_payload", "required");
    }

    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const timestampMs = now();
    const nowIso = new Date(timestampMs).toISOString();

    const job = await getJob(db, id);
    if (!ownsRunning(job, ownership) || job.cancel_requested !== 0) {
      return reportConflict(job, ownership);
    }

    const target = requestedTarget(approvalPayload);
    if (target === false || (target && !(await currentTarget(db, target, job.project_id)))) {
      return invalid("approval_target", "invalid_reference");
    }
    const owner = generationGuardNoCancel(id, ownership.leaseToken, ownership.generation);
    const targetBinds =
      target && job.project_id ? [target.document_id, target.revision, job.project_id] : [];
    const guard = target
      ? { sql: `(${owner.sql}) AND ${revisionExists}`, binds: [...owner.binds, ...targetBinds] }
      : owner;
    const messageId = newId(timestampMs);
    const structuredActionsJson = JSON.stringify({
      kind: "approval_request",
      approval_payload: approvalPayload,
      ...(target ? { verified_approval_target_v1: target } : {}),
    });

    const results = await db.batch<JobRow>([
      ...replyStatements(
        db,
        job,
        messageId,
        contentMd,
        "completed",
        nowIso,
        guard,
        structuredActionsJson,
      ),
      ...arrivalRecordStatement(db, {
        conversationId: job.conversation_id,
        job,
        status: "waiting_approval",
        nowIso,
        newMessageId: newId(timestampMs),
        guard,
        extraActions: { approval_payload: approvalPayload },
      }),
      db
        .prepare(
          `UPDATE ai_execution_sessions
           SET in_flight_job_id = NULL, in_flight_generation = NULL, updated_at = ${nextUpdatedAtSql}
           WHERE in_flight_job_id = ? AND ${guard.sql}`,
        )
        .bind(nowIso, job.id, ...guard.binds),
      addTotalActiveSecStatement(db, job, nowIso, guard),
      db
        .prepare(
          `UPDATE ai_jobs
           SET status = 'waiting_approval',
               result_message_id = ?,
               ended_at = ?,
               actual_sec = ${actualSecExprSql},
               lease_token = NULL,
               lease_expires_at = NULL,
               claimed_by_runner_id = NULL,
               error_code = NULL,
               error_message = NULL,
               updated_at = ${nextUpdatedAtSql}
           WHERE ${ownedRunning} AND cancel_requested = 0${target ? ` AND ${revisionExists}` : ""}
           RETURNING *`,
        )
        .bind(messageId, nowIso, nowIso, nowIso, ...guard.binds),
    ]);

    const updated = results.at(-1)?.results[0];
    if (updated) {
      // A2: 返信文の確定が結果メタで確かめられた時だけ、その会話を通知する。
      if (replyMessageCommitted(results)) {
        try {
          await notifyConversationTargets(c.env, db, [job.conversation_id]);
        } catch {
          // 通知経路の失敗は確定済みの業務応答へ波及させない。
        }
      }
      return c.json({
        status: "waiting_approval",
        result_message_id: messageId,
        ended_at: updated.ended_at,
        actual_sec: updated.actual_sec,
      });
    }

    const latest = await getJob(db, id);
    if (target && ownsRunning(latest, ownership) && latest.cancel_requested === 0) {
      return invalid("approval_target", "invalid_reference");
    }
    return reportConflict(latest, ownership);
  });

  // 3. 利用者：引き継ぎ確定（handoff -> completed + 後継 queued、上限超過時は failed(BATON_HOP_LIMIT)）
  app.post("/api/v1/jobs/:id/confirm-handoff", async (c) => {
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const timestampMs = now();

    const job = await getJob(db, id);
    if (!job) return c.json({ error: "not_found" }, 404);

    const outcome = await confirmHandoffJob(c.env, db, job, timestampMs, newId);
    switch (outcome.kind) {
      case "completed":
        await notifyJobQueued(c.env, {
          job_id: outcome.successorJobId,
          provider_id: outcome.providerId,
          queued_at: outcome.nowIso,
        });
        // U1: 席宛て（muse_gadget）の後継ジョブ作成を席へも知らせる。
        await notifySeatJobQueued(c.env, {
          job_id: outcome.successorJobId,
          provider_id: outcome.providerId,
          queued_at: outcome.nowIso,
        });
        try {
          await notifyConversationChanged(c.env, [job.conversation_id]);
        } catch {
          // 通知経路の失敗は確定済みの業務応答へ波及させない。
        }
        return c.json({
          status: "completed",
          job_id: outcome.jobId,
          successor_job_id: outcome.successorJobId,
        });
      case "hop_limit_exceeded":
        return c.json({
          status: "failed",
          error_code: "BATON_HOP_LIMIT",
          successor_job_id: null,
        });
      case "invalid_state":
        return c.json({ error: "invalid_state", current: { status: outcome.currentStatus } }, 409);
      case "payload_missing":
        return c.json({ error: "handoff_payload_missing" }, 409);
      case "acceptance_failed":
        return outcome.response;
      case "acceptance_changed":
        return c.json({ error: "acceptance_conditions_changed" }, 409);
    }
  });

  // 4. 利用者：承認確定（waiting_approval -> completed + 後継 queued + EXP + D-5b 監査 + operations）
  // U-28: approval_source: "job_detail" の場合は承認メッセージをサーバーが同一バッチ内で
  // 生成する（§2.1）。処理順序は §2.3（確定済み結果の確認が先頭）、対象の再検証は
  // §2.2、確定拒否の記録は §2.6、生成メッセージの契約は §2.4 に従う。
  app.post("/api/v1/jobs/:id/approve", async (c) => {
    const input = await readInput(c.req.raw);
    const operationId = nonemptyString(input.operation_id, "operation_id");
    // 入力モードは排他的（§2.1）：approval_message_id の指定と job_detail モードの
    // 同時指定は入力エラー、未知の approval_source も入力エラーとする。
    const approvalSource = input.approval_source;
    if (approvalSource !== undefined && approvalSource !== "job_detail") {
      return invalid("approval_source", "unknown_approval_source");
    }
    const jobDetailMode = approvalSource === "job_detail";
    const hasApprovalMessageId =
      input.approval_message_id !== undefined && input.approval_message_id !== null;
    if (jobDetailMode && hasApprovalMessageId) {
      return invalid("approval_message_id", "conflicts_with_approval_source");
    }
    const givenApprovalMessageId = jobDetailMode
      ? null
      : nonemptyString(input.approval_message_id, "approval_message_id");

    const db = c.env.APP_DB;
    const appUserId = c.get("appUserId");
    const id = c.req.param("id");
    // 省略モードではクライアントがメッセージ ID を知らないため、指紋は
    // { job_id, approval_source } で計算する（§2.1）。既存モードの指紋は不変。
    const fingerprint = await defaultWebCryptoSha256Hex(
      jobDetailMode
        ? JSON.stringify({ job_id: id, approval_source: "job_detail" })
        : JSON.stringify({ job_id: id, approval_message_id: givenApprovalMessageId }),
    );

    // §2.3 手順1：確定済み結果の確認を最初に行う（成功応答・確定拒否とも）。
    const existing = await getOperation(db, appUserId, operationId);
    if (existing) {
      return replayApproveOperation(existing, fingerprint);
    }

    const job = await getJob(db, id);
    if (!job) return c.json({ error: "not_found" }, 404);
    if (job.status !== "waiting_approval") {
      const recheckedOp = await getOperation(db, appUserId, operationId);
      if (recheckedOp) return replayApproveOperation(recheckedOp, fingerprint);
      return c.json({ error: "invalid_state", current: { status: job.status } }, 409);
    }

    // 保存済みの承認対象（§2.2）：承認依頼メッセージの verified_approval_target_v1。
    // 詳細 API（board/job-detail.ts）と同じ読み方で取り出す。
    let savedTarget: RevisionTarget | null = null;
    if (job.result_message_id) {
      const resultMsg = await db
        .prepare(
          "SELECT conversation_id, delivery_status, structured_actions_json FROM messages WHERE id = ?",
        )
        .bind(job.result_message_id)
        .first<{
          conversation_id: string;
          delivery_status: string;
          structured_actions_json: string | null;
        }>();
      if (
        resultMsg &&
        resultMsg.conversation_id === job.conversation_id &&
        resultMsg.delivery_status === "completed"
      ) {
        const actions = parseJsonObject(resultMsg.structured_actions_json);
        if (actions?.kind === "approval_request") {
          savedTarget = revisionTarget(actions.verified_approval_target_v1);
        }
      }
    }

    if (!jobDetailMode) {
      const approvalMsg = await db
        .prepare("SELECT conversation_id, sender_type FROM messages WHERE id = ?")
        .bind(givenApprovalMessageId)
        .first<{ conversation_id: string; sender_type: string }>();
      if (
        !approvalMsg ||
        approvalMsg.conversation_id !== job.conversation_id ||
        approvalMsg.sender_type !== "user"
      ) {
        return invalid("approval_message_id", "invalid_approval_message");
      }
    }

    // §2.2：対象失効時は拒否記録を含め全書き込み0件で approval_target_changed を返す。
    // 対象の再検証は即承認・既存モード共通（§2.2）。返す直前に確定済み結果を
    // 再確認し、競合した同一 ID の成立済み結果を取りこぼさない（§2.3 手順3）。
    if (savedTarget && !(await currentTarget(db, savedTarget, job.project_id))) {
      const recheckedOp = await getOperation(db, appUserId, operationId);
      if (recheckedOp) return replayApproveOperation(recheckedOp, fingerprint);
      return c.json({ error: "approval_target_changed" }, 409);
    }

    // §2.6：確定拒否の記録（事前検証の不成立と、バッチ内での受入条件変化の
    // 両経路で共用する）。記録の前提（承認待ち状態・対象の有効性）はガードで
    // 保証する。記録できたら記録済み 409 を返し、記録できなければ null を返す
    // （呼び出し側が理由を再判定する）。同一 ID の確定結果が競合で先に記録されて
    // いた場合は、その結果のリプレイを返す。
    const tryRecordRejection = async (
      failureBody: Record<string, unknown>,
      failureCode: string,
    ): Promise<Response | null> => {
      const rejectedAt = new Date(now()).toISOString();
      const envelope = JSON.stringify({
        rejection: {
          status: 409,
          body: failureBody,
          error_code: failureCode,
          rejected_at: rejectedAt,
        },
      });
      const rejectionGuard = savedTarget
        ? {
            sql: `EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND status = 'waiting_approval') AND ${revisionExists}`,
            binds: [id, savedTarget.document_id, savedTarget.revision, job.project_id] as unknown[],
          }
        : {
            sql: "EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND status = 'waiting_approval')",
            binds: [id] as unknown[],
          };
      try {
        const recorded = await db
          .prepare(
            `INSERT INTO operations (
               app_user_id, operation_id, command_type, request_fingerprint,
               response_json, created_at
             )
             SELECT ?, ?, 'approve_job', ?, ?, ?
             WHERE ${rejectionGuard.sql}`,
          )
          .bind(appUserId, operationId, fingerprint, envelope, rejectedAt, ...rejectionGuard.binds)
          .run();
        if (recorded.meta.changes === 1) {
          return c.json(failureBody, 409);
        }
        return null;
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          const winner = await getOperation(db, appUserId, operationId);
          if (winner) return replayApproveOperation(winner, fingerprint);
        }
        throw error;
      }
    };

    // 拒否記録が0件だった場合の再判定（§2.3）：確定結果→最新ジョブ状態→対象の
    // 有効性の順に照合し、理由に対応する応答を返す。事前検証の拒否経路と
    // バッチ不成立後の経路で共用する。どれにも当たらなければ null を返す。
    const resolveUnrecordedFailure = async (): Promise<Response | null> => {
      const op = await getOperation(db, appUserId, operationId);
      if (op) return replayApproveOperation(op, fingerprint);
      const latestJob = await getJob(db, id);
      if (latestJob?.status !== "waiting_approval") {
        return c.json(
          { error: "invalid_state", current: { status: latestJob?.status ?? null } },
          409,
        );
      }
      if (savedTarget && !(await currentTarget(db, savedTarget, job.project_id))) {
        const opAfterTarget = await getOperation(db, appUserId, operationId);
        if (opAfterTarget) return replayApproveOperation(opAfterTarget, fingerprint);
        return c.json({ error: "approval_target_changed" }, 409);
      }
      return null;
    };

    const checked = await checkMemberAcceptance(db, job.project_id, job.target_member_id);
    if (checked instanceof Response) {
      // §2.6：受入条件系の不成立は確定拒否として operations へ記録してから返す。
      // 対象失効と同時に起きた場合はガードが成立せず記録されない（対象失効が優先）。
      let failureBody: Record<string, unknown> | null = null;
      try {
        failureBody = (await checked.clone().json()) as Record<string, unknown>;
      } catch {
        failureBody = null;
      }
      const failureCode = typeof failureBody?.error === "string" ? failureBody.error : null;
      if (failureBody && failureCode && ACCEPTANCE_REJECTION_CODES.has(failureCode)) {
        const recordedResponse = await tryRecordRejection(failureBody, failureCode);
        if (recordedResponse) return recordedResponse;
        // 記録できなかった場合は、記録のない受入条件系 409 を確定拒否として返さない。
        const resolved = await resolveUnrecordedFailure();
        if (resolved) return resolved;
      }
      const recheckedOp = await getOperation(db, appUserId, operationId);
      if (recheckedOp) return replayApproveOperation(recheckedOp, fingerprint);
      return checked;
    }

    const timestampMs = now();
    const nowIso = new Date(timestampMs).toISOString();
    const successorJobId = newId(timestampMs);
    // job_detail モードでは承認メッセージを同一バッチ内で生成する（§2.4）。
    // 生成メッセージの ID は trace_id・approval_message_id・保存応答で共通に使う。
    const generatedMessageId = jobDetailMode ? newId(timestampMs) : null;
    const approvalMessageId = jobDetailMode
      ? (generatedMessageId as string)
      : (givenApprovalMessageId as string);
    const accGuard = acceptanceGuard(checked);
    // §2.2：承認対象の有効性を、すべての書き込みに同じ条件として適用する共通ガード。
    // 即承認・既存モード共通で、成功側と拒否記録側の適用条件を一致させる。
    const combinedGuard = savedTarget
      ? {
          sql: `EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND status = 'waiting_approval') AND (${accGuard.sql}) AND ${revisionExists}`,
          binds: [
            id,
            ...accGuard.binds,
            savedTarget.document_id,
            savedTarget.revision,
            job.project_id,
          ],
        }
      : {
          sql: `EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND status = 'waiting_approval') AND (${accGuard.sql})`,
          binds: [id, ...accGuard.binds],
        };

    const responseBody = {
      status: "completed" as const,
      job_id: job.id,
      successor_job_id: successorJobId,
      approval_message_id: approvalMessageId,
      approved_at: nowIso,
    };
    const responseJson = JSON.stringify(responseBody);

    // §2.4：生成メッセージは通常の利用者発言（delivery_status = 'accepted'、
    // project_id・turn_seq は元ジョブの値、固定文＋ approval_grant マーカー）とし、
    // 採番・挿入・返信数加算を承認バッチに含める。後継ジョブの message_id は
    // 従来どおり承認依頼メッセージを指し、生成メッセージへは置き換えない。
    const generatedMessageStatements: D1PreparedStatement[] = jobDetailMode
      ? [
          db
            .prepare(
              `UPDATE conversations
               SET last_server_seq = last_server_seq + 1, updated_at = ${nextUpdatedAtSql}
               WHERE id = ? AND ${combinedGuard.sql}`,
            )
            .bind(nowIso, job.conversation_id, ...combinedGuard.binds),
          db
            .prepare(
              `INSERT INTO messages (
                 id, conversation_id, project_id, server_seq, turn_seq, sender_type, sender_member_id,
                 content_md, delivery_status, job_id, structured_actions_json, created_at, updated_at
               )
               SELECT ?, c.id, ?, c.last_server_seq, ?, 'user', NULL, ?, 'accepted', ?, ?, ?, ?
               FROM conversations c WHERE c.id = ? AND ${combinedGuard.sql}`,
            )
            .bind(
              generatedMessageId,
              job.project_id,
              job.turn_seq,
              "この依頼の後続作業を承認しました",
              job.id,
              JSON.stringify({
                kind: "approval_grant",
                job_id: job.id,
                source: "job_detail",
              }),
              nowIso,
              nowIso,
              job.conversation_id,
              ...combinedGuard.binds,
            ),
          incrementThreadReplyCountStatement(db, {
            conversationId: job.conversation_id,
            messageId: generatedMessageId as string,
            guard: combinedGuard,
          }),
        ]
      : [];

    let committed = false;
    try {
      const results = await db.batch([
        ...generatedMessageStatements,
        db
          .prepare(
            `INSERT INTO ai_jobs (
               id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
               target_member_id, provider_id, effective_model, effective_effort,
               effective_custom_prompt, effective_config_hash, job_type, status,
               retry_policy, max_attempts, baton_source_type, baton_source_member_id,
               baton_source_job_id, baton_hop_count, baton_max_hops,
               created_at, updated_at
             )
             SELECT ?, ?, ?, ?, ?, ?,
                    ?, ?, ?, ?, ?, ?, ?, 'queued',
                    'manual_review_on_unknown', 1, 'user_approval', NULL,
                    ?, ?, ?,
                    ?, ?
             WHERE ${combinedGuard.sql}`,
          )
          .bind(
            successorJobId,
            job.result_message_id ?? job.message_id,
            job.project_id,
            job.conversation_id,
            job.turn_group_id,
            job.turn_seq,
            job.target_member_id,
            checked.member.provider_id,
            checked.effective.model,
            checked.effective.effort,
            checked.effective.custom_prompt,
            checked.effective.config_hash,
            job.job_type,
            job.id,
            job.baton_hop_count,
            job.baton_max_hops,
            nowIso,
            nowIso,
            ...combinedGuard.binds,
          ),
        ...buildExpCreditStatements(
          db,
          [
            {
              target_type: "ai_member",
              target_id: job.target_member_id,
              event_type: "job_completed",
              exp_delta: calculateJobCompletedExp(job.actual_sec),
              source_ref_type: "ai_job",
              source_ref_id: job.id,
            },
            {
              target_type: "ai_member",
              target_id: job.target_member_id,
              event_type: "approval_granted",
              exp_delta: EXP_REWARDS.approvalGrantedAi,
              source_ref_type: "approval",
              source_ref_id: job.id,
            },
            {
              target_type: "user",
              target_id: appUserId,
              event_type: "approval_granted",
              exp_delta: EXP_REWARDS.approvalGrantedUser,
              source_ref_type: "approval",
              source_ref_id: job.id,
            },
          ],
          nowIso,
          combinedGuard,
        ),
        auditInsertStatementGuarded(
          db,
          {
            actorType: "user",
            actorId: appUserId,
            eventType: AUDIT_EVENT_TYPES.approvalGranted,
            targetType: "ai_job",
            targetId: job.id,
            traceId: approvalMessageId,
            summary: {
              job_id: job.id,
              successor_job_id: successorJobId,
              approval_message_id: approvalMessageId,
              approved_at: nowIso,
            },
          },
          nowIso,
          combinedGuard,
        ),
        db
          .prepare(
            `INSERT INTO operations (
               app_user_id, operation_id, command_type, request_fingerprint,
               response_json, created_at
             )
             SELECT ?, ?, 'approve_job', ?, ?, ?
             WHERE ${combinedGuard.sql}`,
          )
          .bind(appUserId, operationId, fingerprint, responseJson, nowIso, ...combinedGuard.binds),
        db
          .prepare(
            `UPDATE ai_jobs
             SET status = 'completed', updated_at = ${nextUpdatedAtSql}
             WHERE id = ? AND (${combinedGuard.sql})`,
          )
          .bind(nowIso, id, ...combinedGuard.binds),
      ]);
      committed = results.at(-1)?.meta.changes === 1;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const winner = await getOperation(db, appUserId, operationId);
        if (winner) return replayApproveOperation(winner, fingerprint);
      }
      throw error;
    }

    if (committed) {
      await notifyJobQueued(c.env, {
        job_id: successorJobId,
        provider_id: checked.member.provider_id,
        queued_at: nowIso,
      });
      // U1: 席宛て（muse_gadget）の後継ジョブ作成を席へも知らせる。
      await notifySeatJobQueued(c.env, {
        job_id: successorJobId,
        provider_id: checked.member.provider_id,
        queued_at: nowIso,
      });
      if (jobDetailMode) {
        // §2.4：確定後に親会話を含む関係先へ更新を通知する。
        // notifyConversationTargets は対象会話自身も含むため、こちらへ一本化する
        // （notifyConversationChanged との併用は同一会話への二重通知になる）。
        try {
          await notifyConversationTargets(c.env, db, [job.conversation_id]);
        } catch {
          // 通知経路の失敗は確定済みの業務応答へ波及させない。
        }
      } else {
        try {
          await notifyConversationChanged(c.env, [job.conversation_id]);
        } catch {
          // 通知経路の失敗は確定済みの業務応答へ波及させない。
        }
      }
      return c.json(responseBody);
    }

    const saved = await getOperation(db, appUserId, operationId);
    if (saved) return replayApproveOperation(saved, fingerprint);

    const latest = await getJob(db, id);
    if (latest?.status !== "waiting_approval") {
      // §2.3 手順3：返す直前に確定済み結果を再確認する。
      const recheckedOp = await getOperation(db, appUserId, operationId);
      if (recheckedOp) return replayApproveOperation(recheckedOp, fingerprint);
      return c.json({ error: "invalid_state", current: { status: latest?.status ?? null } }, 409);
    }
    if (savedTarget && !(await currentTarget(db, savedTarget, job.project_id))) {
      const recheckedOp = await getOperation(db, appUserId, operationId);
      if (recheckedOp) return replayApproveOperation(recheckedOp, fingerprint);
      return c.json({ error: "approval_target_changed" }, 409);
    }
    // バッチ内で受入条件が変化して不成立になった場合も、確定拒否として記録して
    // から返す（§2.6）。ここまでで状態・対象は有効と再確認できているため、
    // バッチ不成立の残る原因は受入条件の変化である。記録しないまま返すと、
    // 同一 ID の遅着分が新しい設定で成立してしまう。
    const recordedResponse = await tryRecordRejection(
      { error: "acceptance_conditions_changed" },
      "acceptance_conditions_changed",
    );
    if (recordedResponse) return recordedResponse;
    // 記録できなかった場合は、事前検証の拒否経路と同じ再判定を行う
    // （確定結果→最新ジョブ状態→対象の有効性）。記録の INSERT が0件になる
    // 条件は「承認待ち状態の不成立」または「保存済み対象の失効」であり、
    // 現行の状態遷移では再判定時にその両方が再び有効へ戻る経路はないため、
    // resolveUnrecordedFailure が null を返すのは状態が読み取りの間に揺れた
    // 場合に限られる。その場合の受け皿として受入条件系 409 を返す。
    const resolved = await resolveUnrecordedFailure();
    if (resolved) return resolved;
    return c.json({ error: "acceptance_conditions_changed" }, 409);
  });

  // 5. 利用者：却下（waiting_approval -> cancelled、後継なし・EXP なし）
  app.post("/api/v1/jobs/:id/reject", async (c) => {
    const input = await readInput(c.req.raw);
    const operationId = nonemptyString(input.operation_id, "operation_id");

    const db = c.env.APP_DB;
    const appUserId = c.get("appUserId");
    const id = c.req.param("id");
    const fingerprint = await defaultWebCryptoSha256Hex(
      JSON.stringify({ job_id: id, action: "reject" }),
    );

    const existing = await getOperation(db, appUserId, operationId);
    if (existing) {
      return replayOperation(existing, fingerprint);
    }

    const job = await getJob(db, id);
    if (!job) return c.json({ error: "not_found" }, 404);
    if (job.status !== "waiting_approval") {
      const recheckedOp = await getOperation(db, appUserId, operationId);
      if (recheckedOp) return replayOperation(recheckedOp, fingerprint);
      return c.json({ error: "invalid_state", current: { status: job.status } }, 409);
    }

    const timestampMs = now();
    const nowIso = new Date(timestampMs).toISOString();
    const guard = {
      sql: "EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND status = 'waiting_approval')",
      binds: [id],
    };
    const responseBody = { status: "cancelled" as const, job_id: job.id };
    const responseJson = JSON.stringify(responseBody);

    let committed = false;
    try {
      const results = await db.batch([
        ...arrivalRecordStatement(db, {
          conversationId: job.conversation_id,
          job,
          status: "cancelled",
          nowIso,
          newMessageId: newId(timestampMs),
          guard,
        }),
        db
          .prepare(
            `INSERT INTO operations (
               app_user_id, operation_id, command_type, request_fingerprint,
               response_json, created_at
             )
             SELECT ?, ?, 'reject_job', ?, ?, ?
             WHERE ${guard.sql}`,
          )
          .bind(appUserId, operationId, fingerprint, responseJson, nowIso, ...guard.binds),
        db
          .prepare(
            `UPDATE ai_jobs
             SET status = 'cancelled', updated_at = ${nextUpdatedAtSql}
             WHERE id = ? AND status = 'waiting_approval'`,
          )
          .bind(nowIso, id),
      ]);
      committed = results.at(-1)?.meta.changes === 1;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const winner = await getOperation(db, appUserId, operationId);
        if (winner) return replayOperation(winner, fingerprint);
      }
      throw error;
    }

    if (committed) {
      // 到達記録（system 発言）の確定後に、その会話の変更を通知する（親へは通知しない）。
      try {
        await notifyConversationChanged(c.env, [job.conversation_id]);
      } catch {
        // 通知経路の失敗は確定済みの業務応答へ波及させない。
      }
      return c.json(responseBody);
    }

    const saved = await getOperation(db, appUserId, operationId);
    if (saved) return replayOperation(saved, fingerprint);

    const latest = await getJob(db, id);
    return c.json({ error: "invalid_state", current: { status: latest?.status ?? null } }, 409);
  });
}
