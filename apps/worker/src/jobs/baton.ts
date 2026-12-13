import {
  calculateJobCompletedExp,
  defaultWebCryptoSha256Hex,
  EXP_REWARDS,
  type JobReportConflictReason,
} from "@ai-chat-app/shared";
import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { buildExpCreditStatements } from "../exp";
import { AUDIT_EVENT_TYPES, auditInsertStatementGuarded } from "../observability/audit";
import { notifyJobQueued } from "../runner-hub";
import { newId as generateId, invalid, readInput, requiredString } from "../settings/members";
import { acceptanceGuard, checkMemberAcceptance, type RouteOptions } from "./acceptance";
import { replyStatements } from "./runner-api";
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
  request_fingerprint: string;
  response_json: string;
};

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
      `SELECT request_fingerprint, response_json FROM operations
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

    const guard = generationGuardNoCancel(id, ownership.leaseToken, ownership.generation);
    const messageId = newId(timestampMs);
    const structuredActionsJson = JSON.stringify({
      kind: "approval_request",
      approval_payload: approvalPayload,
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
           WHERE ${ownedRunning} AND cancel_requested = 0
           RETURNING *`,
        )
        .bind(messageId, nowIso, nowIso, nowIso, ...guard.binds),
    ]);

    const updated = results.at(-1)?.results[0];
    if (updated) {
      return c.json({
        status: "waiting_approval",
        result_message_id: messageId,
        ended_at: updated.ended_at,
        actual_sec: updated.actual_sec,
      });
    }

    return reportConflict(await getJob(db, id), ownership);
  });

  // 3. 利用者：引き継ぎ確定（handoff -> completed + 後継 queued、上限超過時は failed(BATON_HOP_LIMIT)）
  app.post("/api/v1/jobs/:id/confirm-handoff", async (c) => {
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const timestampMs = now();
    const nowIso = new Date(timestampMs).toISOString();

    const job = await getJob(db, id);
    if (!job) return c.json({ error: "not_found" }, 404);
    if (job.status !== "handoff") {
      return c.json({ error: "invalid_state", current: { status: job.status } }, 409);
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
        return c.json({
          status: "failed",
          error_code: "BATON_HOP_LIMIT",
          successor_job_id: null,
        });
      }
      const latest = await getJob(db, id);
      return c.json({ error: "invalid_state", current: { status: latest?.status ?? null } }, 409);
    }

    if (!job.result_message_id) {
      return c.json({ error: "handoff_payload_missing" }, 409);
    }
    const resultMsg = await db
      .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
      .bind(job.result_message_id)
      .first<{ structured_actions_json: string | null }>();
    const payload = parseHandoffPayload(resultMsg?.structured_actions_json ?? null);
    if (!payload) {
      return c.json({ error: "handoff_payload_missing" }, 409);
    }

    const checked = await checkMemberAcceptance(db, job.project_id, payload.target_member_id);
    if (checked instanceof Response) {
      return checked;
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
           SET status = 'completed', updated_at = ${nextUpdatedAtSql}
           WHERE id = ? AND status = 'handoff' AND (${accGuard.sql})`,
        )
        .bind(nowIso, id, ...accGuard.binds),
    ]);

    if (results.at(-1)?.meta.changes === 1) {
      await notifyJobQueued(c.env, {
        job_id: successorJobId,
        provider_id: checked.member.provider_id,
        queued_at: nowIso,
      });
      return c.json({
        status: "completed",
        job_id: job.id,
        successor_job_id: successorJobId,
      });
    }

    const latest = await getJob(db, id);
    if (latest?.status !== "handoff") {
      return c.json({ error: "invalid_state", current: { status: latest?.status ?? null } }, 409);
    }
    return c.json({ error: "acceptance_conditions_changed" }, 409);
  });

  // 4. 利用者：承認確定（waiting_approval -> completed + 後継 queued + EXP + D-5b 監査 + operations）
  app.post("/api/v1/jobs/:id/approve", async (c) => {
    const input = await readInput(c.req.raw);
    const operationId = nonemptyString(input.operation_id, "operation_id");
    const approvalMessageId = nonemptyString(input.approval_message_id, "approval_message_id");

    const db = c.env.APP_DB;
    const appUserId = c.get("appUserId");
    const id = c.req.param("id");
    const fingerprint = await defaultWebCryptoSha256Hex(
      JSON.stringify({ job_id: id, approval_message_id: approvalMessageId }),
    );

    const existing = await getOperation(db, appUserId, operationId);
    if (existing) {
      return replayOperation(existing, fingerprint);
    }

    const job = await getJob(db, id);
    if (!job) return c.json({ error: "not_found" }, 404);
    if (job.status !== "waiting_approval") {
      return c.json({ error: "invalid_state", current: { status: job.status } }, 409);
    }

    const checked = await checkMemberAcceptance(db, job.project_id, job.target_member_id);
    if (checked instanceof Response) {
      const recheckedOp = await getOperation(db, appUserId, operationId);
      if (recheckedOp) return replayOperation(recheckedOp, fingerprint);
      return checked;
    }

    const timestampMs = now();
    const nowIso = new Date(timestampMs).toISOString();
    const successorJobId = newId(timestampMs);
    const accGuard = acceptanceGuard(checked);
    const combinedGuard = {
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

    let committed = false;
    try {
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
             WHERE id = ? AND status = 'waiting_approval' AND (${accGuard.sql})`,
          )
          .bind(nowIso, id, ...accGuard.binds),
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
      await notifyJobQueued(c.env, {
        job_id: successorJobId,
        provider_id: checked.member.provider_id,
        queued_at: nowIso,
      });
      return c.json(responseBody);
    }

    const saved = await getOperation(db, appUserId, operationId);
    if (saved) return replayOperation(saved, fingerprint);

    const latest = await getJob(db, id);
    if (latest?.status !== "waiting_approval") {
      return c.json({ error: "invalid_state", current: { status: latest?.status ?? null } }, 409);
    }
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
      return c.json(responseBody);
    }

    const saved = await getOperation(db, appUserId, operationId);
    if (saved) return replayOperation(saved, fingerprint);

    const latest = await getJob(db, id);
    return c.json({ error: "invalid_state", current: { status: latest?.status ?? null } }, 409);
  });
}
