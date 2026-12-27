import type {
  JobReportConflictReason,
  JobStatus,
  RetryPolicy,
  SessionRecoveryMode,
} from "@ai-chat-app/shared";
import { isTerminalJobStatus } from "@ai-chat-app/shared";

export type JobRow = {
  id: string;
  message_id: string;
  project_id: string | null;
  conversation_id: string;
  turn_group_id: string;
  turn_seq: number;
  history_cutoff_turn_seq: number | null;
  history_cutoff_server_seq: number | null;
  auxiliary_document_snapshot: string | null;
  synced_history_fingerprint: string | null;
  synced_through_turn_seq: number | null;
  synced_through_server_seq: number | null;
  base_history_fingerprint: string | null;
  target_member_id: string;
  provider_id: string;
  effective_model: string | null;
  effective_effort: string | null;
  effective_custom_prompt: string | null;
  effective_config_hash: string;
  execution_session_id: string | null;
  session_recovery_mode: SessionRecoveryMode;
  job_type: string;
  status: JobStatus;
  retry_policy: RetryPolicy;
  lease_token: string | null;
  attempt_generation: number;
  max_attempts: number;
  lease_expires_at: string | null;
  claimed_by_runner_id: string | null;
  cancel_requested: 0 | 1;
  baton_source_type: "user_instruction" | "user_approval" | "ai_handoff" | "routine";
  baton_source_member_id: string | null;
  baton_source_job_id: string | null;
  baton_hop_count: number;
  baton_max_hops: number;
  estimated_sec: number | null;
  started_at: string | null;
  ended_at: string | null;
  actual_sec: number | null;
  result_id: string | null;
  result_payload_hash: string | null;
  result_message_id: string | null;
  usage_input_tokens: number | null;
  usage_output_tokens: number | null;
  usage_thinking_tokens: number | null;
  usage_total_tokens: number | null;
  error_code: string | null;
  error_message: string | null;
  failure_diagnostic: string | null;
  created_at: string;
  updated_at: string;
};

export type GenerationGuard = {
  sql: string;
  binds: unknown[];
};

// settings の nextTimestamp と同じ規則を、書き込み時点の行に適用する。
export const nextUpdatedAtSql =
  "max(?, strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds'))";

// B8 §4.1: started_at が未設定なら NULL のまま、開始済みなら max(0, floor(ended_at - started_at)) を整数秒で確定する。
export const actualSecExprSql =
  "CASE WHEN started_at IS NULL THEN NULL ELSE CAST(max(0, round((julianday(?) - julianday(started_at)) * 86400000)) / 1000 AS INTEGER) END";

export function computeActualSec(startedAt: string | null, endedAtIso: string): number | null {
  if (startedAt === null) return null;
  const diffMs = Math.max(0, Math.round(Date.parse(endedAtIso) - Date.parse(startedAt)));
  return Math.floor(diffMs / 1000);
}

/**
 * B8 §4.2: 区間が初めて閉じる遷移バッチ内で、対象メンバーの total_active_sec に
 * 確定した actual_sec を加算する（actual_sec IS NULL かつ started_at IS NOT NULL かつガード成立時のみ）。
 * UPDATE ai_jobs の直前に置くことで、同一時刻での競合再適用でも二重加算しない。
 */
