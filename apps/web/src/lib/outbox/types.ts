export const OUTBOX_DB_NAME = "ai_chat_app_outbox";
export const OUTBOX_DB_VERSION = 1;
export const OUTBOX_STORE_ENTRIES = "outbox";
export const OUTBOX_STORE_META = "meta";
export const OUTBOX_META_KEY = "state";
export const OUTBOX_TOMBSTONES_KEY = "tombstones";
export const OUTBOX_LOCK_NAME = "ai_chat_app_outbox_sender";
export const OUTBOX_CHANNEL_NAME = "ai_chat_app_outbox_events";

export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
export const DEFAULT_IDB_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_PROLONGED_FAILURE_THRESHOLD_MS = 10 * 60 * 1000;
export const DEFAULT_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_BACKOFF_MAX_MS = 30_000;
export const DEFAULT_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_TOMBSTONE_MAX_ENTRIES = 200;

export type OutboxDeletionReason = "cancelled" | "acked_reconciled" | "replaced";

export type OutboxReconcileOutcome = "succeeded" | "progressed" | "temp_failure" | "aborted";

export type ConversationSyncStatus = "completed" | "page_limit_incomplete" | "failed" | "aborted";

export interface ConversationSyncResult {
  readonly status: ConversationSyncStatus;
  readonly reachedSeq: number;
}

export interface OutboxDeletionTombstone {
  readonly message_id: string;
  readonly reason: OutboxDeletionReason;
  readonly deleted_at: number;
}

export interface OutboxTombstonesRecord {
  readonly key: typeof OUTBOX_TOMBSTONES_KEY;
  readonly entries: readonly OutboxDeletionTombstone[];
}

export type OutboxEntryState = "queued" | "sending" | "paused_auth" | "failed_permanent" | "acked";

export type OutboxErrorClass =
  | "network"
  | "timeout"
  | "invalid_ack"
  | "leader_takeover"
  | "http_5xx"
  | "http_429"
  | "http_401"
  | "http_403"
  | "http_400"
  | "http_422"
  | "http_409"
  | "http_4xx_other";

export interface OutboxRecipient {
  readonly member_id: string;
}

export interface OutboxRequestPayload {
  readonly message_id: string;
  readonly content_md: string;
  readonly recipients: readonly [OutboxRecipient];
  readonly job_type?: string;
  readonly target_date?: string;
  readonly cross_reference_project_id?: string;
  readonly quote_message_id?: string | null;
}

export interface OutboxDraftInput {
  readonly conversation_id: string;
  readonly content_md: string;
  readonly recipients: readonly [OutboxRecipient];
  readonly job_type?: string;
  readonly target_date?: string;
  readonly cross_reference_project_id?: string;
  readonly quote_message_id?: string | null;
}

export interface OutboxReplaceInput {
  readonly content_md: string;
  readonly recipients: readonly [OutboxRecipient];
  readonly job_type?: string;
  readonly target_date?: string;
  readonly cross_reference_project_id?: string;
  readonly quote_message_id?: string | null;
}

export interface OutboxSaveAck {
  readonly ack: true;
  readonly message_id: string;
  readonly job_ids: readonly string[];
  readonly server_seq: number;
  readonly turn_seq: number;
}

export interface OutboxEntry {
  readonly message_id: string;
  readonly conversation_id: string;
  readonly request: OutboxRequestPayload;
  readonly enqueue_seq: number;
  readonly enqueued_at: number;
  readonly state: OutboxEntryState;
  readonly attempt_count: number;
  readonly last_attempt_at: number | null;
  readonly last_error_class: OutboxErrorClass | null;
  readonly last_error_code: string | null;
  readonly last_error_message: string | null;
  readonly acceptance_unknown: boolean;
  readonly consecutive_temp_failures: number;
  readonly temp_failure_started_at: number | null;
  readonly next_attempt_at: number | null;
  readonly save_ack: OutboxSaveAck | null;
  readonly replaces_message_id: string | null;
  readonly attempt_auth_generation: number | null;
  readonly reconcile_failed: boolean;
}

