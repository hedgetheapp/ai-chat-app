import { generateUuidV7 } from "@ai-chat-app/shared";
import { appendDeletionTombstones, idbRequestToPromise, type OutboxDb, OutboxDbError } from "./db";
import {
  type CancelResult,
  createInitialMetaRecord,
  type EnqueueResult,
  OUTBOX_META_KEY,
  OUTBOX_STORE_ENTRIES,
  OUTBOX_STORE_META,
  type OutboxBroadcastMessage,
  type OutboxDraftInput,
  type OutboxEntry,
  type OutboxLockStatus,
  type OutboxMetaRecord,
  type OutboxReplaceInput,
  type OutboxRequestPayload,
  type ReplaceResult,
} from "./types";

export interface OutboxRecorderOptions {
  readonly db: OutboxDb;
  readonly getLockStatus: () => OutboxLockStatus;
  readonly now?: () => number;
  readonly getRandomBytes?: (length: number) => Uint8Array;
  readonly requestPersistentStorage?: () => Promise<boolean>;
  readonly onCommitted?: (
    reason: OutboxBroadcastMessage["reason"],
    conversationId: string,
    messageId?: string,
  ) => void;
}

function defaultRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < length; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

async function defaultRequestPersistentStorage(): Promise<boolean> {
  if (
    typeof navigator !== "undefined" &&
    navigator.storage &&
    typeof navigator.storage.persist === "function"
  ) {
    return navigator.storage.persist();
  }
  return false;
}

function isValidMessageInput(input: OutboxReplaceInput): boolean {
  if (!input.content_md || input.content_md.trim().length === 0) {
    return false;
  }
  if (!Array.isArray(input.recipients) || input.recipients.length !== 1) {
    return false;
  }
  const memberId = input.recipients[0]?.member_id;
  if (!memberId || memberId.trim().length === 0) {
    return false;
  }
  return true;
}

function buildFixedRequestPayload(
  messageId: string,
  input: OutboxReplaceInput,
): OutboxRequestPayload {
  const payload: {
    message_id: string;
    content_md: string;
    recipients: readonly [{ readonly member_id: string }];
    job_type?: string;
    target_date?: string;
    cross_reference_project_id?: string;
    quote_message_id?: string | null;
  } = {
    message_id: messageId,
    content_md: input.content_md,
    recipients: [{ member_id: input.recipients[0].member_id }],
  };
  if (input.job_type !== undefined) {
    payload.job_type = input.job_type;
  }
  if (input.target_date !== undefined) {
    payload.target_date = input.target_date;
  }
  if (input.cross_reference_project_id !== undefined) {
    payload.cross_reference_project_id = input.cross_reference_project_id;
  }
  if (input.quote_message_id !== undefined) {
    payload.quote_message_id = input.quote_message_id;
  }
  return payload;
}

/**
 * 記録主体（B3 §2・§3・§7）。
 * 送信操作と同時に UUIDv7 を採番し、要求を固定して IDB トランザクションで queued 保存する。
 * コミット成功後にだけ成功を返し、失敗時は楽観行を作らず呼び出し側に入力を保持させる。
 */
export class OutboxRecorder {
  private readonly db: OutboxDb;
  private readonly getLockStatus: () => OutboxLockStatus;
  private readonly now: () => number;
  private readonly getRandomBytes: (length: number) => Uint8Array;
  private readonly requestPersistentStorage: () => Promise<boolean>;
  private readonly onCommitted?: (
    reason: OutboxBroadcastMessage["reason"],
    conversationId: string,
    messageId?: string,
  ) => void;
  private persistRequested = false;

  constructor(options: OutboxRecorderOptions) {
    this.db = options.db;
    this.getLockStatus = options.getLockStatus;
    this.now = options.now ?? Date.now;
    this.getRandomBytes = options.getRandomBytes ?? defaultRandomBytes;
    this.requestPersistentStorage =
      options.requestPersistentStorage ?? defaultRequestPersistentStorage;
    this.onCommitted = options.onCommitted;
  }

  private generateId(): string {
    return generateUuidV7({
      timestampMs: this.now(),
      randomBytes: this.getRandomBytes(10),
    });
  }

