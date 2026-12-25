import { isFingerprintConflict } from "./fingerprint-conflict";
import {
  type ConfirmedMessage,
  type ConversationDisplayRow,
  type ConversationDisplayState,
  type ConversationSyncResult,
  type DisplayRowCategory,
  isPendingOutboxState,
  type OutboxDeletionReason,
  type OutboxDeletionTombstone,
  type OutboxEntry,
  type OutboxSnapshot,
  type OutboxStorageStatus,
  type OutboxSyncClient,
  type PendingCountState,
} from "./types";

const UNREADABLE_STORAGE_STATUSES: ReadonlySet<OutboxStorageStatus> = new Set([
  "unavailable",
  "read_error",
  "migration_failed",
  "upgrade_blocked",
  "storage_evicted",
]);

export function computePendingCount(snapshot: OutboxSnapshot): PendingCountState {
  if (UNREADABLE_STORAGE_STATUSES.has(snapshot.storageStatus) || snapshot.meta === null) {
    return { available: false, reason: snapshot.storageStatus };
  }
  let count = 0;
  for (const entry of snapshot.entries) {
    if (isPendingOutboxState(entry.state)) {
      count += 1;
    }
  }
  return { available: true, count };
}

export function classifyConfirmedRow(message: ConfirmedMessage): {
  readonly display_category: DisplayRowCategory;
  readonly has_body: boolean;
} {
  if (message.sender_type === "ai_member" && message.delivery_status === "cancelled") {
    return { display_category: "partial_cancelled", has_body: true };
  }
  if (message.sender_type === "system") {
    return { display_category: "system_status_notice", has_body: false };
  }
  return { display_category: "normal", has_body: true };
}

/**
 * 確定行とローカル行の統合規則（B3 §9）。
 * - 確定行を server_seq ASC で先に並べる
 * - 同じ message_id を持つローカル行は確定行に統合する（ただし fingerprint_mismatch の重複競合は統合対象外）
 * - ack 済みで未確定のローカル行は表示専用行として server_seq の位置へ差し込む
 * - その他の未統合ローカル行および他タブ削除後の同期中行を末尾に enqueue_seq ASC で並べる
 */
export function buildConversationDisplayRows(
  confirmedMessages: readonly ConfirmedMessage[],
  localEntries: readonly OutboxEntry[],
  syncingDeletedEntries: readonly OutboxEntry[],
): ConversationDisplayRow[] {
  const sortedConfirmed = [...confirmedMessages].sort((a, b) => {
    if (a.server_seq !== b.server_seq) return a.server_seq - b.server_seq;
    return a.id.localeCompare(b.id);
  });

  const confirmedIds = new Set<string>(sortedConfirmed.map((m) => m.id));
  const mergeableLocalById = new Map<string, OutboxEntry>();
  const separateLocal: Array<{ entry: OutboxEntry; syncing: boolean }> = [];

  for (const entry of localEntries) {
    if (confirmedIds.has(entry.message_id) && !isFingerprintConflict(entry)) {
      mergeableLocalById.set(entry.message_id, entry);
    } else {
      separateLocal.push({ entry, syncing: false });
    }
  }

  for (const entry of syncingDeletedEntries) {
    if (
      !confirmedIds.has(entry.message_id) &&
      !localEntries.some((e) => e.message_id === entry.message_id)
    ) {
      separateLocal.push({ entry, syncing: true });
    }
  }

  const rows: Extract<ConversationDisplayRow, { kind: "confirmed" | "provisional" }>[] = [];

  for (const msg of sortedConfirmed) {
    const { display_category, has_body } = classifyConfirmedRow(msg);
    rows.push({
      kind: "confirmed",
      message_id: msg.id,
      server_seq: msg.server_seq,
      message: msg,
      display_category,
      has_body,
      local_outbox: mergeableLocalById.get(msg.id) ?? null,
    });
  }

  const provisionalIds = new Set<string>();
  const remaining = separateLocal.filter(({ entry, syncing }) => {
    if (
      entry.state !== "acked" ||
      entry.save_ack === null ||
      confirmedIds.has(entry.message_id) ||
      isFingerprintConflict(entry)
    )
      return true;
    if (!provisionalIds.has(entry.message_id)) {
      provisionalIds.add(entry.message_id);
      rows.push({
        kind: "provisional",
        message_id: entry.message_id,
        server_seq: entry.save_ack.server_seq,
        entry,
        syncing_after_remote_delete: syncing,
      });
    }
    return false;
  });
  rows.sort((a, b) => a.server_seq - b.server_seq || a.message_id.localeCompare(b.message_id));

  const displayRows: ConversationDisplayRow[] = rows;
  remaining.sort((a, b) => a.entry.enqueue_seq - b.entry.enqueue_seq);
  for (const item of remaining) {
    displayRows.push({
      kind: "local",
      message_id: item.entry.message_id,
      enqueue_seq: item.entry.enqueue_seq,
      entry: item.entry,
      is_conflict_separate: isFingerprintConflict(item.entry),
      syncing_after_remote_delete: item.syncing,
    });
  }

  return displayRows;
}

