import { appendDeletionTombstones, idbRequestToPromise, OutboxDb, OutboxDbError } from "./db";
import { OutboxDisplayModel } from "./display";
import { createWebLockManager, type OutboxLockManager } from "./locks";
import { OutboxRecorder } from "./recorder";
import { type OnlineSource, OutboxSender, type VisibilitySource } from "./sender";
import {
  type CancelResult,
  type ConfirmedDiffResult,
  type ConfirmedMessage,
  type ConversationDisplayState,
  createInitialMetaRecord,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_IDB_POLL_INTERVAL_MS,
  DEFAULT_PROLONGED_FAILURE_THRESHOLD_MS,
  type EnqueueResult,
  OUTBOX_CHANNEL_NAME,
  OUTBOX_DB_NAME,
  OUTBOX_DB_VERSION,
  OUTBOX_LOCK_NAME,
  OUTBOX_META_KEY,
  OUTBOX_STORE_ENTRIES,
  OUTBOX_STORE_META,
  type OutboxBroadcastMessage,
  type OutboxDraftInput,
  type OutboxEntry,
  type OutboxLockStatus,
  type OutboxMetaRecord,
  type OutboxReconcileOutcome,
  type OutboxReplaceInput,
  type OutboxSnapshot,
  type OutboxStorageStatus,
  type OutboxSyncClient,
  type OutboxTransport,
  type PendingCountState,
  type ReplaceResult,
} from "./types";

export interface OutboxBroadcastChannelLike {
  postMessage(message: OutboxBroadcastMessage): void;
  addMessageListener(listener: (message: OutboxBroadcastMessage) => void): () => void;
  close(): void;
}

export function createBrowserBroadcastChannel(
  channelName = OUTBOX_CHANNEL_NAME,
): OutboxBroadcastChannelLike | null {
  if (typeof BroadcastChannel === "undefined") {
    return null;
  }
  try {
    const channel = new BroadcastChannel(channelName);
    return {
      postMessage(message) {
        channel.postMessage(message);
      },
      addMessageListener(listener) {
        const handler = (event: MessageEvent) => {
          const data = event.data as OutboxBroadcastMessage | undefined;
          if (data && data.type === "outbox_changed") {
            listener(data);
          }
        };
        channel.addEventListener("message", handler);
        return () => channel.removeEventListener("message", handler);
      },
      close() {
        channel.close();
      },
    };
  } catch {
    return null;
  }
}

/**
 * テスト用の共有メモリ BroadcastChannel 実装。
 * notifyEnabled = false にすると通知喪失を模擬できる。
 */
export class InMemoryBroadcastBus {
  private readonly subscribers = new Set<(message: OutboxBroadcastMessage) => void>();
  readonly postedMessages: OutboxBroadcastMessage[] = [];
  notifyEnabled = true;

  createChannel(): OutboxBroadcastChannelLike {
    const localListeners = new Set<(message: OutboxBroadcastMessage) => void>();
    const dispatch = (msg: OutboxBroadcastMessage) => {
      for (const listener of localListeners) {
        listener(msg);
      }
    };
    this.subscribers.add(dispatch);

    return {
      postMessage: (message) => {
        this.postedMessages.push(message);
        if (!this.notifyEnabled) return;
        for (const sub of this.subscribers) {
          if (sub !== dispatch) {
            sub(message);
          }
        }
      },
      addMessageListener: (listener) => {
        localListeners.add(listener);
        return () => {
          localListeners.delete(listener);
        };
      },
      close: () => {
        localListeners.clear();
        this.subscribers.delete(dispatch);
      },
    };
  }
}

export interface OutboxEngineOptions {
  readonly transport: OutboxTransport;
  readonly syncClient?: OutboxSyncClient;
  readonly dbName?: string;
  readonly dbVersion?: number;
  readonly indexedDB?: IDBFactory | null;
  readonly lockManager?: OutboxLockManager;
  readonly lockName?: string;
  readonly broadcastChannel?: OutboxBroadcastChannelLike | null;
  readonly channelName?: string;
  readonly tabId?: string;
  readonly now?: () => number;
  readonly getRandomBytes?: (length: number) => Uint8Array;
  readonly requestPersistentStorage?: () => Promise<boolean>;
  readonly httpTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly prolongedFailureThresholdMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly visibilitySource?: VisibilitySource;
  readonly onlineSource?: OnlineSource;
  readonly onUpgrade?: (
    db: IDBDatabase,
    tx: IDBTransaction,
    oldVersion: number,
    newVersion: number | null,
  ) => void;
}