  async enqueue(draft: OutboxDraftInput): Promise<EnqueueResult> {
    if (this.getLockStatus() === "unavailable") {
      return {
        ok: false,
        error: "lock_unavailable",
        message: "Web Locks が利用できないため、送信を受け付けられません",
      };
    }
    const dbStatus = this.db.getStatus();
    if (dbStatus === "version_outdated" || dbStatus === "unavailable") {
      return {
        ok: false,
        error: dbStatus,
        message:
          dbStatus === "version_outdated"
            ? "スキーマ更新によりこのタブでの新規書き込みは停止しています"
            : "IndexedDB を利用できないため送信箱に保存できません",
      };
    }

    if (
      !draft.conversation_id ||
      draft.conversation_id.trim().length === 0 ||
      !isValidMessageInput(draft)
    ) {
      return {
        ok: false,
        error: "invalid_input",
        message: "送信内容または宛先が不正です",
      };
    }

    const messageId = this.generateId();
    const enqueuedAt = this.now();
    const request = buildFixedRequestPayload(messageId, draft);

    try {
      const entry = await this.db.runTransaction(
        [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
        "readwrite",
        async ({ outbox, meta }) => {
          if (!outbox || !meta) {
            throw new OutboxDbError("write_error", "Missing object stores");
          }
          const currentMeta =
            ((await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
              | OutboxMetaRecord
              | undefined) ?? createInitialMetaRecord(enqueuedAt);

          const enqueueSeq = currentMeta.next_enqueue_seq;
          const nextMeta: OutboxMetaRecord = {
            ...currentMeta,
            next_enqueue_seq: enqueueSeq + 1,
          };

          const created: OutboxEntry = {
            message_id: messageId,
            conversation_id: draft.conversation_id,
            request,
            enqueue_seq: enqueueSeq,
            enqueued_at: enqueuedAt,
            state: "queued",
            attempt_count: 0,
            last_attempt_at: null,
            last_error_class: null,
            last_error_code: null,
            last_error_message: null,
            acceptance_unknown: false,
            consecutive_temp_failures: 0,
            temp_failure_started_at: null,
            next_attempt_at: null,
            save_ack: null,
            replaces_message_id: null,
            attempt_auth_generation: null,
            reconcile_failed: false,
          };

          await idbRequestToPromise(meta.put(nextMeta));
          await idbRequestToPromise(outbox.put(created));
          return created;
        },
      );

      // 保存成功後に navigator.storage.persist() をベストエフォートで要求（B3 §6.2）
      if (!this.persistRequested) {
        this.persistRequested = true;
        void this.requestPersistentStorage().catch(() => {});
      }

      this.onCommitted?.("enqueued", entry.conversation_id);
      return { ok: true, entry };
    } catch (err) {
      if (err instanceof OutboxDbError) {
        return {
          ok: false,
          error: err.status,
          message: err.message,
        };
      }
      return {
        ok: false,
        error: "write_error",
        message: err instanceof Error ? err.message : "IndexedDB への保存に失敗しました",
      };
    }
  }

  /**
   * 修正して再送（B3 §7）。
   * 元行が failed_permanent のままであることをトランザクション内で確認し、
   * 元行の除去と新規 queued（新しい UUIDv7、元の enqueue_seq 引継ぎ、replaces_message_id 記録）を一括で行う。
   * 置換は同一会話内に限る。
   */
  async replaceFailed(messageId: string, input: OutboxReplaceInput): Promise<ReplaceResult> {
    if (this.getLockStatus() === "unavailable") {
      return {
        ok: false,
        error: "lock_unavailable",
        message: "Web Locks が利用できないため、修正再送を実行できません",
      };
    }
    const dbStatus = this.db.getStatus();
    if (dbStatus === "version_outdated" || dbStatus === "unavailable") {
      return {
        ok: false,
        error: dbStatus,
        message: "保存領域が利用できないため、修正再送を実行できません",
      };
    }

    // L-01: 元の行に触れる前に enqueue() と同等の入力検証を行う
    if (!isValidMessageInput(input)) {
      return {
        ok: false,
        error: "invalid_input",
        message: "送信内容または宛先が不正です",
      };
    }

    const newMessageId = this.generateId();
    const nowMs = this.now();
    const request = buildFixedRequestPayload(newMessageId, input);

    try {
      let replacedOldMessageId: string | undefined;
      const outcome = await this.db.runTransaction(
        [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
        "readwrite",
        async ({ outbox, meta }): Promise<ReplaceResult> => {
          if (!outbox || !meta) {
            throw new OutboxDbError("write_error", "Missing object stores");
          }
          const existing = (await idbRequestToPromise(outbox.get(messageId))) as
            | OutboxEntry
            | undefined;
          if (!existing) {
            return {
              ok: false,
              error: "not_found",
              message: "対象の送信箱エントリが見つかりません",
            };
          }
          if (existing.state !== "failed_permanent") {
            return {
              ok: false,
              error: "not_failed_permanent",
              message: "修正して再送できるのは failed_permanent の行のみです",
            };
          }

          const replacement: OutboxEntry = {
            message_id: newMessageId,
            conversation_id: existing.conversation_id,
            request,
            enqueue_seq: existing.enqueue_seq,
            enqueued_at: nowMs,
            state: "queued",
            attempt_count: 0,
            last_attempt_at: null,
            last_error_class: null,
            last_error_code: null,
            last_error_message: null,
            acceptance_unknown: false,
            consecutive_temp_failures: 0,
            temp_failure_started_at: null,
            next_attempt_at: null,
            save_ack: null,
            replaces_message_id: existing.message_id,
            attempt_auth_generation: null,
            reconcile_failed: false,
          };

          replacedOldMessageId = existing.message_id;
          await idbRequestToPromise(outbox.delete(existing.message_id));
          await idbRequestToPromise(outbox.put(replacement));
          // Q-04: failed_permanent を観測していない他タブが旧行を「同期中」として残さないよう tombstone を記録する
          await appendDeletionTombstones(
            meta,
            [{ message_id: existing.message_id, reason: "replaced", deleted_at: nowMs }],
            nowMs,
          );
          return { ok: true, entry: replacement };
        },
      );

      if (outcome.ok) {
        this.onCommitted?.("replaced", outcome.entry.conversation_id, replacedOldMessageId);
      }
      return outcome;
    } catch (err) {
      if (err instanceof OutboxDbError) {
        return { ok: false, error: err.status, message: err.message };
      }
      return {
        ok: false,
        error: "write_error",
        message: err instanceof Error ? err.message : "修正再送の保存に失敗しました",
      };
    }
  }

  /**
   * 取り消し（B3 §7）。
   * 試行開始前の queued と failed_permanent のみ対象。
   * 試行開始との競合は IDB トランザクション内の状態確認と更新で排他する。
   * acked の手動破棄は設けない。
   */
  async cancel(messageId: string): Promise<CancelResult> {
    if (this.getLockStatus() === "unavailable") {
      return {
        ok: false,
        error: "lock_unavailable",
        message: "Web Locks が利用できないため、取り消しを実行できません",
      };
    }
    const dbStatus = this.db.getStatus();
    if (dbStatus === "version_outdated" || dbStatus === "unavailable") {
      return {
        ok: false,
        error: dbStatus,
        message: "保存領域が利用できないため、取り消しを実行できません",
      };
    }

    try {
      let deletedConversationId: string | null = null;
      const nowMs = this.now();
      const outcome = await this.db.runTransaction(
        [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
        "readwrite",
        async ({ outbox, meta }): Promise<CancelResult> => {
          if (!outbox || !meta) {
            throw new OutboxDbError("write_error", "Missing object stores");
          }
          const existing = (await idbRequestToPromise(outbox.get(messageId))) as
            | OutboxEntry
            | undefined;
          if (!existing) {
            return {
              ok: false,
              error: "not_found",
              message: "対象の送信箱エントリが見つかりません",
            };
          }

          if (existing.state === "acked") {
            return {
              ok: false,
              error: "not_cancellable",
              message: "受付済み（acked）の行は手動で破棄できません",
            };
          }
          if (existing.state === "sending") {
            return {
              ok: false,
              error: "already_started",
              message: "送信が開始されたため取り消せませんでした",
            };
          }
          if (
            existing.state === "queued" &&
            (existing.attempt_count > 0 || existing.acceptance_unknown)
          ) {
            return {
              ok: false,
              error: "already_started",
              message: "試行開始済みの再試行待ち行は取り消せません",
            };
          }
          if (existing.state === "paused_auth") {
            return {
              ok: false,
              error: "not_cancellable",
              message: "認証停止中の行は取り消せません",
            };
          }

          // 試行開始前の queued または failed_permanent
          deletedConversationId = existing.conversation_id;
          await idbRequestToPromise(outbox.delete(existing.message_id));
          await appendDeletionTombstones(
            meta,
            [{ message_id: existing.message_id, reason: "cancelled", deleted_at: nowMs }],
            nowMs,
          );
          return { ok: true, message_id: existing.message_id };
        },
      );

      if (outcome.ok && deletedConversationId !== null) {
        this.onCommitted?.("cancelled", deletedConversationId, outcome.message_id);
      }
      return outcome;
    } catch (err) {
      if (err instanceof OutboxDbError) {
        return { ok: false, error: err.status, message: err.message };
      }
      return {
        ok: false,
        error: "write_error",
        message: err instanceof Error ? err.message : "取り消しの保存に失敗しました",
      };
    }
  }
}