interface SyncingDeletedRecord {
  readonly entry: OutboxEntry;
  readonly reasonUnknown: boolean;
  readonly enteredAfterStartSeq: number;
}

interface PendingSyncCaller {
  readonly signal?: AbortSignal;
  readonly resolve: (result: ConversationSyncResult) => void;
  settled: boolean;
  cleanup?: () => void;
}

interface PendingSyncSlot {
  fullRescan: boolean;
  fromSeq?: number;
  callers: PendingSyncCaller[];
}

interface ConversationStore {
  cursorSeq: number;
  fullRescanResumeSeq: number | null;
  syncStartSeq: number;
  confirmedById: Map<string, ConfirmedMessage>;
  syncingDeletedById: Map<string, SyncingDeletedRecord>;
  lastSyncError: string | null;
  activeSync: Promise<ConversationSyncResult> | null;
  pendingSync: PendingSyncSlot | null;
}

function isTerminalLocalRemovalReason(reason: OutboxDeletionReason | undefined): boolean {
  return reason === "cancelled" || reason === "replaced";
}

/**
 * 表示主体（B3 §2・§8・§9・§10）。
 * - IDB スナップショットを直列適用（古いスナップショットで新しい状態を上書きしない）
 * - 未達件数（取得不可を含む）を購読可能に公開
 * - 会話ごとの (conversation_id, server_seq) カーソルと確定行・ローカル行の統合モデルを管理
 * - 他タブで削除された行は確定行を適用できるまで「同期中」として残す（未達件数には含めない）
 */
export class OutboxDisplayModel {
  private readonly syncClient?: OutboxSyncClient;
  private snapshot: OutboxSnapshot;
  private readonly conversations = new Map<string, ConversationStore>();
  private readonly prevEntriesById = new Map<string, OutboxEntry>();
  private readonly explicitlyCancelledIds = new Set<string>();

  private readonly snapshotListeners = new Set<(snapshot: OutboxSnapshot) => void>();
  private readonly pendingCountListeners = new Set<(state: PendingCountState) => void>();
  private readonly conversationListeners = new Map<
    string,
    Set<(state: ConversationDisplayState) => void>
  >();

  constructor(initialSnapshot: OutboxSnapshot, syncClient?: OutboxSyncClient) {
    this.snapshot = initialSnapshot;
    this.syncClient = syncClient;
  }

  getSnapshot(): OutboxSnapshot {
    return this.snapshot;
  }

  getPendingCount(): PendingCountState {
    return computePendingCount(this.snapshot);
  }

  markExplicitlyCancelled(messageId: string): void {
    this.explicitlyCancelledIds.add(messageId);
    for (const store of this.conversations.values()) {
      store.syncingDeletedById.delete(messageId);
    }
  }