export interface OutboxMetaRecord {
  readonly key: typeof OUTBOX_META_KEY;
  readonly next_enqueue_seq: number;
  readonly auth_paused: boolean;
  readonly auth_generation: number;
  readonly logged_out: boolean;
  readonly rate_limit_until: number | null;
  readonly prolonged_failure_paused: boolean;
  readonly prolonged_failure_paused_at: number | null;
  readonly prolonged_failure_entry_id: string | null;
  readonly schema_version: number;
  readonly initialized_at: number;
  readonly storage_evicted?: boolean;
}

export type OutboxStorageStatus =
  | "ready"
  | "unavailable"
  | "quota_exceeded"
  | "read_error"
  | "write_error"
  | "version_outdated"
  | "upgrade_blocked"
  | "migration_failed"
  | "storage_evicted";

export type OutboxLockStatus = "available" | "unavailable";

export interface OutboxSnapshot {
  readonly entries: readonly OutboxEntry[];
  readonly meta: OutboxMetaRecord | null;
  readonly deletionTombstones?: readonly OutboxDeletionTombstone[];
  readonly storageStatus: OutboxStorageStatus;
  readonly lockStatus: OutboxLockStatus;
  readonly isLeader: boolean;
  readonly readOnly: boolean;
  readonly pendingAckCommitCount: number;
  readonly snapshotSeq: number;
  readonly updatedAt: number;
}

export type PendingCountState =
  | { readonly available: true; readonly count: number }
  | { readonly available: false; readonly reason: OutboxStorageStatus };

export interface OutboxBroadcastMessage {
  readonly type: "outbox_changed";
  readonly reason:
    | "enqueued"
    | "state_changed"
    | "reconciled"
    | "replaced"
    | "cancelled"
    | "auth_resumed"
    | "logged_out"
    | "manual_resumed"
    | "meta_changed";
  readonly sender_tab_id: string;
  readonly conversation_id?: string;
  readonly message_id?: string;
  readonly timestamp: number;
}

export interface OutboxHttpResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string | undefined>> | Headers;
  readonly body?: unknown;
}

export interface OutboxTransport {
  sendMessage(
    conversationId: string,
    payload: OutboxRequestPayload,
    options: { readonly signal: AbortSignal },
  ): Promise<OutboxHttpResponse>;
}

export type ConfirmedSenderType = "user" | "ai_member" | "system";
export type ConfirmedDeliveryStatus = "accepted" | "completed" | "cancelled" | "failed";

/** 完了後に保存される公開ステップ（思考表示）。Worker の保存形と一致させる。 */
export interface PublicStepItem {
  readonly kind: "thought" | "summary";
  readonly text: string;
}

export interface PublicStepsForm {
  readonly v: 1;
  readonly items: readonly PublicStepItem[];
  readonly truncated: boolean;
}

