import type { JobStatus } from "@ai-chat-app/shared";
import type { BadgeState } from "../components/ui/state-badge";
import type { ConversationDisplayRow, OutboxEntry } from "../lib/outbox";
import type { SyncJobSnapshot, SystemStatusNoticePayload } from "./types";

const PUBLIC_REASONS = new Map<string, string>([
  ["PROVIDER_TEMPORARILY_UNAVAILABLE", "接続先のサービスが一時的に利用できません。"],
  ["CLI_TIMEOUT", "処理が制限時間内に完了しませんでした。"],
  ["CLI_RESPONSE_INVALID", "実行ツールの応答を読み取れませんでした。"],
  ["CLI_INCOMPATIBLE", "実行ツールのバージョンが対応していません。"],
  ["PROVIDER_CONFIG_INVALID", "接続先の設定を確認してください。"],
  ["PROVIDER_AUTH_REQUIRED", "接続先の認証が必要です。"],
  ["INPUT_LIMIT_EXCEEDED", "入力が上限を超えています。"],
  ["ATTEMPTS_EXHAUSTED", "再試行回数が上限に達しました。"],
  ["EXECUTION_OUTCOME_UNKNOWN", "処理の成否を確認できませんでした。"],
  ["SESSION_UNRESUMABLE", "前回のセッションを再開できません。"],
  ["BATON_HOP_LIMIT", "連携回数が上限に達しました。"],
]);

const WORKER_REASONS = new Map<string, string>([
  ["PROVIDER_TEMPORARILY_UNAVAILABLE", "プロバイダーが一時的に利用できません。"],
  ["CLI_TIMEOUT", "実行がタイムアウトしました。"],
  ["CLI_RESPONSE_INVALID", "実行結果の形式が不正でした。"],
  ["CLI_INCOMPATIBLE", "実行環境の互換性を確認してください。"],
  ["PROVIDER_CONFIG_INVALID", "プロバイダー設定を確認してください。"],
  ["PROVIDER_AUTH_REQUIRED", "プロバイダーの認証が必要です。"],
  ["INPUT_LIMIT_EXCEEDED", "入力が上限を超えました。"],
  ["ATTEMPTS_EXHAUSTED", "再試行の上限に達しました。"],
  ["EXECUTION_OUTCOME_UNKNOWN", "実行結果を確認できません。"],
  ["SESSION_UNRESUMABLE", "セッションを再開できません。"],
  ["BATON_HOP_LIMIT", "引き継ぎ回数が上限に達しました。"],
]);

export function publicJobReason(
  source: Pick<SyncJobSnapshot, "error_message" | "error_code"> | null,
) {
  const message = source?.error_message;
  if (message?.trim()) {
    const code = /^\["([A-Z_]{1,48})"\](?: |$)/.exec(message)?.[1];
    const named = code && PUBLIC_REASONS.get(code);
    if (named) return named;
    const own = source?.error_code;
    if (own && WORKER_REASONS.get(own) === message) return PUBLIC_REASONS.get(own) ?? message;
    return message;
  }
  if (!source?.error_code) return null;
  return PUBLIC_REASONS.get(source.error_code) ?? "詳しい理由を取得できませんでした。";
}

export interface JobStatusPresentation {
  readonly badgeState: BadgeState;
  readonly label: string;
  /** 優先順位（小さいほど代表表示で優先：要対応 0 > 作業中 1 > 待機中 2 > 終了済み 3） */
  readonly priority: number;
  readonly isAttention: boolean;
  readonly isWorking: boolean;
  readonly isQueued: boolean;
  readonly isTerminal: boolean;
}

/**
 * B5 §7 の正規状態ラベル対応表。
 */
