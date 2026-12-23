import { z } from "zod";

/**
 * ジョブ内部状態（9状態、基本設計 §3.4 / B1 §2）
 */
export const JOB_STATUSES = [
  "queued",
  "running",
  "handoff",
  "waiting_approval",
  "manual_review",
  "unresumable",
  "completed",
  "failed",
  "cancelled",
] as const;

export const JobStatusSchema = z.enum(JOB_STATUSES);
export type JobStatus = z.infer<typeof JobStatusSchema>;

/**
 * 画面表示で扱うジョブ状態（基本設計 §2.6 / B5 §7。ローカル送信箱の queued_local を含む10状態）
 */
export const DISPLAY_JOB_STATUSES = ["queued_local", ...JOB_STATUSES] as const;

export const DisplayJobStatusSchema = z.enum(DISPLAY_JOB_STATUSES);
export type DisplayJobStatus = z.infer<typeof DisplayJobStatusSchema>;

/**
 * 正規5状態（共通規約 §3 / B5 §7）
 */
export const CANONICAL_JOB_STATUSES = [
  "waiting",
  "working",
  "awaiting_action",
  "failed",
  "completed",
] as const;

export const CanonicalJobStatusSchema = z.enum(CANONICAL_JOB_STATUSES);
export type CanonicalJobStatus = z.infer<typeof CanonicalJobStatusSchema>;

export const CANONICAL_JOB_STATUS_LABELS: Readonly<Record<CanonicalJobStatus, string>> = {
  waiting: "待機中",
  working: "作業中",
  awaiting_action: "入力・承認待ち",
  failed: "失敗",
  completed: "完了",
};

export type B5CategoryLabel = "待機中" | "作業中" | "入力・承認待ち" | "失敗" | "完了" | "完了系";

export interface JobStatusMeta {
  readonly canonicalStatus: CanonicalJobStatus;
  readonly canonicalLabel: string;
  readonly b5CategoryLabel: B5CategoryLabel;
  readonly displayLabel: string;
  readonly isTerminal: boolean;
  readonly requiresAction: boolean;
}

/**
 * 内部状態 → 正規5状態・表示メタデータ対応表（基本設計 §2.6 / B1 §2 / B5 §7）
 */
export const JOB_STATUS_META: Readonly<Record<DisplayJobStatus, JobStatusMeta>> = {
  queued_local: {
    canonicalStatus: "waiting",
    canonicalLabel: CANONICAL_JOB_STATUS_LABELS.waiting,
    b5CategoryLabel: "待機中",
    displayLabel: "送信待ち（送信箱）",
    isTerminal: false,
    requiresAction: false,
  },
  queued: {
    canonicalStatus: "waiting",
    canonicalLabel: CANONICAL_JOB_STATUS_LABELS.waiting,
    b5CategoryLabel: "待機中",
    displayLabel: "受付済み（待機中）",
    isTerminal: false,
    requiresAction: false,
  },
  running: {
    canonicalStatus: "working",
    canonicalLabel: CANONICAL_JOB_STATUS_LABELS.working,
    b5CategoryLabel: "作業中",
    displayLabel: "作業中",
    isTerminal: false,
    requiresAction: false,
  },
  handoff: {
    canonicalStatus: "working",
    canonicalLabel: CANONICAL_JOB_STATUS_LABELS.working,
    b5CategoryLabel: "作業中",
    displayLabel: "AI 間連携中",
    isTerminal: false,
    requiresAction: false,
  },
  waiting_approval: {
    canonicalStatus: "awaiting_action",
    canonicalLabel: CANONICAL_JOB_STATUS_LABELS.awaiting_action,
    b5CategoryLabel: "入力・承認待ち",
    displayLabel: "承認待ち",
    isTerminal: false,
    requiresAction: true,
  },
  manual_review: {
    canonicalStatus: "awaiting_action",
    canonicalLabel: CANONICAL_JOB_STATUS_LABELS.awaiting_action,
    b5CategoryLabel: "入力・承認待ち",
    displayLabel: "要確認停止",
    isTerminal: false,
    requiresAction: true,
  },
  unresumable: {
    canonicalStatus: "awaiting_action",
    canonicalLabel: CANONICAL_JOB_STATUS_LABELS.awaiting_action,
    b5CategoryLabel: "入力・承認待ち",
    displayLabel: "再開不能",
    isTerminal: true,
    requiresAction: true,
  },
  failed: {
    canonicalStatus: "failed",
    canonicalLabel: CANONICAL_JOB_STATUS_LABELS.failed,
    b5CategoryLabel: "失敗",
    displayLabel: "失敗",
    isTerminal: true,
    requiresAction: true,
  },
  completed: {
    canonicalStatus: "completed",
    canonicalLabel: CANONICAL_JOB_STATUS_LABELS.completed,
    b5CategoryLabel: "完了",
    displayLabel: "完了",
    isTerminal: true,
    requiresAction: false,
  },
  cancelled: {
    canonicalStatus: "completed",
    canonicalLabel: CANONICAL_JOB_STATUS_LABELS.completed,
    b5CategoryLabel: "完了系",
    displayLabel: "中断済み",
    isTerminal: true,
    requiresAction: false,
  },
};