export function addTotalActiveSecStatement(
  db: D1Database,
  job: Pick<JobRow, "id" | "target_member_id">,
  nowIso: string,
  guard: GenerationGuard,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE ai_members
       SET total_active_sec = total_active_sec + COALESCE((
             SELECT CAST(max(0, round((julianday(?) - julianday(started_at)) * 86400000)) / 1000 AS INTEGER)
             FROM ai_jobs
             WHERE id = ? AND started_at IS NOT NULL AND actual_sec IS NULL
           ), 0),
           updated_at = ${nextUpdatedAtSql}
       WHERE id = ?
         AND EXISTS (
           SELECT 1 FROM ai_jobs
           WHERE id = ? AND target_member_id = ai_members.id
             AND started_at IS NOT NULL AND actual_sec IS NULL
             AND (${guard.sql})
         )`,
    )
    .bind(nowIso, job.id, nowIso, job.target_member_id, job.id, ...guard.binds);
}

export function getJob(db: D1Database, id: string): Promise<JobRow | null> {
  return db.prepare("SELECT * FROM ai_jobs WHERE id = ?").bind(id).first<JobRow>();
}

const generationPredicate =
  "id = ? AND status = 'running' AND lease_token = ? AND attempt_generation = ?";

export function generationGuard(
  jobId: string,
  leaseToken: string,
  generation: number,
): GenerationGuard {
  return {
    sql: `EXISTS (SELECT 1 FROM ai_jobs WHERE ${generationPredicate})`,
    binds: [jobId, leaseToken, generation],
  };
}

export function generationGuardNoCancel(
  jobId: string,
  leaseToken: string,
  generation: number,
): GenerationGuard {
  return {
    sql: `EXISTS (SELECT 1 FROM ai_jobs WHERE ${generationPredicate} AND cancel_requested = 0)`,
    binds: [jobId, leaseToken, generation],
  };
}

/**
 * web-sync 通知の対象会話 ID を解決する。
 * 対象がスレッド子会話なら、子の行の parent_conversation_id から親会話も含める
 * （親のスレッド一覧・返信数に影響するため）。
 * 解決に失敗しても通知経路の失敗で業務操作を止めない（子会話だけを対象にする）。
 */
export async function resolveNotifyConversationIds(
  db: D1Database,
  conversationId: string,
): Promise<string[]> {
  try {
    const row = await db
      .prepare("SELECT scope_type, parent_conversation_id FROM conversations WHERE id = ?")
      .bind(conversationId)
      .first<{ scope_type: string; parent_conversation_id: string | null }>();
    const parentId = row?.scope_type === "thread" ? (row.parent_conversation_id ?? null) : null;
    return parentId === null ? [conversationId] : [conversationId, parentId];
  } catch {
    return [conversationId];
  }
}

type ArrivalRecord = {
  conversationId: string;
  job: JobRow;
  status: JobStatus;
  errorCode?: string | null;
  nowIso: string;
  newMessageId: string;
  guard?: GenerationGuard;
  extraActions?: Record<string, unknown>;
};

// 返した順序で同じバッチに追加する。両文で成立するガードを渡す。
export function arrivalRecordStatement(
  db: D1Database,
  {
    conversationId,
    job,
    status,
    errorCode,
    nowIso,
    newMessageId,
    guard,
    extraActions,
  }: ArrivalRecord,
): [D1PreparedStatement, D1PreparedStatement] {
  const condition = guard ? ` AND (${guard.sql})` : "";
  const guardBinds = guard?.binds ?? [];
  const actions = JSON.stringify({
    type: "job_state",
    job_id: job.id,
    status,
    error_code: errorCode ?? null,
    ...(extraActions ?? {}),
  });

  return [
    db
      .prepare(
        `UPDATE conversations
         SET last_server_seq = last_server_seq + 1, updated_at = ${nextUpdatedAtSql}
         WHERE id = ?${condition}`,
      )
      .bind(nowIso, conversationId, ...guardBinds),
    db
      .prepare(
        `INSERT INTO messages (
           id, conversation_id, project_id, server_seq, turn_seq, sender_type,
           content_md, delivery_status, job_id, structured_actions_json, created_at, updated_at
         )
         SELECT ?, ?, ?, (SELECT last_server_seq FROM conversations WHERE id = ?),
                ?, 'system', '', 'completed', ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM conversations WHERE id = ?)${condition}`,
      )
      .bind(
        newMessageId,
        conversationId,
        job.project_id,
        conversationId,
        job.turn_seq,
        job.id,
        actions,
        nowIso,
        nowIso,
        conversationId,
        ...guardBinds,
      ),
  ];
}

export function classifyReportConflict(
  job: JobRow | null,
  generation: number,
  leaseToken: string,
): Exclude<JobReportConflictReason, "result_mismatch"> | null {
  if (job === null) {
    return "already_disposed";
  }
  if (job.attempt_generation !== generation || job.lease_token !== leaseToken) {
    return "generation_superseded";
  }
  if (job.cancel_requested === 1) {
    return "cancel_requested";
  }
  return isTerminalJobStatus(job.status) ? "already_disposed" : null;
}