/**
 * Outbox エンジン（3主体の統合・外部 API）。
 * - 記録主体（OutboxRecorder）
 * - 送信主体（OutboxSender）
 * - 表示主体（OutboxDisplayModel）
 * をタブ単位で起動・停止し、複数タブ間の調停と状態同期を行う。
 */
export class OutboxEngine {
  readonly tabId: string;
  readonly db: OutboxDb;
  readonly display: OutboxDisplayModel;
  private readonly lockManager: OutboxLockManager;
  private readonly recorder: OutboxRecorder;
  private readonly sender: OutboxSender;
  private readonly syncClient?: OutboxSyncClient;
  private readonly channel: OutboxBroadcastChannelLike | null;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly visibilitySource?: VisibilitySource;
  private readonly onlineSource?: OnlineSource;

  private started = false;
  private stopped = false;
  private snapshotSeq = 0;
  private isLeader = false;
  private pendingAckCommitCount = 0;
  private storageStatus: OutboxStorageStatus = "ready";
  private readonly lockStatus: OutboxLockStatus;
  private displayPollTimer: ReturnType<typeof setInterval> | null = null;
  private unsubChannel: (() => void) | null = null;
  private unsubVisibility: (() => void) | null = null;
  private unsubOnline: (() => void) | null = null;
  private refreshChain: Promise<void> = Promise.resolve();

  constructor(options: OutboxEngineOptions) {
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_IDB_POLL_INTERVAL_MS;
    this.tabId = options.tabId ?? `tab-${Math.random().toString(36).slice(2, 10)}`;
    this.syncClient = options.syncClient;
    this.lockManager = options.lockManager ?? createWebLockManager();
    this.lockStatus = this.lockManager.isAvailable ? "available" : "unavailable";
    this.visibilitySource = options.visibilitySource;
    this.onlineSource = options.onlineSource;
    this.channel =
      options.broadcastChannel !== undefined
        ? options.broadcastChannel
        : createBrowserBroadcastChannel(options.channelName ?? OUTBOX_CHANNEL_NAME);

    this.db = new OutboxDb({
      dbName: options.dbName ?? OUTBOX_DB_NAME,
      version: options.dbVersion ?? OUTBOX_DB_VERSION,
      indexedDB: options.indexedDB,
      now: this.now,
      onUpgrade: options.onUpgrade,
      onStatusChange: (status) => {
        this.storageStatus = status;
        this.emitCurrentStatusOnly();
      },
      onVersionChange: () => {
        this.storageStatus = "version_outdated";
        this.sender.haltForOutdatedVersion();
        this.emitCurrentStatusOnly();
      },
      onBlocked: () => {
        this.storageStatus = "upgrade_blocked";
        this.emitCurrentStatusOnly();
      },
    });
    this.storageStatus = this.db.getStatus();

    const initialSnapshot: OutboxSnapshot = {
      entries: [],
      meta: null,
      storageStatus: this.storageStatus,
      lockStatus: this.lockStatus,
      isLeader: false,
      readOnly: this.isReadOnly(),
      pendingAckCommitCount: 0,
      snapshotSeq: 0,
      updatedAt: this.now(),
    };
    this.display = new OutboxDisplayModel(initialSnapshot, this.syncClient);

    this.recorder = new OutboxRecorder({
      db: this.db,
      getLockStatus: () => this.lockStatus,
      now: this.now,
      getRandomBytes: options.getRandomBytes,
      requestPersistentStorage: options.requestPersistentStorage,
      onCommitted: (reason, conversationId, messageId) => {
        if (reason === "cancelled" && messageId) {
          this.display.markExplicitlyCancelled(messageId);
        }
        this.broadcastChange(reason, conversationId, messageId);
        void this.refreshSnapshot();
        this.sender.wake();
      },
    });

    this.sender = new OutboxSender({
      db: this.db,
      lockManager: this.lockManager,
      transport: options.transport,
      lockName: options.lockName ?? OUTBOX_LOCK_NAME,
      httpTimeoutMs: options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
      pollIntervalMs: this.pollIntervalMs,
      prolongedFailureThresholdMs:
        options.prolongedFailureThresholdMs ?? DEFAULT_PROLONGED_FAILURE_THRESHOLD_MS,
      backoffBaseMs: options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
      backoffMaxMs: options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS,
      now: this.now,
      visibilitySource: options.visibilitySource,
      onlineSource: options.onlineSource,
      onLeaderChange: (isLeader) => {
        this.isLeader = isLeader;
        this.emitCurrentStatusOnly();
      },
      onPendingAckCommitCountChange: (count) => {
        this.pendingAckCommitCount = count;
        this.emitCurrentStatusOnly();
      },
      onCommitted: (reason, conversationId) => {
        this.broadcastChange(reason, conversationId);
        void this.refreshSnapshot();
      },
      onReconcileAcked: (ackedEntries, signal) => this.reconcileAckedEntries(ackedEntries, signal),
    });
  }

