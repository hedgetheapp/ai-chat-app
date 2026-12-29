import type {
  ConversationScopeType,
  JobStatus,
  MessageDeliveryStatus,
  MessageSenderType,
} from "@ai-chat-app/shared";
import type { MemberThemeColor } from "../components/member/member-theme-color";
import type { ConfirmedMessage } from "../lib/outbox";

/** Only finite public facts. No freely supplied summary or identifier is a proof of publication. */
export interface PublicThreadFields {
  readonly thread_kind?: "orchestration" | "discussion";
  readonly public_status?: "running" | "waiting_approval" | "completed";
  readonly baton_limit_state?: "near" | "reached";
  readonly public_stages?: readonly PublicStage[];
}
export interface ConversationDetail extends PublicThreadFields {
  readonly id: string;
  readonly scope_type: ConversationScopeType;
  readonly project_id: string | null;
  readonly parent_conversation_id: string | null;
  readonly root_message_id: string | null;
  readonly title: string;
  readonly reply_count: number;
  readonly last_server_seq: number;
  readonly last_turn_seq: number;
  readonly last_message_at: string | null;
  readonly is_archived: 0 | 1;
  readonly created_at: string;
  readonly updated_at: string;
  readonly project_status: "active" | "archived" | null;
  readonly project_is_archived: boolean;
}

export type BatonSourceType = "user_instruction" | "user_approval" | "ai_handoff" | "routine";

export interface SyncJobSnapshot {
  readonly job_id: string;
  readonly message_id: string;
  readonly turn_seq: number;
  readonly status: JobStatus;
  readonly cancel_requested: boolean;
  readonly baton_source_type: BatonSourceType;
  readonly baton_source_member_id: string | null;
  readonly baton_source_job_id: string | null;
  readonly result_message_id: string | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly started_at: string | null;
  readonly ended_at: string | null;
  readonly updated_at: string;
  /** ライブ進捗（job_live_progress の最新行）。旧 Worker では欠落しうるため任意。 */
  readonly live_phase?: string | null;
  readonly live_summary?: string | null;
  /** ライブ進捗の世代・連番とジョブの現在世代。旧 Worker では欠落しうるため任意。 */
  readonly live_generation?: number | null;
  readonly live_seq?: number | null;
  readonly job_generation?: number | null;
  /** Optional audience-safe, upstream-published facts, never inferred from private data. */
  readonly public_work_steps?: readonly PublicMilestone[];
  readonly public_phase?: PublicMilestone;
  readonly public_step_number?: number;
  /** 実行席（そのジョブを担当するメンバー）。旧 Worker では欠落しうるため任意。 */
  readonly target_member_id?: string | null;
}

export interface SyncSummary {
  readonly needs_attention: boolean;
  readonly auto_progressing: boolean;
}

export interface ThreadReplyCountEntry extends PublicThreadFields {
  readonly conversation_id: string;
  readonly root_message_id: string | null;
  readonly reply_count: number;
}

export type PublicMilestone =
  | "received"
  | "assigned"
  | "work_started"
  | "candidate_saved"
  | "checks_started"
  | "checks_finished"
  | "result_published";

export interface PublicStage {
  readonly member_id: string;
  readonly fact?: PublicMilestone;
  readonly state: "running" | "waiting_approval" | "completed";
  readonly duration_sec: number | null;
}

export interface ConversationSyncResponse {
  readonly conversation_id: string;
  readonly boundary_seq: number;
  readonly applied_last_seq: number | null;
  readonly has_more: boolean;
  readonly reset_required: boolean;
  readonly b9_revision?: number;
  readonly messages: readonly ConfirmedMessage[];
  readonly job_snapshot: readonly SyncJobSnapshot[];
  readonly summary: SyncSummary;
  readonly thread_reply_counts: readonly ThreadReplyCountEntry[];
}