/**
 * 内部ジョブ状態から正規5状態を取得する。
 */
export function toCanonicalJobStatus(status: DisplayJobStatus): CanonicalJobStatus {
  return JOB_STATUS_META[status].canonicalStatus;
}

/**
 * 内部ジョブ状態に対応する表示メタデータ（正規5状態・ラベル・終端・要対応）を取得する。
 */
export function getJobStatusMeta(status: DisplayJobStatus): JobStatusMeta {
  return JOB_STATUS_META[status];
}

/**
 * B1 §2 の終端ジョブ状態（unresumable / completed / failed / cancelled）かを判定する。
 */
export function isTerminalJobStatus(status: JobStatus): boolean {
  return JOB_STATUS_META[status].isTerminal;
}

/**
 * 本人の対応が必要な状態（waiting_approval / manual_review / unresumable / failed）かを判定する。
 */
export function isActionRequiredJobStatus(status: DisplayJobStatus): boolean {
  return JOB_STATUS_META[status].requiresAction;
}

/**
 * タスク状態（5状態、基本設計 §3.4 / B2 §2.2）
 */
export const TASK_STATUSES = ["todo", "in_progress", "done", "deferred", "cancelled"] as const;

export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/**
 * 文書種別（4種、基本設計 §3.4 / B6 §2）
 */
export const DOCUMENT_KINDS = [
  "standalone",
  "project_note",
  "project_primary",
  "ai_artifact",
] as const;

export const DocumentKindSchema = z.enum(DOCUMENT_KINDS);
export type DocumentKind = z.infer<typeof DocumentKindSchema>;

/**
 * 文書状態（5種、基本設計 §3.4 / B6 §3〜§4）
 */
export const DOCUMENT_STATUSES = ["canonical", "draft", "proposal", "minutes", "archived"] as const;

export const DocumentStatusSchema = z.enum(DOCUMENT_STATUSES);
export type DocumentStatus = z.infer<typeof DocumentStatusSchema>;

export const DOCUMENT_STATUS_LABELS: Readonly<Record<DocumentStatus, string>> = {
  canonical: "正本",
  draft: "下書き",
  proposal: "提案",
  minutes: "議事録",
  archived: "アーカイブ",
};

/**
 * クライアント送信箱（Outbox）状態（5状態、B3 §3 / 仕上げ §1）
 */
export const OUTBOX_STATUSES = [
  "queued",
  "sending",
  "acked",
  "paused_auth",
  "failed_permanent",
] as const;

export const OutboxStatusSchema = z.enum(OUTBOX_STATUSES);
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;

/**
 * 失敗分類 error_code（11種、B1 §6）
 */
export const JOB_ERROR_CODES = [
  "PROVIDER_TEMPORARILY_UNAVAILABLE",
  "CLI_TIMEOUT",
  "CLI_RESPONSE_INVALID",
  "CLI_INCOMPATIBLE",
  "PROVIDER_CONFIG_INVALID",
  "PROVIDER_AUTH_REQUIRED",
  "INPUT_LIMIT_EXCEEDED",
  "ATTEMPTS_EXHAUSTED",
  "EXECUTION_OUTCOME_UNKNOWN",
  "SESSION_UNRESUMABLE",
  "BATON_HOP_LIMIT",
] as const;

export const JobErrorCodeSchema = z.enum(JOB_ERROR_CODES);
export type JobErrorCode = z.infer<typeof JobErrorCodeSchema>;

/**
 * 報告系（complete / fail / cancelled）409 理由コード（4種、B1 §3.3）
 */
export const JOB_REPORT_CONFLICT_REASONS = [
  "generation_superseded",
  "already_disposed",
  "cancel_requested",
  "result_mismatch",
] as const;

export const JobReportConflictReasonSchema = z.enum(JOB_REPORT_CONFLICT_REASONS);
export type JobReportConflictReason = z.infer<typeof JobReportConflictReasonSchema>;