export function getJobStatusPresentation(
  status: JobStatus | string,
  options?: { readonly cancelRequested?: boolean; readonly hasPartialBody?: boolean },
): JobStatusPresentation {
  switch (status) {
    case "queued":
      return {
        badgeState: "idle",
        label: options?.cancelRequested ? "停止要求済み（待機中）" : "受付済み（待機中）",
        priority: 2,
        isAttention: false,
        isWorking: false,
        isQueued: true,
        isTerminal: false,
      };
    case "running":
      return {
        badgeState: "working",
        label: options?.cancelRequested ? "停止要求済み（作業中）" : "作業中",
        priority: 1,
        isAttention: false,
        isWorking: true,
        isQueued: false,
        isTerminal: false,
      };
    case "handoff":
      return {
        badgeState: "working",
        label: options?.cancelRequested ? "停止要求済み（AI 間連携中）" : "AI 間連携中",
        priority: 1,
        isAttention: false,
        isWorking: true,
        isQueued: false,
        isTerminal: false,
      };
    case "waiting_approval":
      return {
        badgeState: "awaiting",
        label: options?.cancelRequested ? "停止要求済み（承認待ち）" : "承認待ち",
        priority: 0,
        isAttention: true,
        isWorking: false,
        isQueued: false,
        isTerminal: false,
      };
    case "manual_review":
      return {
        badgeState: "awaiting",
        label: options?.cancelRequested ? "停止要求済み（要確認停止）" : "要確認停止",
        priority: 0,
        isAttention: true,
        isWorking: false,
        isQueued: false,
        isTerminal: false,
      };
    case "unresumable":
      return {
        badgeState: "awaiting",
        label: "再開不能",
        priority: 0,
        isAttention: true,
        isWorking: false,
        isQueued: false,
        isTerminal: true,
      };
    case "failed":
      return {
        badgeState: "failed",
        label: "失敗",
        priority: 0,
        isAttention: true,
        isWorking: false,
        isQueued: false,
        isTerminal: true,
      };
    case "completed":
      return {
        badgeState: "complete",
        label: "完了",
        priority: 3,
        isAttention: false,
        isWorking: false,
        isQueued: false,
        isTerminal: true,
      };
    case "cancelled":
      return {
        badgeState: "idle",
        label: options?.hasPartialBody ? "中断済み（途中まで）" : "中断済み",
        priority: 3,
        isAttention: false,
        isWorking: false,
        isQueued: false,
        isTerminal: true,
      };
    default:
      return {
        badgeState: "idle",
        label: status,
        priority: 3,
        isAttention: false,
        isWorking: false,
        isQueued: false,
        isTerminal: false,
      };
  }
}

export interface RepresentativeJobSummary {
  readonly representative: JobStatusPresentation;
  readonly attentionJobs: readonly SyncJobSnapshot[];
  readonly allTerminal: boolean;
  readonly completedCount: number;
  readonly cancelledCount: number;
  readonly failedCount: number;
}

export function summarizeJobsForOrigin(
  jobs: readonly SyncJobSnapshot[],
  partialBodyJobIds: ReadonlySet<string>,
): RepresentativeJobSummary | null {
  const first = jobs[0];
  if (!first) return null;

  let best: JobStatusPresentation | null = null;
  const attentionJobs: SyncJobSnapshot[] = [];
  let completedCount = 0;
  let cancelledCount = 0;
  let failedCount = 0;
  let allTerminal = true;

  for (const job of jobs) {
    const pres = getJobStatusPresentation(job.status, {
      cancelRequested: job.cancel_requested,
      hasPartialBody: partialBodyJobIds.has(job.job_id),
    });
    if (!best || pres.priority < best.priority) {
      best = pres;
    }
    if (pres.isAttention) {
      attentionJobs.push(job);
    }
    if (!pres.isTerminal) {
      allTerminal = false;
    }
    if (job.status === "completed") completedCount += 1;
    if (job.status === "cancelled") cancelledCount += 1;
    if (job.status === "failed" || job.status === "unresumable") failedCount += 1;
  }

  return {
    representative: best ?? getJobStatusPresentation(first.status),
    attentionJobs,
    allTerminal,
    completedCount,
    cancelledCount,
    failedCount,
  };
}

/**
 * 判断3：返答待ち／本文を同期中の 3 区分判定。
 * - resolved: 対応する本文行が確定行として適用済み
 * - confirmed_no_body: 終端状態かつ同期カーソルが最新境界まで到達しており、本文行が存在しないことが確定
 * - waiting_reply: 自動進行中（queued / running / handoff）で本文未着
 * - syncing_body: 終端だが確定本文の適用待ちが残っており、まだ「本文なし」と断定できない
 * - none: 要対応など返答待ち補助表示を出さない状態
 */
export type ReplyBodySyncState =
  | "resolved"
  | "confirmed_no_body"
  | "waiting_reply"
  | "syncing_body"
  | "none";

