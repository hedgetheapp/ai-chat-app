import { AUDIT_EVENT_TYPES, auditInsertStatementGuarded } from "../observability/audit";
import type { BudgetTracker } from "../observability/budget";
import { displayError, logFailure } from "../observability/diagnostics";
import { newId } from "../settings/members";
import {
  actualSecExprSql,
  addTotalActiveSecStatement,
  arrivalRecordStatement,
  type GenerationGuard,
  type JobRow,
  nextUpdatedAtSql,
} from "./shared";

const defaultMaxBatch = 50;
const estimatedWritesPerDisposition = 6;

export type SweepOptions = {
  now?: () => number;
  budget?: BudgetTracker;
  maxBatch?: number;
  // 処分が確定したジョブの会話 ID を呼び元へ返す（通知は呼び元が行う）。
  onDisposed?: (conversationId: string) => void;
};

type ExpiredJob = JobRow & { lease_expires_at: string };

function buildSweepBatch(
  db: D1Database,
  job: ExpiredJob,
  timestamp: number,
  nowIso: string,
): D1PreparedStatement[] {
  const manual = job.retry_policy === "manual_review_on_unknown";
  const disposition = manual
    ? "manual_review"
    : job.cancel_requested === 1
      ? "cancelled"
      : "failed";
  const errorCode = manual
    ? "EXECUTION_OUTCOME_UNKNOWN"
    : disposition === "failed"
      ? "ATTEMPTS_EXHAUSTED"
      : null;

  const previous = displayError(job.error_code, job.error_message);
  const diagnostic = previous.code
    ? `[${JSON.stringify(previous.code)}] ${previous.message ?? ""}`.trimEnd()
    : previous.message;

  const guard: GenerationGuard = {
    sql: `EXISTS (
      SELECT 1 FROM ai_jobs WHERE id = ? AND status = 'running'
        AND lease_token IS ? AND attempt_generation = ?
        AND lease_expires_at = ? AND lease_expires_at <= ?
        AND retry_policy = ? AND cancel_requested = ? AND max_attempts = ?
    )`,
    binds: [
      job.id,
      job.lease_token,
      job.attempt_generation,
      job.lease_expires_at,
      nowIso,
      job.retry_policy,
      job.cancel_requested,
      job.max_attempts,
    ],
  };

  return [
    ...arrivalRecordStatement(db, {
      conversationId: job.conversation_id,
      job,
      status: disposition,
      errorCode,
      nowIso,
      newMessageId: newId(timestamp),
      guard,
    }),
    db
      .prepare(
        `UPDATE ai_execution_sessions
         SET continuity_state = 'dirty_uncommitted', invalidated_reason = 'lease_expired',
             in_flight_job_id = NULL, in_flight_generation = NULL,
             updated_at = ${nextUpdatedAtSql}
         WHERE in_flight_job_id = ? AND ${guard.sql}`,
      )
      .bind(nowIso, job.id, ...guard.binds),
    auditInsertStatementGuarded(
      db,
      {
        actorType: "worker",
        actorId: "lease-sweep",
        eventType: AUDIT_EVENT_TYPES.leaseSweep,
        targetType: "ai_job",
        targetId: job.id,
        traceId: job.id,
        summary: {
          disposition,
          attempt_generation: job.attempt_generation,
          retry_policy: job.retry_policy,
          cancel_requested: job.cancel_requested,
        },
      },
      nowIso,
      guard,
    ),
    addTotalActiveSecStatement(db, job, nowIso, guard),
    db
      .prepare(
        `UPDATE ai_jobs
         SET status = ?, error_code = ?, error_message = ?, ended_at = ?,
             actual_sec = ${actualSecExprSql},
             updated_at = ${nextUpdatedAtSql}
         WHERE id = ? AND ${guard.sql}`,
      )
      .bind(
        disposition,
        errorCode,
        disposition === "cancelled" ? null : diagnostic || null,
        nowIso,
        nowIso,
        nowIso,
        job.id,
        ...guard.binds,
      ),
  ];
}

export async function runLeaseSweep(
  db: D1Database,
  { now = Date.now, budget, maxBatch = defaultMaxBatch, onDisposed }: SweepOptions = {},
): Promise<{ examined: number; processed: number }> {
  let limit = Math.min(defaultMaxBatch, Math.floor(maxBatch));
  if (budget) {
    limit = Math.min(
      limit,
      Math.floor(budget.remainingWrites("sweep") / estimatedWritesPerDisposition),
      budget.remainingWrites("audit"),
    );
    // 逼迫・枯渇で処理量が増える逆転を防ぐ：どちらかの主体が枯渇したら止め、
    // どちらかが逼迫したら半減する（残量ベースの上限と併用）。
    const sweepLevel = budget.level("sweep");
    const auditLevel = budget.level("audit");
    if (sweepLevel === "exhausted" || auditLevel === "exhausted") {
      limit = 0;
    } else if (sweepLevel === "tight" || auditLevel === "tight") {
      limit = Math.floor(limit / 2);
    }
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    return { examined: 0, processed: 0 };
  }

  const timestamp = now();
  const nowIso = new Date(timestamp).toISOString();
  const selection = await db
    .prepare(
      `SELECT * FROM ai_jobs INDEXED BY idx_ai_jobs_claim
       WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
         AND (retry_policy = 'manual_review_on_unknown'
              OR cancel_requested = 1 OR attempt_generation >= max_attempts)
       ORDER BY lease_expires_at ASC
       LIMIT ?`,
    )
    .bind(nowIso, limit)
    .all<ExpiredJob>();

  budget?.recordD1("sweep", selection.meta.rows_read, selection.meta.rows_written);
  let processed = 0;
  for (const job of selection.results) {
    let results: D1Result[];
    try {
      results = await db.batch(buildSweepBatch(db, job, timestamp, nowIso));
    } catch {
      logFailure("disposition", job.id);
      continue;
    }

    // 実績計上は成否と分離する：競合で全更新が0件でも、ガード照合に使った読み取りは計上する。
    // 監査文（バッチの4番目）の実績は監査文自身の meta を audit 主体へ帰属させ、
    // 残りを sweep 主体へ帰属させる（物理量が全体へ二重に載らない）。
    const disposed = results.at(-1)?.meta.changes === 1;
    if (budget) {
      let rowsRead = 0;
      let rowsWritten = 0;
      for (const { meta } of results) {
        rowsRead += meta.rows_read;
        rowsWritten += meta.rows_written;
      }
      const auditMeta = results[3]?.meta;
      const auditRead = auditMeta?.rows_read ?? 0;
      const auditWritten = auditMeta?.rows_written ?? 0;
      budget.recordD1("sweep", rowsRead - auditRead, rowsWritten - auditWritten);
      budget.recordD1("audit", auditRead, auditWritten);
    }
    if (disposed) {
      processed += 1;
      onDisposed?.(job.conversation_id);
    }
  }

  return { examined: selection.results.length, processed };
}