export interface ThreadReplyListItem {
  readonly id: string;
  readonly conversation_id: string;
  readonly project_id: string | null;
  readonly server_seq: number;
  readonly turn_seq: number;
  readonly sender_type: MessageSenderType;
  readonly sender_member_id: string | null;
  readonly content_md: string;
  readonly delivery_status: MessageDeliveryStatus;
  readonly job_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly thread_title: string;
  readonly thread_is_archived: 0 | 1;
  readonly root_message_id: string | null;
}

export interface ThreadRepliesPageResponse {
  readonly project_id: string;
  readonly items: readonly ThreadReplyListItem[];
  readonly boundary_token: string;
  readonly next_cursor: string | null;
  readonly has_more: boolean;
}

export interface ConversationMember {
  readonly id: string;
  readonly name: string;
  readonly role_title: string;
  readonly icon_preset_id: string | null;
  readonly theme_color?: MemberThemeColor | null;
  readonly is_archived: boolean;
}

export interface ProjectMemberAssignment {
  readonly id: string;
  readonly project_id: string;
  readonly member_id: string;
  readonly is_active: boolean;
  readonly member: ConversationMember;
}

export interface SystemStatusNoticePayload {
  readonly type: "job_state";
  readonly job_id: string;
  readonly status: JobStatus | string;
  readonly error_code: string | null;
  readonly error_message: string | null;
}

export interface ConfirmedExpandedThreadEntry {
  readonly verifiedParent?: boolean;
  readonly threadConversationId: string;
  readonly rootMessageId: string;
  readonly title: string;
  readonly isArchived: boolean;
}

export interface PendingExpandedThreadEntry {
  readonly verifiedParent?: false;
  readonly threadConversationId: null;
  readonly rootMessageId: string;
  readonly title: string;
  readonly isArchived: false;
  readonly pendingSessionId?: string;
}

export type ExpandedThreadEntry = ConfirmedExpandedThreadEntry | PendingExpandedThreadEntry;

export interface ComposerDraftState {
  readonly quote?: {
    readonly messageId: string;
    readonly authorName: string;
    readonly excerpt: string;
    readonly memberColor: string | null;
  } | null;
  readonly content: string;
  readonly recipientMemberIds: readonly string[]; // explicit snapshot; never dynamic fan-out
  readonly saveError: string | null;
  readonly saveOutcomeUnknown?: boolean;
}

export interface PendingSendRecoveryRecord {
  readonly id: string;
  readonly generation: number;
  readonly parentConversationId: string;
  readonly rootMessageId: string;
  readonly pendingSessionId: string;
  readonly threadConversationId: string | null;
  readonly threadTitle: string | null;
  readonly threadIsArchived: boolean;
  readonly content: string;
  readonly recipientMemberIds: readonly string[];
  readonly quote?: NonNullable<ComposerDraftState["quote"]>;
  readonly reason: string;
  readonly createdAt: number;
  readonly resumedAt: number | null;
}

export interface ConversationViewState {
  readonly followTail: boolean;
  readonly anchorMessageId: string | null;
  readonly anchorOffsetPx: number;
  readonly expandedThreads: Readonly<Record<string, ExpandedThreadEntry>>;
  readonly composerDraft: ComposerDraftState;
}

export type ProjectViewTab = "conversation" | "board" | "replies" | "documents" | "members";

export interface ProjectWorkspaceState {
  readonly activeTab: ProjectViewTab;
  readonly lastOperatedPane: "conversation" | "board";
  readonly conversationPaneWidthPx: number | null;
  readonly boardScrollLeft: number;
  readonly boardScrollTop: number;
}

export interface CompletedJobNotice {
  readonly jobId: string;
  readonly messageId: string;
  readonly resultMessageId: string | null;
  readonly conversationId: string;
  readonly detectedAt: number;
}

export interface LandingRequest {
  readonly messageId: string;
  /** S11 から遷移した場合など、対象メッセージが属するスレッド会話 ID が既知のとき指定 */
  readonly targetConversationId?: string;
  readonly purpose?: "409" | "403" | "acked";
  readonly threadDetail?: ConversationDetail;
  readonly archivedHint?: boolean;
  readonly titleHint?: string;
  readonly threadConversationId?: string;
  readonly rootMessageId?: string;
}
