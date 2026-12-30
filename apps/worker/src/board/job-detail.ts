import { type ContinuityState, getJobStatusMeta, type JobStatus } from "@ai-chat-app/shared";
import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { currentTarget, revisionTarget } from "../jobs/approval-target";
import { getJob, type JobRow } from "../jobs/shared";
import { AUDIT_EVENT_TYPES } from "../observability/audit";
import { displayError, publicId, publicTime, safeArrival } from "../observability/diagnostics";

type JobDetailRouteOptions = {
  now?: () => number;
};

type ConversationRow = {
  id: string;
  scope_type: string;
  project_id: string | null;
  title: string;
  parent_conversation_id: string | null;
  root_message_id: string | null;
};

type ExecutionSessionRow = {
  id: string;
  provider_id: string;
  member_id: string;
  project_id: string | null;
  conversation_id: string;
  provider_session_id: string | null;
  session_mode: string;
  continuity_state: ContinuityState;
  invalidated_reason: string | null;
  in_flight_job_id: string | null;
  in_flight_generation: number | null;
  actual_model: string | null;
  actual_effort: string | null;
  observed_model: string | null;
  committed_turn_count: number;
  provider_reported_turns: number | null;
  usage_input_tokens: number | null;
  usage_output_tokens: number | null;
  usage_thinking_tokens: number | null;
  usage_cache_read_tokens: number | null;
  usage_total_tokens: number | null;
  last_used_at: string;
  created_at: string;
  updated_at: string;
};

type ProviderMetaRow = {
  provider_key: string;
  supports_server_session: number;
  supports_usage_reporting: number;
};

type RelatedTaskRow = {
  id: string;
  title: string;
  status: string;
  owner_type: string;
  owner_member_id: string | null;
  linked_job_id: string | null;
};

type RelatedDocRow = {
  id: string;
  title: string;
  doc_status: string;
  doc_kind: string;
};

type ArrivalMessageRow = {
  id: string;
  server_seq: number;
  turn_seq: number;
  structured_actions_json: string | null;
  created_at: string;
};

type BatonJobSummaryRow = {
  id: string;
  status: JobStatus;
  target_member_id: string;
  baton_source_type: string;
  baton_hop_count: number;
  baton_max_hops: number;
  created_at: string;
  updated_at: string;
};

type ApprovalAuditRow = {
  id: string;
  actor_id: string;
  trace_id: string | null;
  summary_json: string;
  created_at: string;
};

type SessionDisplayState =
  | "running"
  | "waiting"
  | "resumable"
  | "needs_review"
  | "closed"
  | "unknown";

const SESSION_STATE_LABELS: Readonly<Record<SessionDisplayState, string>> = {
  running: "実行中",
  waiting: "待機中",
  resumable: "継続可能",
  needs_review: "要確認",
  closed: "終了",
  unknown: "判定不可",
};