  subscribeSnapshot(listener: (snapshot: OutboxSnapshot) => void): () => void {
    this.snapshotListeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  subscribePendingCount(listener: (state: PendingCountState) => void): () => void {
    this.pendingCountListeners.add(listener);
    listener(this.getPendingCount());
    return () => {
      this.pendingCountListeners.delete(listener);
    };
  }

  subscribeConversation(
    conversationId: string,
    listener: (state: ConversationDisplayState) => void,
  ): () => void {
    let set = this.conversationListeners.get(conversationId);
    if (!set) {
      set = new Set();
      this.conversationListeners.set(conversationId, set);
    }
    set.add(listener);
    listener(this.getConversationDisplay(conversationId));
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.conversationListeners.delete(conversationId);
      }
    };
  }

  /**
   * スナップショットを直列に適用する。古い snapshotSeq で新しい状態を上書きしない（B3 §4）。
   * 他タブで削除された行を検出した場合は、tombstone と message_id 単位の取り消し記録を参照して理由を区別し、
   * 取り消し以外なら確定行を適用できるまで「同期中」として保持する（I-03 / I-04 / B3 §8）。
   * 戻り値には今回または継続して「同期中」行を保持している会話 ID 一覧を返す。
   */
  applySnapshot(next: OutboxSnapshot): string[] {
    if (next.snapshotSeq < this.snapshot.snapshotSeq) {
      return [];
    }

    const affectedConversations = new Set<string>();
    const conversationsNeedingSync = new Set<string>();

    const canReadEntries =
      next.meta !== null &&
      (next.storageStatus === "storage_evicted" ||
        !UNREADABLE_STORAGE_STATUSES.has(next.storageStatus));

    if (canReadEntries) {
      const tombstoneById = new Map<string, OutboxDeletionTombstone>();
      for (const tombstone of next.deletionTombstones ?? []) {
        tombstoneById.set(tombstone.message_id, tombstone);
      }

      // 既に「同期中」に保持している行のうち、tombstone（cancelled / replaced）または明示取り消しで終端が確定したものは確定行を待たずに除去（I-04 / Q-04）
      for (const [convId, store] of this.conversations.entries()) {
        for (const syncingId of [...store.syncingDeletedById.keys()]) {
          if (
            this.explicitlyCancelledIds.has(syncingId) ||
            isTerminalLocalRemovalReason(tombstoneById.get(syncingId)?.reason)
          ) {
            store.syncingDeletedById.delete(syncingId);
            this.explicitlyCancelledIds.delete(syncingId);
            affectedConversations.add(convId);
          }
        }
      }

      const nextById = new Map<string, OutboxEntry>();
      for (const entry of next.entries) {
        nextById.set(entry.message_id, entry);
        affectedConversations.add(entry.conversation_id);
      }

      for (const [prevId, prevEntry] of this.prevEntriesById.entries()) {
        if (!nextById.has(prevId)) {
          affectedConversations.add(prevEntry.conversation_id);
          const tombstone = tombstoneById.get(prevId);
          const isTerminalRemoval =
            this.explicitlyCancelledIds.has(prevId) ||
            isTerminalLocalRemovalReason(tombstone?.reason);
          this.explicitlyCancelledIds.delete(prevId);

          if (!isTerminalRemoval && prevEntry.state !== "failed_permanent") {
            const store = this.getOrCreateConversation(prevEntry.conversation_id);
            if (!store.confirmedById.has(prevId)) {
              // 他タブ削除を観測したが確定行を未適用：消さずに「同期中」として残す（B3 §8）
              // tombstone が acked_reconciled であれば理由既知、喪失時は削除理由不明として管理する（I-04）
              const reasonUnknown = tombstone?.reason !== "acked_reconciled";
              store.syncingDeletedById.set(prevId, {
                entry: prevEntry,
                reasonUnknown,
                enteredAfterStartSeq: store.syncStartSeq,
              });
              conversationsNeedingSync.add(prevEntry.conversation_id);
            }
          }
        }
      }

      // 継続して「同期中」行を保持している会話も再同期対象に含める（I-04）
      for (const [convId, store] of this.conversations.entries()) {
        if (store.syncingDeletedById.size > 0) {
          conversationsNeedingSync.add(convId);
        }
      }

      this.prevEntriesById.clear();
      for (const [id, entry] of nextById.entries()) {
        this.prevEntriesById.set(id, entry);
      }
    }

    this.snapshot = next;
    const pendingCount = computePendingCount(next);

    for (const listener of this.snapshotListeners) {
      listener(next);
    }
    for (const listener of this.pendingCountListeners) {
      listener(pendingCount);
    }
    for (const convId of affectedConversations) {
      this.emitConversation(convId);
    }
    return [...conversationsNeedingSync];
  }

  getConversationsWithSyncingDeleted(): string[] {
    const result: string[] = [];
    for (const [convId, store] of this.conversations.entries()) {
      if (store.syncingDeletedById.size > 0) {
        result.push(convId);
      }
    }
    return result;
  }

  getConversationDisplay(conversationId: string): ConversationDisplayState {
    const store = this.conversations.get(conversationId);
    const confirmed = store ? [...store.confirmedById.values()] : [];
    const localEntries = this.snapshot.entries.filter((e) => e.conversation_id === conversationId);
    const syncingDeleted = store ? [...store.syncingDeletedById.values()].map((r) => r.entry) : [];

    return {
      conversation_id: conversationId,
      cursor_seq: store?.cursorSeq ?? 0,
      rows: buildConversationDisplayRows(confirmed, localEntries, syncingDeleted),
      last_sync_error: store?.lastSyncError ?? null,
    };
  }

  getCursorSeq(conversationId: string): number {
    return this.conversations.get(conversationId)?.cursorSeq ?? 0;
  }

  hasConfirmedMatch(
    conversationId: string,
    messageId: string,
    expectedServerSeq?: number,
  ): boolean {
    const store = this.conversations.get(conversationId);
    if (!store) return false;
    const msg = store.confirmedById.get(messageId);
    if (!msg) return false;
    if (expectedServerSeq !== undefined && msg.server_seq !== expectedServerSeq) {
      return false;
    }
    return true;
  }

  /**
   * 個別取得（fetchMessageById）など非連続に取得した確定行を表示モデルへ追加する（I-05）。
   * 連続差分の完了根拠ではないため、会話カーソルは前進させない。
   */
  addConfirmedMessagesWithoutCursor(
    conversationId: string,
    messages: readonly ConfirmedMessage[],
  ): void {
    const store = this.getOrCreateConversation(conversationId);
    for (const msg of messages) {
      if (msg.conversation_id !== conversationId) continue;
      store.confirmedById.set(msg.id, msg);
      store.syncingDeletedById.delete(msg.id);
    }
    this.emitConversation(conversationId);
  }

  /**
   * 確定メッセージを直接適用する（連続差分またはテストからの投入用）。
   */
  applyConfirmedMessages(
    conversationId: string,
    messages: readonly ConfirmedMessage[],
    newCursorSeq?: number,
  ): void {
    const store = this.getOrCreateConversation(conversationId);
    let maxSeq = store.cursorSeq;
    for (const msg of messages) {
      if (msg.conversation_id !== conversationId) continue;
      store.confirmedById.set(msg.id, msg);
      store.syncingDeletedById.delete(msg.id);
      if (msg.server_seq > maxSeq) {
        maxSeq = msg.server_seq;
      }
    }
    if (newCursorSeq !== undefined && newCursorSeq > store.cursorSeq) {
      store.cursorSeq = newCursorSeq;
    } else if (maxSeq > store.cursorSeq) {
      store.cursorSeq = maxSeq;
    }
    store.lastSyncError = null;
    this.emitConversation(conversationId);
  }

  /**
   * 会話の確定差分を取得し、会話単位で直列・統合適用する（B3 §8・§9・I-04・I-09・Q-05）。
   * - 会話ごとに「実行中1件＋保留中の再実行1件まで」に統合する（Q-05）
   * - 全件再取得（fullRescan: true）は専用カーソルで100ページ上限後の続きから再開する（I-09）
   * - 結果を completed / page_limit_incomplete / failed / aborted に区別して返す（I-09）
   */
  syncConversationWithResult(
    conversationId: string,
    options?: {
      readonly fromSeq?: number;
      readonly fullRescan?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<ConversationSyncResult> {
    if (!this.syncClient) {
      return Promise.resolve({ status: "failed", reachedSeq: 0 });
    }
    const store = this.getOrCreateConversation(conversationId);
    if (options?.signal?.aborted) {
      return Promise.resolve({ status: "aborted", reachedSeq: store.cursorSeq });
    }

    return new Promise<ConversationSyncResult>((resolve) => {
      const caller: PendingSyncCaller = {
        signal: options?.signal,
        resolve,
        settled: false,
      };

      if (store.activeSync === null) {
        this.startSyncSlot(conversationId, store, {
          fullRescan: Boolean(options?.fullRescan),
          fromSeq: options?.fromSeq,
          callers: [caller],
        });
        return;
      }

      // Q-05: 実行中 run がある場合は保留中の再実行1件まで統合する
      if (store.pendingSync === null) {
        store.pendingSync = {
          fullRescan: Boolean(options?.fullRescan),
          fromSeq: options?.fromSeq,
          callers: [caller],
        };
      } else {
        if (options?.fullRescan) {
          store.pendingSync.fullRescan = true;
        }
        if (options?.fromSeq !== undefined) {
          store.pendingSync.fromSeq =
            store.pendingSync.fromSeq === undefined
              ? options.fromSeq
              : Math.min(store.pendingSync.fromSeq, options.fromSeq);
        }
        store.pendingSync.callers.push(caller);
      }

      // 待機中に呼び出し元の signal が中断された場合は即座に aborted を返す
      if (caller.signal) {
        const onPendingAbort = () => {
          if (caller.settled) return;
          caller.settled = true;
          caller.resolve({ status: "aborted", reachedSeq: store.cursorSeq });
          if (store.pendingSync) {
            store.pendingSync.callers = store.pendingSync.callers.filter((c) => c !== caller);
            if (store.pendingSync.callers.length === 0) {
              store.pendingSync = null;
            }
          }
        };
        caller.signal.addEventListener("abort", onPendingAbort, { once: true });
        caller.cleanup = () => {
          caller.signal?.removeEventListener("abort", onPendingAbort);
        };
      }
    });
  }

  /**
   * 会話の確定差分を取得し、会話単位で直列に適用する（B3 §8・§9）。
   * 適用に成功した連続範囲までカーソルを進め、取得失敗や安全上限未完了時は失敗（false）を返す。
   */
  syncConversation(
    conversationId: string,
    options?: {
      readonly fromSeq?: number;
      readonly fullRescan?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<boolean> {
    return this.syncConversationWithResult(conversationId, options).then(
      (res) => res.status === "completed",
    );
  }

  private startSyncSlot(
    conversationId: string,
    store: ConversationStore,
    slot: PendingSyncSlot,
  ): void {
    const client = this.syncClient;
    if (!client) {
      for (const caller of slot.callers) {
        if (!caller.settled) {
          caller.settled = true;
          caller.cleanup?.();
          caller.resolve({ status: "failed", reachedSeq: store.cursorSeq });
        }
      }
      return;
    }

    // pending 中の abort リスナーを解除し、実行中用の abort 制御へ切り替える
    const runController = new AbortController();
    const activeCallers: PendingSyncCaller[] = [];
    for (const caller of slot.callers) {
      caller.cleanup?.();
      caller.cleanup = undefined;
      if (caller.settled) continue;
      if (caller.signal?.aborted) {
        caller.settled = true;
        caller.resolve({ status: "aborted", reachedSeq: store.cursorSeq });
        continue;
      }
      activeCallers.push(caller);
    }

    if (activeCallers.length === 0) {
      if (store.pendingSync !== null) {
        const nextSlot = store.pendingSync;
        store.pendingSync = null;
        this.startSyncSlot(conversationId, store, nextSlot);
      }
      return;
    }

    const checkAbortRun = () => {
      const allAborted = activeCallers.every((c) => c.settled || c.signal?.aborted === true);
      if (allAborted && !runController.signal.aborted) {
        runController.abort();
      }
    };

    for (const caller of activeCallers) {
      if (caller.signal) {
        const onRunAbort = () => {
          if (!caller.settled) {
            caller.settled = true;
            caller.resolve({ status: "aborted", reachedSeq: store.cursorSeq });
          }
          checkAbortRun();
        };
        caller.signal.addEventListener("abort", onRunAbort, { once: true });
        caller.cleanup = () => {
          caller.signal?.removeEventListener("abort", onRunAbort);
        };
      }
    }

    let runPromise: Promise<ConversationSyncResult> | null = null;
    runPromise = (async (): Promise<ConversationSyncResult> => {
      const thisRunSeq = ++store.syncStartSeq;
      let afterSeq = slot.fullRescan
        ? (store.fullRescanResumeSeq ?? 0)
        : slot.fromSeq !== undefined
          ? slot.fromSeq
          : store.cursorSeq;
      let result: ConversationSyncResult = { status: "failed", reachedSeq: afterSeq };

      try {
        let hasMore = true;
        let guard = 0;

        while (hasMore && guard < 100) {
          if (runController.signal.aborted) {
            throw new DOMException("Sync aborted", "AbortError");
          }
          guard += 1;
          const diff = await client.fetchMessagesAfter(conversationId, afterSeq, {
            signal: runController.signal,
          });

          if (diff.reset_required) {
            store.cursorSeq = 0;
            store.fullRescanResumeSeq = null;
            afterSeq = 0;
            continue;
          }

          let pageMaxSeq = afterSeq;
          for (const msg of diff.messages) {
            if (msg.conversation_id !== conversationId) continue;
            store.confirmedById.set(msg.id, msg);
            store.syncingDeletedById.delete(msg.id);
            if (msg.server_seq > pageMaxSeq) {
              pageMaxSeq = msg.server_seq;
            }
          }

          const nextSeq =
            diff.applied_last_seq !== null
              ? Math.max(pageMaxSeq, diff.applied_last_seq)
              : pageMaxSeq;
          if (nextSeq > store.cursorSeq) {
            store.cursorSeq = nextSeq;
          }
          afterSeq = nextSeq;
          hasMore = diff.has_more && diff.messages.length > 0;
        }

        if (hasMore) {
          // ページ安全上限（100ページ）に hasMore のまま到達した場合は未完了扱い（I-05 / I-09）
          if (slot.fullRescan) {
            store.fullRescanResumeSeq = afterSeq;
          }
          store.lastSyncError = "確定一覧の取得が上限に達したため未完了です";
          result = { status: "page_limit_incomplete", reachedSeq: afterSeq };
        } else {
          if (slot.fullRescan) {
            store.fullRescanResumeSeq = null;
          }
          // I-04: 削除理由不明のまま「同期中」に入った後に末尾まで正常完了した同期で現れなかった行は退行させる
          for (const [syncingId, rec] of [...store.syncingDeletedById.entries()]) {
            if (
              rec.reasonUnknown &&
              thisRunSeq > rec.enteredAfterStartSeq &&
              !store.confirmedById.has(syncingId)
            ) {
              store.syncingDeletedById.delete(syncingId);
            }
          }
          store.lastSyncError = null;
          result = { status: "completed", reachedSeq: afterSeq };
        }
        this.emitConversation(conversationId);
      } catch (err) {
        // 取得失敗・中断時は前のカーソルを保持（B3 §9）
        const isAborted =
          runController.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError");
        store.lastSyncError = err instanceof Error ? err.message : "確定一覧の取得に失敗しました";
        result = { status: isAborted ? "aborted" : "failed", reachedSeq: afterSeq };
        this.emitConversation(conversationId);
      } finally {
        for (const caller of activeCallers) {
          caller.cleanup?.();
          caller.cleanup = undefined;
          if (!caller.settled) {
            caller.settled = true;
            caller.resolve(result);
          }
        }
        if (store.activeSync === runPromise) {
          store.activeSync = null;
        }
        if (store.pendingSync !== null) {
          const nextSlot = store.pendingSync;
          store.pendingSync = null;
          this.startSyncSlot(conversationId, store, nextSlot);
        }
      }

      return result;
    })();

    store.activeSync = runPromise;
  }

  private getOrCreateConversation(conversationId: string): ConversationStore {
    let store = this.conversations.get(conversationId);
    if (!store) {
      store = {
        cursorSeq: 0,
        fullRescanResumeSeq: null,
        syncStartSeq: 0,
        confirmedById: new Map(),
        syncingDeletedById: new Map(),
        lastSyncError: null,
        activeSync: null,
        pendingSync: null,
      };
      this.conversations.set(conversationId, store);
    }
    return store;
  }

  private emitConversation(conversationId: string): void {
    const listeners = this.conversationListeners.get(conversationId);
    if (!listeners || listeners.size === 0) return;
    const state = this.getConversationDisplay(conversationId);
    for (const listener of listeners) {
      listener(state);
    }
  }
}