export function evaluateReplyBodySyncState(params: {
  readonly job: SyncJobSnapshot;
  readonly confirmedRows: readonly ConversationDisplayRow[];
  readonly hasCaughtUpToBoundary: boolean;
  readonly hasSyncError: boolean;
}): ReplyBodySyncState {
  const { job, confirmedRows, hasCaughtUpToBoundary, hasSyncError } = params;

  const hasAppliedBody = confirmedRows.some((row) => {
    if (row.kind !== "confirmed") return false;
    if (!row.has_body || row.display_category === "system_status_notice") return false;
    if (job.result_message_id && row.message.id === job.result_message_id) {
      return true;
    }
    if (row.message.sender_type === "ai_member" && row.message.job_id === job.job_id) {
      return true;
    }
    return false;
  });

  if (hasAppliedBody) {
    return "resolved";
  }

  if (job.status === "queued" || job.status === "running" || job.status === "handoff") {
    return "waiting_reply";
  }

  if (job.status === "completed" || job.status === "cancelled") {
    // 経過時間だけで「本文なし」にせず、同期カーソルが終端を含む境界まで到達して確定した場合のみ解除する
    if (hasCaughtUpToBoundary && !hasSyncError && job.result_message_id === null) {
      return "confirmed_no_body";
    }
    if (hasCaughtUpToBoundary && !hasSyncError && job.result_message_id !== null) {
      // result_message_id が指定されているのに未適用の場合は差分取得継続
      return "syncing_body";
    }
    return "syncing_body";
  }

  return "none";
}

export function parseSystemStatusNotice(
  structuredActionsJson: string | null | undefined,
): SystemStatusNoticePayload | null {
  if (!structuredActionsJson) return null;
  try {
    const parsed: unknown = JSON.parse(structuredActionsJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.job_id !== "string" || obj.job_id.length === 0) {
      return null;
    }
    const status = typeof obj.status === "string" ? obj.status : "";
    if (!status) return null;
    const errorCode = typeof obj.error_code === "string" ? obj.error_code : null;
    const errorMessage = typeof obj.error_message === "string" ? obj.error_message : null;
    return {
      type: "job_state",
      job_id: obj.job_id,
      status,
      error_code: errorCode,
      error_message: errorMessage,
    };
  } catch {
    return null;
  }
}

export function parseCrossReferenceProjectId(
  structuredActionsJson: string | null | undefined,
): string | null {
  if (!structuredActionsJson) return null;
  try {
    const parsed: unknown = JSON.parse(structuredActionsJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    return typeof obj.cross_reference_project_id === "string" &&
      obj.cross_reference_project_id.length > 0
      ? obj.cross_reference_project_id
      : null;
  } catch {
    return null;
  }
}

/**
 * 送信箱行の会話内表示文言（骨格 §3 補強反映：B5 §7 の正規ジョブラベルと区別する）。
 */
export function getLocalOutboxRowLabel(
  entry: OutboxEntry,
  syncingAfterRemoteDelete: boolean,
): { readonly label: string; readonly tone: "idle" | "working" | "awaiting" | "failed" } {
  if (syncingAfterRemoteDelete) {
    return { label: "同期中", tone: "idle" };
  }
  switch (entry.state) {
    case "queued":
      return { label: "送信待ち", tone: "idle" };
    case "sending":
      return { label: "送信中", tone: "working" };
    case "paused_auth":
      return { label: "再ログイン待ち", tone: "awaiting" };
    case "failed_permanent":
      return { label: "要対応", tone: "failed" };
    case "acked":
      return { label: "同期中", tone: "idle" };
  }
}

/**
 * S11 抜粋用のプレーンテキスト整形（Markdown 描画せず空白整形のみ）。
 */
export function toPlainTextExcerpt(contentMd: string, maxCodePoints = 180): string {
  const normalized = contentMd.replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxCodePoints) {
    return normalized;
  }
  return `${chars.slice(0, maxCodePoints).join("")}…`;
}

/**
 * B5 §3：分岐可能な確定メッセージかどうか。
 */
export function isMessageBranchable(row: ConversationDisplayRow): boolean {
  if (row.kind !== "confirmed") return false;
  if (row.display_category !== "normal") return false;
  const { sender_type, delivery_status } = row.message;
  return (
    (sender_type === "user" && delivery_status === "accepted") ||
    (sender_type === "ai_member" && delivery_status === "completed")
  );
}