/**
 * メッセージ送信者種別（基本設計 §3.4）
 */
export const MESSAGE_SENDER_TYPES = ["user", "ai_member", "system"] as const;
export const MessageSenderTypeSchema = z.enum(MESSAGE_SENDER_TYPES);
export type MessageSenderType = z.infer<typeof MessageSenderTypeSchema>;

/**
 * メッセージ配信・確定状態（基本設計 §3.4）
 */
export const MESSAGE_DELIVERY_STATUSES = ["accepted", "completed", "cancelled", "failed"] as const;
export const MessageDeliveryStatusSchema = z.enum(MESSAGE_DELIVERY_STATUSES);
export type MessageDeliveryStatus = z.infer<typeof MessageDeliveryStatusSchema>;

/**
 * 接続プロバイダ識別子（基本設計 §3.3 / B4 節2 §2.2）
 */
export const PROVIDER_KEYS = ["gemini_agy", "chatgpt_plan", "muse_gadget", "codex_exec"] as const;
export const ProviderKeySchema = z.enum(PROVIDER_KEYS);
export type ProviderKey = z.infer<typeof ProviderKeySchema>;

/**
 * 接続別能力フラグ（8フラグ、基本設計 §3.1・§3.3 / B4 節2 §2.2）
 */
export const ProviderCapabilitiesSchema = z.object({
  supports_model_selection: z.boolean(),
  supports_effort_selection: z.boolean(),
  supports_custom_prompt: z.boolean(),
  supports_usage_reporting: z.boolean(),
  supports_server_session: z.boolean(),
  supports_file_injection: z.boolean(),
  supports_streaming: z.boolean(),
  observed_model_only: z.boolean(),
});
export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

/**
 * 会話スコープ種別（基本設計 §3.4 / B5 §5）
 */
export const CONVERSATION_SCOPE_TYPES = ["main", "project_stream", "thread"] as const;
export const ConversationScopeTypeSchema = z.enum(CONVERSATION_SCOPE_TYPES);
export type ConversationScopeType = z.infer<typeof ConversationScopeTypeSchema>;

/**
 * AI 実行セッション継続状態（基本設計 §3.4）
 */
export const CONTINUITY_STATES = [
  "clean",
  "dirty_uncommitted",
  "expired",
  "unresumable",
  "closed",
] as const;
export const ContinuityStateSchema = z.enum(CONTINUITY_STATES);
export type ContinuityState = z.infer<typeof ContinuityStateSchema>;

/**
 * セッション復帰モード（基本設計 §3.4）
 */
export const SESSION_RECOVERY_MODES = [
  "pending",
  "reuse_provider_session",
  "fresh_initial",
  "fresh_with_history",
  "client_history_replay",
  "unresumable",
] as const;
export const SessionRecoveryModeSchema = z.enum(SESSION_RECOVERY_MODES);
export type SessionRecoveryMode = z.infer<typeof SessionRecoveryModeSchema>;

/**
 * ジョブ再試行ポリシー（基本設計 §2.3・§3.4 / B1 §2）
 */
export const RETRY_POLICIES = ["at_least_once", "manual_review_on_unknown"] as const;
export const RetryPolicySchema = z.enum(RETRY_POLICIES);
export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

/**
 * RPG フレーム帯（B8 §7.3）
 */
export const RPG_FRAME_TIERS = ["bronze", "silver", "gold", "epic"] as const;
export const RpgFrameTierSchema = z.enum(RPG_FRAME_TIERS);
export type RpgFrameTier = z.infer<typeof RpgFrameTierSchema>;

/**
 * EXP イベント種別・対象・参照元（B8 §7.1 / 基本設計 §3.4）
 */
export const EXP_EVENT_TYPES = [
  "job_completed",
  "task_completed",
  "doc_created",
  "handoff",
  "approval_granted",
  "lesson_approved",
] as const;
export const ExpEventTypeSchema = z.enum(EXP_EVENT_TYPES);
export type ExpEventType = z.infer<typeof ExpEventTypeSchema>;

export const EXP_TARGET_TYPES = ["ai_member", "user"] as const;
export const ExpTargetTypeSchema = z.enum(EXP_TARGET_TYPES);
export type ExpTargetType = z.infer<typeof ExpTargetTypeSchema>;

export const EXP_SOURCE_REF_TYPES = ["ai_job", "task", "document", "approval", "lesson"] as const;
export const ExpSourceRefTypeSchema = z.enum(EXP_SOURCE_REF_TYPES);
export type ExpSourceRefType = z.infer<typeof ExpSourceRefTypeSchema>;