  isReadOnly(): boolean {
    return (
      this.lockStatus === "unavailable" ||
      this.storageStatus === "version_outdated" ||
      this.storageStatus === "unavailable"
    );
  }

  /**
   * 閲覧専用（Web Locks 不可・スキーマ旧版・IDB 不可）の共通更新ガード（I-07）。
   */
  private canMutate(): boolean {
    return !this.isReadOnly() && !this.db.isOutdated();
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;

    if (this.channel) {
      this.unsubChannel = this.channel.addMessageListener((msg) => {
        if (msg.sender_tab_id === this.tabId) return;
        if (msg.reason === "cancelled" && msg.message_id) {
          this.display.markExplicitlyCancelled(msg.message_id);
        }
        void this.refreshSnapshot();
        this.sender.wake();
      });
    }

    if (this.visibilitySource) {
      this.unsubVisibility = this.visibilitySource.addVisibilityListener(() => {
        if (this.visibilitySource?.visibilityState === "visible") {
          void this.refreshSnapshot();
        }
      });
    } else if (typeof document !== "undefined") {
      const onVis = () => {
        if (document.visibilityState === "visible") {
          void this.refreshSnapshot();
        }
      };
      document.addEventListener("visibilitychange", onVis);
      this.unsubVisibility = () => document.removeEventListener("visibilitychange", onVis);
    }

    if (this.onlineSource) {
      this.unsubOnline = this.onlineSource.addOnlineListener(() => {
        void this.refreshSnapshot();
      });
    } else if (typeof window !== "undefined") {
      const onOnline = () => {
        void this.refreshSnapshot();
      };
      window.addEventListener("online", onOnline);
      this.unsubOnline = () => window.removeEventListener("online", onOnline);
    }

    await this.refreshSnapshot();

    // 表示タブの定期スナップショット読み直し（通知喪失対策・B3 §4）
    this.displayPollTimer = setInterval(() => {
      if (!this.stopped && !this.db.isOutdated()) {
        void this.refreshSnapshot();
      }
    }, this.pollIntervalMs);

    this.sender.start();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.displayPollTimer !== null) {
      clearInterval(this.displayPollTimer);
      this.displayPollTimer = null;
    }
    this.unsubChannel?.();
    this.unsubChannel = null;
    this.unsubVisibility?.();
    this.unsubVisibility = null;
    this.unsubOnline?.();
    this.unsubOnline = null;
    this.sender.stop();
    this.channel?.close();
    this.db.close();
  }

  getSnapshot(): OutboxSnapshot {
    return this.display.getSnapshot();
  }

  getPendingCount(): PendingCountState {
    return this.display.getPendingCount();
  }

  getConversationDisplay(conversationId: string): ConversationDisplayState {
    return this.display.getConversationDisplay(conversationId);
  }

  subscribeSnapshot(listener: (snapshot: OutboxSnapshot) => void): () => void {
    return this.display.subscribeSnapshot(listener);
  }

  subscribePendingCount(listener: (state: PendingCountState) => void): () => void {
    return this.display.subscribePendingCount(listener);
  }

  subscribeConversation(
    conversationId: string,
    listener: (state: ConversationDisplayState) => void,
  ): () => void {
    return this.display.subscribeConversation(conversationId, listener);
  }

  async enqueue(draft: OutboxDraftInput): Promise<EnqueueResult> {
    return this.recorder.enqueue(draft);
  }

  async replaceFailed(messageId: string, input: OutboxReplaceInput): Promise<ReplaceResult> {
    return this.recorder.replaceFailed(messageId, input);
  }

  async cancel(messageId: string): Promise<CancelResult> {
    // 取り消し済みの印は recorder.cancel() のトランザクション成功後（onCommitted）にだけ付ける（I-03）
    return this.recorder.cancel(messageId);
  }

  /**
   * 再ログイン成功通知（B3 §8）。
   * 認証世代を進め、共有の認証停止とログアウト停止を解除し、paused_auth を同一トランザクションで queued に戻す。
   * 長期障害一時停止や 429 停止期限は越えない（仕上げ §1 停止合成規則）。
   */
  async notifyReloginSuccess(): Promise<boolean> {
    if (!this.canMutate()) return false;
    try {
      await this.db.runTransaction(
        [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
        "readwrite",
        async ({ outbox, meta }) => {
          if (!outbox || !meta) {
            throw new OutboxDbError("write_error", "Missing object stores");
          }
          const nowMs = this.now();
          const currentMeta =
            ((await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
              | OutboxMetaRecord
              | undefined) ?? createInitialMetaRecord(nowMs);

          const nextMeta: OutboxMetaRecord = {
            ...currentMeta,
            auth_paused: false,
            logged_out: false,
            auth_generation: currentMeta.auth_generation + 1,
          };
          await idbRequestToPromise(meta.put(nextMeta));

          const entries = (await idbRequestToPromise(outbox.getAll())) as OutboxEntry[];
          for (const entry of entries) {
            if (entry.state === "paused_auth") {
              await idbRequestToPromise(
                outbox.put({
                  ...entry,
                  state: "queued",
                  next_attempt_at: null,
                  attempt_auth_generation: null,
                }),
              );
            }
          }
        },
      );
      this.broadcastChange("auth_resumed");
      await this.refreshSnapshot();
      this.sender.wake();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * ログアウト通知（設計判断 §2）。
   * 未達エントリは IDB に保持したまま送信だけを止める。
   */
  async notifyLogout(): Promise<boolean> {
    if (!this.canMutate()) return false;
    try {
      await this.db.runTransaction([OUTBOX_STORE_META], "readwrite", async ({ meta }) => {
        if (!meta) throw new OutboxDbError("write_error", "Missing meta store");
        const nowMs = this.now();
        const currentMeta =
          ((await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
            | OutboxMetaRecord
            | undefined) ?? createInitialMetaRecord(nowMs);
        await idbRequestToPromise(meta.put({ ...currentMeta, logged_out: true }));
      });
      this.broadcastChange("logged_out");
      await this.refreshSnapshot();
      this.sender.wake();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 長期障害の一時停止を手動で再開する（B3 §12・設計判断 §2）。
   * 停止と失敗継続記録を解除する（認証停止や 429 期限は越えない）。
   */
  async resumeProlongedFailure(): Promise<boolean> {
    if (!this.canMutate()) return false;
    try {
      await this.db.runTransaction(
        [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
        "readwrite",
        async ({ outbox, meta }) => {
          if (!outbox || !meta) {
            throw new OutboxDbError("write_error", "Missing object stores");
          }
          const nowMs = this.now();
          const currentMeta =
            ((await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
              | OutboxMetaRecord
              | undefined) ?? createInitialMetaRecord(nowMs);
          await idbRequestToPromise(
            meta.put({
              ...currentMeta,
              prolonged_failure_paused: false,
              prolonged_failure_paused_at: null,
              prolonged_failure_entry_id: null,
            }),
          );

          const entries = (await idbRequestToPromise(outbox.getAll())) as OutboxEntry[];
          for (const entry of entries) {
            if (entry.state === "queued") {
              await idbRequestToPromise(
                outbox.put({
                  ...entry,
                  consecutive_temp_failures: 0,
                  temp_failure_started_at: null,
                  next_attempt_at:
                    entry.last_error_class === "http_429" ? entry.next_attempt_at : null,
                }),
              );
            }
          }
        },
      );
      this.broadcastChange("manual_resumed");
      await this.refreshSnapshot();
      this.sender.wake();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * IDB 障害からの手動再試行トリガ（B3 §6.2）。
   */
  async retryStorageAndSync(): Promise<void> {
    await this.refreshSnapshot();
    this.sender.wake();
  }

  async syncConversation(
    conversationId: string,
    options?: { readonly fromSeq?: number },
  ): Promise<boolean> {
    const ok = await this.display.syncConversation(conversationId, options);
    if (ok && this.isLeader) {
      // 同期後に照合可能な acked 行があれば処理する
      const acked = this.display
        .getSnapshot()
        .entries.filter(
          (e) => e.conversation_id === conversationId && e.state === "acked" && e.save_ack !== null,
        );
      if (acked.length > 0) {
        await this.reconcileAckedEntries(acked);
      }
    }
    return ok;
  }

  applyConfirmedMessages(
    conversationId: string,
    messages: readonly ConfirmedMessage[],
    newCursorSeq?: number,
  ): void {
    this.display.applyConfirmedMessages(conversationId, messages, newCursorSeq);
  }

  /**
   * 起動時・復帰時・送信後の acked 照合（B3 §8・I-08・I-09）。
   * - acked は再 POST せず、確定一覧で message_id（と server_seq）を確認し表示用モデルへ反映した後にだけ削除する
   * - 一覧を取り直しても見つからない場合は照合未完了（reconcile_failed = true）として保持する
   * - ACK 未記録の行は削除しない
   * - 結果を succeeded / progressed / temp_failure / aborted で返す
   */
  async reconcileAckedEntries(
    ackedEntries: readonly OutboxEntry[],
    signal?: AbortSignal,
  ): Promise<OutboxReconcileOutcome> {
    if (signal?.aborted || this.stopped) return "aborted";
    if (!this.syncClient || !this.canMutate()) return "aborted";

    const byConversation = new Map<string, OutboxEntry[]>();
    for (const entry of ackedEntries) {
      if (entry.state !== "acked" || !entry.save_ack) continue;
      let list = byConversation.get(entry.conversation_id);
      if (!list) {
        list = [];
        byConversation.set(entry.conversation_id, list);
      }
      list.push(entry);
    }

    if (byConversation.size === 0) return "succeeded";

    let hadProgress = false;
    let hadTempFailure = false;
    let hadIncomplete = false;

    for (const [conversationId, entries] of byConversation.entries()) {
      if (signal?.aborted || this.stopped || !this.canMutate()) return "aborted";

      const toDelete: string[] = [];
      const toMarkFailed: string[] = [];

      // まず未一致のものがあれば差分同期
      const missingBeforeSync = entries.filter(
        (e) =>
          !this.display.hasConfirmedMatch(conversationId, e.message_id, e.save_ack?.server_seq),
      );
      let syncSucceeded = true;
      if (missingBeforeSync.length > 0) {
        const diffResult = await this.display.syncConversationWithResult(
          conversationId,
          signal ? { signal } : undefined,
        );
        if (
          diffResult.status === "aborted" ||
          signal?.aborted ||
          this.stopped ||
          !this.canMutate()
        ) {
          return "aborted";
        }
        if (diffResult.status === "page_limit_incomplete") {
          hadIncomplete = true;
          hadProgress = true;
          continue;
        }
        if (diffResult.status === "failed") {
          hadTempFailure = true;
          continue;
        }
      }

      // それでも見つからない行は、カーソルより前にある可能性を考慮して全件再取得（I-09: 専用進捗で続きから再開）
      const missingAfterDiff = entries.filter(
        (e) =>
          !this.display.hasConfirmedMatch(conversationId, e.message_id, e.save_ack?.server_seq),
      );
      if (missingAfterDiff.length > 0) {
        const fullResult = await this.display.syncConversationWithResult(
          conversationId,
          signal ? { fullRescan: true, signal } : { fullRescan: true },
        );
        if (
          fullResult.status === "aborted" ||
          signal?.aborted ||
          this.stopped ||
          !this.canMutate()
        ) {
          return "aborted";
        }
        if (fullResult.status === "page_limit_incomplete") {
          hadIncomplete = true;
          hadProgress = true;
          continue;
        }
        if (fullResult.status === "failed") {
          hadTempFailure = true;
          continue;
        }
        // 個別取得 API があれば念のため確認（I-05：個別取得では会話カーソルを進めない）
        if (this.syncClient.fetchMessageById) {
          for (const entry of missingAfterDiff) {
            if (signal?.aborted || this.stopped || !this.canMutate()) {
              return "aborted";
            }
            if (
              !this.display.hasConfirmedMatch(
                conversationId,
                entry.message_id,
                entry.save_ack?.server_seq,
              )
            ) {
              try {
                const found = await this.syncClient.fetchMessageById(
                  conversationId,
                  entry.message_id,
                  signal ? { signal } : undefined,
                );
                if (found) {
                  this.display.addConfirmedMessagesWithoutCursor(conversationId, [found]);
                }
              } catch {
                if (signal?.aborted || this.stopped) {
                  return "aborted";
                }
                // 取得失敗時は照合未完了扱いへ進めない
                syncSucceeded = false;
                hadTempFailure = true;
              }
            }
          }
        }
      }

      if (!syncSucceeded || signal?.aborted || this.stopped || !this.canMutate()) {
        if (signal?.aborted || this.stopped || !this.canMutate()) {
          return "aborted";
        }
        continue;
      }

      for (const entry of entries) {
        if (
          this.display.hasConfirmedMatch(
            conversationId,
            entry.message_id,
            entry.save_ack?.server_seq,
          )
        ) {
          toDelete.push(entry.message_id);
        } else {
          toMarkFailed.push(entry.message_id);
        }
      }

      if (toDelete.length === 0 && toMarkFailed.length === 0) continue;

      try {
        const nowMs = this.now();
        await this.db.runTransaction(
          [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
          "readwrite",
          async ({ outbox, meta }) => {
            if (!outbox || !meta) return;
            const deletedIds: string[] = [];
            for (const id of toDelete) {
              const latest = (await idbRequestToPromise(outbox.get(id))) as OutboxEntry | undefined;
              if (latest && latest.state === "acked" && latest.save_ack !== null) {
                await idbRequestToPromise(outbox.delete(id));
                deletedIds.push(id);
              }
            }
            if (deletedIds.length > 0) {
              await appendDeletionTombstones(
                meta,
                deletedIds.map((id) => ({
                  message_id: id,
                  reason: "acked_reconciled" as const,
                  deleted_at: nowMs,
                })),
                nowMs,
              );
            }
            for (const id of toMarkFailed) {
              const latest = (await idbRequestToPromise(outbox.get(id))) as OutboxEntry | undefined;
              if (
                latest &&
                latest.state === "acked" &&
                latest.save_ack !== null &&
                !latest.reconcile_failed
              ) {
                await idbRequestToPromise(outbox.put({ ...latest, reconcile_failed: true }));
              }
            }
          },
        );
        hadProgress = true;
        this.broadcastChange("reconciled", conversationId);
        await this.refreshSnapshot();
      } catch {
        // IDB 書き込み失敗時は保持して次回再試行
        hadTempFailure = true;
      }
    }

    if (hadTempFailure && !hadProgress) {
      return "temp_failure";
    }
    if (hadIncomplete || hadTempFailure) {
      return "progressed";
    }
    return "succeeded";
  }

  refreshSnapshot(): Promise<void> {
    const run = async () => {
      if (this.db.isOutdated()) {
        this.storageStatus = "version_outdated";
        this.emitCurrentStatusOnly();
        return;
      }
      try {
        const { entries, meta, deletionTombstones } = await this.db.readAll();
        this.storageStatus = this.db.getStatus();
        // 読み取り完了後に番号を採番し、最新の状態通知と組み合わせて適用する（I-06）
        const seq = ++this.snapshotSeq;
        const snapshot: OutboxSnapshot = {
          entries,
          meta,
          deletionTombstones,
          storageStatus: this.storageStatus,
          lockStatus: this.lockStatus,
          isLeader: this.isLeader,
          readOnly: this.isReadOnly(),
          pendingAckCommitCount: this.pendingAckCommitCount,
          snapshotSeq: seq,
          updatedAt: this.now(),
        };
        const convsToSync = this.display.applySnapshot(snapshot);
        for (const convId of convsToSync) {
          void this.display.syncConversation(convId);
        }
      } catch (err) {
        this.storageStatus =
          err instanceof OutboxDbError ? err.status : this.db.getStatus() || "read_error";
        const seq = ++this.snapshotSeq;
        const snapshot: OutboxSnapshot = {
          entries: [],
          meta: null,
          deletionTombstones: [],
          storageStatus: this.storageStatus,
          lockStatus: this.lockStatus,
          isLeader: this.isLeader,
          readOnly: this.isReadOnly(),
          pendingAckCommitCount: this.pendingAckCommitCount,
          snapshotSeq: seq,
          updatedAt: this.now(),
        };
        this.display.applySnapshot(snapshot);
      }
    };
    this.refreshChain = this.refreshChain.then(run, run);
    return this.refreshChain;
  }

  private emitCurrentStatusOnly(): void {
    if (!this.display) return;
    const current = this.display.getSnapshot();
    const seq = ++this.snapshotSeq;
    const next: OutboxSnapshot = {
      ...current,
      storageStatus: this.storageStatus,
      lockStatus: this.lockStatus,
      isLeader: this.isLeader,
      readOnly: this.isReadOnly(),
      pendingAckCommitCount: this.pendingAckCommitCount,
      snapshotSeq: seq,
      updatedAt: this.now(),
    };
    this.display.applySnapshot(next);
  }

  private broadcastChange(
    reason: OutboxBroadcastMessage["reason"],
    conversationId?: string,
    messageId?: string,
  ): void {
    if (!this.channel) return;
    // 本文・認証情報を含めない（B3 §4・I-03）
    const message: OutboxBroadcastMessage = {
      type: "outbox_changed",
      reason,
      sender_tab_id: this.tabId,
      ...(conversationId !== undefined ? { conversation_id: conversationId } : {}),
      ...(messageId !== undefined ? { message_id: messageId } : {}),
      timestamp: this.now(),
    };
    try {
      this.channel.postMessage(message);
    } catch {
      // 通知失敗は定期読み直しで収束させる
    }
  }
}

/**
 * ブラウザ標準の fetch を使うデフォルト Transport 実装。
 */
export function createFetchOutboxTransport(options?: {
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
}): OutboxTransport {
  const baseUrl = options?.baseUrl ?? "";
  const fetchFn = options?.fetchFn ?? fetch;

  return {
    async sendMessage(conversationId, payload, { signal }) {
      const url = `${baseUrl}/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`;
      const res = await fetchFn(url, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal,
      });

      let body: unknown;
      try {
        body = await res.json();
      } catch {
        body = undefined;
      }

      return {
        status: res.status,
        headers: res.headers,
        body,
      };
    },
  };
}

/**
 * ブラウザ標準の fetch を使うデフォルト SyncClient 実装。
 */
export function createFetchOutboxSyncClient(options?: {
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly httpTimeoutMs?: number;
}): OutboxSyncClient {
  const baseUrl = options?.baseUrl ?? "";
  const fetchFn = options?.fetchFn ?? fetch;
  const httpTimeoutMs = options?.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

  async function fetchAndReadWithTimeout<T>(
    url: string,
    externalSignal: AbortSignal | undefined,
    readBody: (res: Response) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let rejectOnAbort!: (err: unknown) => void;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = reject;
    });
    abortPromise.catch(() => {});

    const triggerAbort = (message: string) => {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      rejectOnAbort(new DOMException(message, "AbortError"));
    };

    const onExternalAbort = () => triggerAbort("Sync aborted");
    if (externalSignal) {
      if (externalSignal.aborted) {
        triggerAbort("Sync aborted");
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => triggerAbort("Sync timed out"), httpTimeoutMs);
    try {
      const fetchPromise = fetchFn(url, {
        method: "GET",
        credentials: "same-origin",
        signal: controller.signal,
      });
      fetchPromise.catch(() => {});
      const res = await Promise.race([fetchPromise, abortPromise]);
      const bodyPromise = readBody(res);
      bodyPromise.catch(() => {});
      return await Promise.race([bodyPromise, abortPromise]);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  return {
    async fetchMessagesAfter(conversationId, afterSeq, reqOptions) {
      const url = `${baseUrl}/api/v1/conversations/${encodeURIComponent(conversationId)}/sync?after_seq=${encodeURIComponent(String(afterSeq))}`;
      return fetchAndReadWithTimeout(url, reqOptions?.signal, async (res) => {
        if (!res.ok) {
          throw new Error(`Sync failed with status ${res.status}`);
        }
        return (await res.json()) as ConfirmedDiffResult;
      });
    },
    async fetchMessageById(conversationId, messageId, reqOptions) {
      const url = `${baseUrl}/api/v1/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`;
      return fetchAndReadWithTimeout(url, reqOptions?.signal, async (res) => {
        if (res.status === 404) {
          return null;
        }
        if (!res.ok) {
          throw new Error(`Fetch message failed with status ${res.status}`);
        }
        const data = (await res.json()) as { message?: ConfirmedMessage } | ConfirmedMessage;
        if ("message" in data && data.message) {
          return data.message;
        }
        return data as ConfirmedMessage;
      });
    },
  };
}