function buildUsageObject(
  fields: Record<string, number | null>,
): Record<string, number> | undefined {
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null) {
      result[key] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * B8 §5 セッション状態の5段優先判定：
 * 1. in_flight_job_id が現在実行中（status='running' かつ lease 未失効）のジョブを指す -> 実行中
 * 2. continuity_state='clean' かつ受付済み（queued）ジョブがセッションを使用予定 -> 待機中（継続可能より優先）
 * 3. 実行中がなく clean で B4 の継続条件（server_managed_aux かつ provider_session_id あり）を満たす -> 継続可能
 * 4. dirty_uncommitted で実行中ではなく復旧判断が残る -> 要確認
 * 5. expired / unresumable / closed、または継続不可と確定した状態 -> 終了
 * 6. 上記で判定できない場合 -> 判定不可
 */
function resolveSessionState(params: {
  session: ExecutionSessionRow;
  provider: ProviderMetaRow | null;
  inFlightJob: Pick<JobRow, "status" | "lease_expires_at"> | null;
  hasWaitingQueuedJob: boolean;
  nowIso: string;
}): { state: SessionDisplayState; label: string; reason: string | null } {
  const { session, provider, inFlightJob, hasWaitingQueuedJob, nowIso } = params;

  const isInFlightActive =
    inFlightJob !== null &&
    inFlightJob.status === "running" &&
    (inFlightJob.lease_expires_at === null || inFlightJob.lease_expires_at > nowIso);

  if (isInFlightActive) {
    return { state: "running", label: SESSION_STATE_LABELS.running, reason: null };
  }

  if (session.continuity_state === "clean") {
    if (hasWaitingQueuedJob) {
      return { state: "waiting", label: SESSION_STATE_LABELS.waiting, reason: null };
    }
    if (
      provider?.supports_server_session === 1 &&
      session.session_mode === "server_managed_aux" &&
      session.provider_session_id !== null
    ) {
      return { state: "resumable", label: SESSION_STATE_LABELS.resumable, reason: null };
    }
    if (
      session.session_mode === "client_history_replay" ||
      provider?.supports_server_session === 0
    ) {
      return {
        state: "closed",
        label: SESSION_STATE_LABELS.closed,
        reason: "client_history_replay",
      };
    }
    return {
      state: "unknown",
      label: SESSION_STATE_LABELS.unknown,
      reason: "continuity_undetermined",
    };
  }

  if (session.continuity_state === "dirty_uncommitted") {
    return {
      state: "needs_review",
      label: SESSION_STATE_LABELS.needs_review,
      reason: session.invalidated_reason,
    };
  }

  if (
    session.continuity_state === "expired" ||
    session.continuity_state === "unresumable" ||
    session.continuity_state === "closed"
  ) {
    return {
      state: "closed",
      label: SESSION_STATE_LABELS.closed,
      reason: session.invalidated_reason ?? session.continuity_state,
    };
  }

  return {
    state: "unknown",
    label: SESSION_STATE_LABELS.unknown,
    reason: "continuity_undetermined",
  };
}

export function registerJobDetailRoutes(
  app: Hono<AppEnv>,
  { now = Date.now }: JobDetailRouteOptions = {},
): void {
  app.get("/api/v1/jobs/:jobId", async (c) => {
    const db = c.env.APP_DB;
    const jobId = c.req.param("jobId");

    const job = await getJob(db, jobId);
    if (!job) return c.json({ error: "not_found" }, 404);

    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();

    // 8本の読み取りクエリを db.batch() の1往復に統合する（意味論不変のリファクタ）。
    // 条件付きクエリ（predecessor / resultMsg）は存在する時だけ batch に含め、
    // 位置はインデックス変数で対応付ける（board/routes.ts の extraQueries と同じ方式）。
    // .first() 相当は results[0] ?? null、.all() 相当は results そのもので取り出す。
    const detailQueries: D1PreparedStatement[] = [];
    const memberIdx = detailQueries.length;
    detailQueries.push(
      db.prepare("SELECT name FROM ai_members WHERE id = ?").bind(job.target_member_id),
    );
    const conversationIdx = detailQueries.length;
    detailQueries.push(
      db
        .prepare(
          `SELECT id, scope_type, project_id, title, parent_conversation_id, root_message_id
           FROM conversations WHERE id = ?`,
        )
        .bind(job.conversation_id),
    );
    const relatedTasksIdx = detailQueries.length;
    detailQueries.push(
      db
        .prepare(
          `SELECT id, title, status, owner_type, owner_member_id, linked_job_id
           FROM tasks WHERE linked_job_id = ? ORDER BY created_at ASC, id ASC`,
        )
        .bind(job.id),
    );
    const arrivalIdx = detailQueries.length;
    detailQueries.push(
      db
        .prepare(
          `SELECT id, server_seq, turn_seq, structured_actions_json, created_at
           FROM messages
           WHERE job_id = ? AND sender_type = 'system'
           ORDER BY server_seq ASC, created_at ASC, id ASC`,
        )
        .bind(job.id),
    );
    let predecessorIdx = -1;
    if (job.baton_source_job_id) {
      predecessorIdx = detailQueries.length;
      detailQueries.push(
        db
          .prepare(
            `SELECT id, status, target_member_id, baton_source_type,
                    baton_hop_count, baton_max_hops, created_at, updated_at
             FROM ai_jobs WHERE id = ?`,
          )
          .bind(job.baton_source_job_id),
      );
    }
    const successorsIdx = detailQueries.length;
    detailQueries.push(
      db
        .prepare(
          `SELECT id, status, target_member_id, baton_source_type,
                  baton_hop_count, baton_max_hops, created_at, updated_at
           FROM ai_jobs WHERE baton_source_job_id = ?
           ORDER BY created_at ASC, id ASC`,
        )
        .bind(job.id),
    );
    let resultMsgIdx = -1;
    if (job.result_message_id) {
      resultMsgIdx = detailQueries.length;
      detailQueries.push(
        db
          .prepare("SELECT structured_actions_json, delivery_status FROM messages WHERE id = ?")
          .bind(job.result_message_id),
      );
    }
    const approvalAuditIdx = detailQueries.length;
    detailQueries.push(
      db
        .prepare(
          `SELECT id, actor_id, trace_id, summary_json, created_at
           FROM audit_logs
           WHERE event_type = ? AND target_type = 'ai_job' AND target_id = ?
           ORDER BY created_at DESC LIMIT 1`,
        )
        .bind(AUDIT_EVENT_TYPES.approvalGranted, job.id),
    );

    const detailRes = await db.batch(detailQueries);
    const memberRow = (detailRes[memberIdx]?.results[0] ?? null) as { name: string } | null;
    const conversationRow = (detailRes[conversationIdx]?.results[0] ??
      null) as ConversationRow | null;
    const relatedTasksRes = {
      results: (detailRes[relatedTasksIdx]?.results ?? []) as RelatedTaskRow[],
    };
    const arrivalRes = {
      results: (detailRes[arrivalIdx]?.results ?? []) as ArrivalMessageRow[],
    };
    const predecessorRow =
      predecessorIdx >= 0
        ? ((detailRes[predecessorIdx]?.results[0] ?? null) as BatonJobSummaryRow | null)
        : null;
    const successorsRes = {
      results: (detailRes[successorsIdx]?.results ?? []) as BatonJobSummaryRow[],
    };
    const resultMsgRow =
      resultMsgIdx >= 0
        ? ((detailRes[resultMsgIdx]?.results[0] ?? null) as {
            structured_actions_json: string | null;
            delivery_status: string;
          } | null)
        : null;
    const approvalAuditRow = (detailRes[approvalAuditIdx]?.results[0] ??
      null) as ApprovalAuditRow | null;

    // 実行セッション情報と5段状態判定、同一セッションの actual_sec 合計（「アプリ計測」）
    let executionSessionResponse: Record<string, unknown> | null = null;
    if (job.execution_session_id) {
      const session = await db
        .prepare("SELECT * FROM ai_execution_sessions WHERE id = ?")
        .bind(job.execution_session_id)
        .first<ExecutionSessionRow>();

      if (session) {
        const [providerRow, inFlightJobRow, waitingQueuedRow, measuredRow] = await Promise.all([
          db
            .prepare(
              `SELECT provider_key, supports_server_session, supports_usage_reporting
               FROM ai_providers WHERE id = ?`,
            )
            .bind(session.provider_id)
            .first<ProviderMetaRow>(),
          session.in_flight_job_id
            ? db
                .prepare("SELECT status, lease_expires_at FROM ai_jobs WHERE id = ?")
                .bind(session.in_flight_job_id)
                .first<Pick<JobRow, "status" | "lease_expires_at">>()
            : Promise.resolve(null),
          db
            .prepare(
              `SELECT 1 AS found FROM ai_jobs
               WHERE status = 'queued'
                 AND (
                   execution_session_id = ?
                   OR (execution_session_id IS NULL AND conversation_id = ? AND target_member_id = ?)
                 )
               LIMIT 1`,
            )
            .bind(session.id, session.conversation_id, session.member_id)
            .first<{ found: number }>(),
          db
            .prepare(
              `SELECT COUNT(actual_sec) AS measured_count, COALESCE(SUM(actual_sec), 0) AS total_sec
               FROM ai_jobs
               WHERE execution_session_id = ? AND actual_sec IS NOT NULL`,
            )
            .bind(session.id)
            .first<{ measured_count: number; total_sec: number }>(),
        ]);

        const judged = resolveSessionState({
          session,
          provider: providerRow,
          inFlightJob: inFlightJobRow,
          hasWaitingQueuedJob: waitingQueuedRow !== null,
          nowIso,
        });

        const isMuse = providerRow?.provider_key === "muse_gadget";
        const appMeasuredTotalSec =
          measuredRow && measuredRow.measured_count > 0 ? measuredRow.total_sec : null;
        const sessionUsage = isMuse
          ? undefined
          : buildUsageObject({
              input_tokens: session.usage_input_tokens,
              output_tokens: session.usage_output_tokens,
              thinking_tokens: session.usage_thinking_tokens,
              cache_read_tokens: session.usage_cache_read_tokens,
              total_tokens: session.usage_total_tokens,
            });

        executionSessionResponse = {
          id: session.id,
          provider_session_id: session.provider_session_id,
          session_mode: session.session_mode,
          continuity_state: session.continuity_state,
          invalidated_reason: session.invalidated_reason,
          session_state: judged.state,
          session_state_label: judged.label,
          session_state_reason: judged.reason,
          ...(session.actual_model !== null ? { actual_model: session.actual_model } : {}),
          ...(session.actual_effort !== null ? { actual_effort: session.actual_effort } : {}),
          ...(session.observed_model !== null ? { observed_model: session.observed_model } : {}),
          committed_turn_count: session.committed_turn_count,
          ...(!isMuse && session.provider_reported_turns !== null
            ? { provider_reported_turns: session.provider_reported_turns }
            : {}),
          ...(sessionUsage !== undefined ? { usage: sessionUsage } : {}),
          app_measured_total_sec: appMeasuredTotalSec,
        };
      }
    }

    // 関連ノート（成果物文書＋関連タスクに紐づく文書）
    const resultActions = parseJsonObject(resultMsgRow?.structured_actions_json ?? null);
    const saved =
      job.status === "waiting_approval" &&
      resultMsgRow?.delivery_status === "completed" &&
      resultActions?.kind === "approval_request" &&
      conversationRow?.id === job.conversation_id &&
      conversationRow.project_id === job.project_id
        ? revisionTarget(resultActions.verified_approval_target_v1)
        : null;
    const verifiedTarget = saved && (await currentTarget(db, saved, job.project_id)) ? saved : null;
    const noteMap = new Map<string, RelatedDocRow>();
    if (resultActions?.kind === "ai_artifact" && typeof resultActions.document_id === "string") {
      const doc = await db
        .prepare("SELECT id, title, doc_status, doc_kind FROM documents WHERE id = ?")
        .bind(resultActions.document_id)
        .first<RelatedDocRow>();
      if (doc) noteMap.set(doc.id, doc);
    }
    if (relatedTasksRes.results.length > 0) {
      const { results: linkedDocs } = await db
        .prepare(
          `SELECT DISTINCT d.id, d.title, d.doc_status, d.doc_kind
           FROM task_document_links l
           JOIN documents d ON d.id = l.document_id
           WHERE l.task_id IN (SELECT value FROM json_each(?))
           ORDER BY d.created_at ASC, d.id ASC`,
        )
        .bind(JSON.stringify(relatedTasksRes.results.map((t) => t.id)))
        .all<RelatedDocRow>();
      for (const doc of linkedDocs) {
        noteMap.set(doc.id, doc);
      }
    }

    const meta = getJobStatusMeta(job.status);
    const hasPartialOutput =
      job.status === "cancelled" && resultMsgRow?.delivery_status === "cancelled";
    const elapsedSec =
      job.status === "running" && job.started_at !== null
        ? Math.max(0, Math.floor((nowMs - Date.parse(job.started_at)) / 1000))
        : null;
    const showError =
      job.status === "failed" ||
      job.status === "manual_review" ||
      job.status === "unresumable" ||
      (job.status === "handoff" && job.error_code !== null);

    const approvalAuditSummary = parseJsonObject(approvalAuditRow?.summary_json ?? null);
    const jobUsage = buildUsageObject({
      input_tokens: job.usage_input_tokens,
      output_tokens: job.usage_output_tokens,
      thinking_tokens: job.usage_thinking_tokens,
      total_tokens: job.usage_total_tokens,
    });

    return c.json({
      job: {
        id: job.id,
        status: job.status,
        canonical_status: meta.canonicalStatus,
        status_label: hasPartialOutput ? "中断済み（途中出力）" : meta.displayLabel,
        job_type: job.job_type,
        target_member_id: job.target_member_id,
        target_member_name: memberRow?.name ?? null,
        provider_id: job.provider_id,
        project_id: job.project_id,
        conversation_id: job.conversation_id,
        message_id: job.message_id,
        turn_group_id: job.turn_group_id,
        turn_seq: job.turn_seq,
        baton: {
          source_type: job.baton_source_type,
          source_member_id: job.baton_source_member_id,
          source_job_id: job.baton_source_job_id,
          hop_count: job.baton_hop_count,
          max_hops: job.baton_max_hops,
        },
        accepted_settings: {
          effective_model: job.effective_model,
          effective_effort: job.effective_effort,
        },
        timing: {
          estimated_sec: job.estimated_sec,
          started_at: job.started_at,
          ended_at: job.ended_at,
          actual_sec: job.actual_sec,
          elapsed_sec: elapsedSec,
        },
        cancel_requested: job.cancel_requested === 1,
        error: showError ? displayError(job.error_code, job.error_message) : null,
        ...(jobUsage !== undefined ? { usage: jobUsage } : {}),
        result_message_id: job.result_message_id,
        verified_approval_target: verifiedTarget,
        approval_payload:
          resultActions?.kind === "approval_request" ? resultActions.approval_payload : null,
        handoff_request:
          resultActions?.kind === "handoff_request"
            ? {
                target_member_id: resultActions.target_member_id,
                successor_prompt: resultActions.successor_prompt,
              }
            : null,
        created_at: job.created_at,
        updated_at: job.updated_at,
      },
      conversation: conversationRow,
      execution_session: executionSessionResponse,
      related_tasks: relatedTasksRes.results,
      related_notes: [...noteMap.values()],
      arrival_history: arrivalRes.results.map((row) => {
        const actions = safeArrival(parseJsonObject(row.structured_actions_json));
        return {
          id: row.id,
          server_seq: row.server_seq,
          turn_seq: row.turn_seq,
          status: typeof actions?.status === "string" ? actions.status : null,
          error_code: typeof actions?.error_code === "string" ? actions.error_code : null,
          actions,
          created_at: row.created_at,
        };
      }),
      predecessor_job: predecessorRow,
      successor_jobs: successorsRes.results,
      approval_record: approvalAuditRow
        ? {
            audit_id: approvalAuditRow.id,
            actor_id: publicId(approvalAuditRow.actor_id) ?? "redacted",
            trace_id: publicId(approvalAuditRow.trace_id),
            approval_message_id:
              publicId(approvalAuditSummary?.approval_message_id) ??
              publicId(approvalAuditRow.trace_id),
            approved_at:
              publicTime(approvalAuditSummary?.approved_at) ??
              publicTime(approvalAuditRow.created_at),
            successor_job_id: publicId(approvalAuditSummary?.successor_job_id),
            created_at: approvalAuditRow.created_at,
          }
        : null,
    });
  });
}