export interface ConfirmedMessage {
  readonly id: string;
  readonly conversation_id: string;
  readonly project_id: string | null;
  readonly server_seq: number;
  readonly turn_seq: number;
  readonly sender_type: ConfirmedSenderType;
  readonly sender_member_id: string | null;
  readonly content_md: string;
  readonly delivery_status: ConfirmedDeliveryStatus;
  readonly job_id: string | null;
  readonly structured_actions_json?: string | null;
  readonly quote_message_id?: string | null;
  /** 保存済みステップがある発言だけに付く（無い場合は欠落または null）。 */
  readonly public_steps?: PublicStepsForm | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ConfirmedDiffResult {
  readonly conversation_id: string;
  readonly boundary_seq: number;
  readonly applied_last_seq: number | null;
  readonly has_more: boolean;
  readonly reset_required: boolean;
  readonly messages: readonly ConfirmedMessage[];
}

export interface OutboxSyncRequestOptions {
  readonly signal?: AbortSignal;
}

export interface OutboxSyncClient {
  fetchMessagesAfter(
    conversationId: string,
    afterSeq: number,
    options?: OutboxSyncRequestOptions,
  ): Promise<ConfirmedDiffResult>;
  fetchMessageById?(
    conversationId: string,
    messageId: string,
    options?: OutboxSyncRequestOptions,
  ): Promise<ConfirmedMessage | null>;
}

export type DisplayRowCategory = "normal" | "partial_cancelled" | "system_status_notice";

export type ConversationDisplayRow =
  | {
      readonly kind: "confirmed";
      readonly message_id: string;
      readonly server_seq: number;
      readonly message: ConfirmedMessage;
      readonly display_category: DisplayRowCategory;
      readonly has_body: boolean;
      readonly local_outbox: OutboxEntry | null;
    }
  | {
      readonly kind: "local";
      readonly message_id: string;
      readonly enqueue_seq: number;
      readonly entry: OutboxEntry;
      readonly is_conflict_separate: boolean;
      readonly syncing_after_remote_delete: boolean;
    }
  | {
      // ack 済みの本人発言の表示専用。実確定の証拠（ConfirmedMessage）は持たない。
      readonly kind: "provisional";
      readonly message_id: string;
      readonly server_seq: number;
      readonly entry: OutboxEntry;
      readonly syncing_after_remote_delete: boolean;
    };

export interface ConversationDisplayState {
  readonly conversation_id: string;
  readonly cursor_seq: number;
  readonly rows: readonly ConversationDisplayRow[];
  readonly last_sync_error: string | null;
}

export type EnqueueResult =
  | { readonly ok: true; readonly entry: OutboxEntry }
  | {
      readonly ok: false;
      readonly error: OutboxStorageStatus | "lock_unavailable" | "invalid_input";
      readonly message: string;
    };

export type ReplaceResult =
  | { readonly ok: true; readonly entry: OutboxEntry }
  | {
      readonly ok: false;
      readonly error:
        | "not_found"
        | "not_failed_permanent"
        | "lock_unavailable"
        | "invalid_input"
        | OutboxStorageStatus;
      readonly message: string;
    };

export type CancelResult =
  | { readonly ok: true; readonly message_id: string }
  | {
      readonly ok: false;
      readonly error:
        | "not_found"
        | "already_started"
        | "not_cancellable"
        | "lock_unavailable"
        | OutboxStorageStatus;
      readonly message: string;
    };

export function isValidSaveAck(raw: unknown, expectedMessageId: string): raw is OutboxSaveAck {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.ack !== true) return false;
  if (obj.message_id !== expectedMessageId) return false;
  if (!Array.isArray(obj.job_ids)) return false;
  for (const jobId of obj.job_ids) {
    if (typeof jobId !== "string" || jobId.length === 0) return false;
  }
  if (
    typeof obj.server_seq !== "number" ||
    !Number.isSafeInteger(obj.server_seq) ||
    obj.server_seq < 1
  ) {
    return false;
  }
  if (typeof obj.turn_seq !== "number" || !Number.isSafeInteger(obj.turn_seq) || obj.turn_seq < 1) {
    return false;
  }
  return true;
}

export function createInitialMetaRecord(
  now: number,
  version = OUTBOX_DB_VERSION,
): OutboxMetaRecord {
  return {
    key: OUTBOX_META_KEY,
    next_enqueue_seq: 1,
    auth_paused: false,
    auth_generation: 1,
    logged_out: false,
    rate_limit_until: null,
    prolonged_failure_paused: false,
    prolonged_failure_paused_at: null,
    prolonged_failure_entry_id: null,
    schema_version: version,
    initialized_at: now,
    storage_evicted: false,
  };
}

export function computeBackoffMs(
  consecutiveTempFailures: number,
  baseMs = DEFAULT_BACKOFF_BASE_MS,
  maxMs = DEFAULT_BACKOFF_MAX_MS,
): number {
  const n = Math.max(1, Math.floor(consecutiveTempFailures));
  const exp = Math.min(n - 1, 20);
  return Math.min(maxMs, baseMs * 2 ** exp);
}

export function isPendingOutboxState(state: OutboxEntryState): boolean {
  return (
    state === "queued" ||
    state === "sending" ||
    state === "paused_auth" ||
    state === "failed_permanent"
  );
}
