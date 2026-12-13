import {
  type ConfirmedMessage,
  type ConversationDisplayRow,
  type ConversationDisplayState,
  type DisplayRowCategory,
  isPendingOutboxState,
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

function isConflict409LocalEntry(entry: OutboxEntry): boolean {
  return entry.state === "failed_permanent" && entry.last_error_class === "http_409";
}

/**
 * 確定行とローカル行の統合規則（B3 §9）。
 * - 確定行を server_seq ASC で先に並べる
 * - 同じ message_id を持つローカル行は確定行に統合する（ただし 409 の failed_permanent は統合対象外）
 * - 対応する確定行がまだないローカル行および他タブ削除後の同期中行を末尾に enqueue_seq ASC で並べる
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
    if (confirmedIds.has(entry.message_id) && !isConflict409LocalEntry(entry)) {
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

  const rows: ConversationDisplayRow[] = [];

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

  separateLocal.sort((a, b) => a.entry.enqueue_seq - b.entry.enqueue_seq);
  for (const item of separateLocal) {
    rows.push({
      kind: "local",
      message_id: item.entry.message_id,
      enqueue_seq: item.entry.enqueue_seq,
      entry: item.entry,
      is_conflict_separate: isConflict409LocalEntry(item.entry),
      syncing_after_remote_delete: item.syncing,
    });
  }

  return rows;
}

interface ConversationStore {
  cursorSeq: number;
  confirmedById: Map<string, ConfirmedMessage>;
  syncingDeletedById: Map<string, OutboxEntry>;
  lastSyncError: string | null;
  syncChain: Promise<void>;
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

      // 既に「同期中」に保持している行のうち、tombstone または明示取り消しで cancelled が確定したものは確定行を待たずに除去（I-04）
      for (const [convId, store] of this.conversations.entries()) {
        for (const syncingId of [...store.syncingDeletedById.keys()]) {
          if (
            this.explicitlyCancelledIds.has(syncingId) ||
            tombstoneById.get(syncingId)?.reason === "cancelled"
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
          const wasCancelled =
            this.explicitlyCancelledIds.has(prevId) ||
            tombstoneById.get(prevId)?.reason === "cancelled";
          this.explicitlyCancelledIds.delete(prevId);

          if (!wasCancelled && prevEntry.state !== "failed_permanent") {
            const store = this.getOrCreateConversation(prevEntry.conversation_id);
            if (!store.confirmedById.has(prevId)) {
              // 他タブ削除を観測したが確定行を未適用：消さずに「同期中」として残す（B3 §8）
              store.syncingDeletedById.set(prevId, prevEntry);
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
    const syncingDeleted = store ? [...store.syncingDeletedById.values()] : [];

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
   * 会話の確定差分を取得し、会話単位で直列に適用する（B3 §8・§9）。
   * 適用に成功した連続範囲までカーソルを進め、取得失敗や安全上限未完了時は失敗（false）を返す。
   */
  syncConversation(
    conversationId: string,
    options?: { readonly fromSeq?: number; readonly signal?: AbortSignal },
  ): Promise<boolean> {
    const client = this.syncClient;
    if (!client) {
      return Promise.resolve(false);
    }
    const store = this.getOrCreateConversation(conversationId);
    let succeeded = false;

    const run = async () => {
      try {
        let afterSeq = options?.fromSeq !== undefined ? options.fromSeq : store.cursorSeq;
        let hasMore = true;
        let guard = 0;

        while (hasMore && guard < 100) {
          if (options?.signal?.aborted) {
            throw new DOMException("Sync aborted", "AbortError");
          }
          guard += 1;
          const diff = await client.fetchMessagesAfter(
            conversationId,
            afterSeq,
            options?.signal ? { signal: options.signal } : undefined,
          );

          if (diff.reset_required) {
            store.cursorSeq = 0;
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
          // ページ安全上限（100ページ）に hasMore のまま到達した場合は未完了扱い（I-05）
          store.lastSyncError = "確定一覧の取得が上限に達したため未完了です";
          succeeded = false;
        } else {
          store.lastSyncError = null;
          succeeded = true;
        }
        this.emitConversation(conversationId);
      } catch (err) {
        // 取得失敗・中断時は前のカーソルを保持（B3 §9）
        store.lastSyncError = err instanceof Error ? err.message : "確定一覧の取得に失敗しました";
        succeeded = false;
        this.emitConversation(conversationId);
      }
    };

    store.syncChain = store.syncChain.then(run, run);
    return store.syncChain.then(() => succeeded);
  }

  private getOrCreateConversation(conversationId: string): ConversationStore {
    let store = this.conversations.get(conversationId);
    if (!store) {
      store = {
        cursorSeq: 0,
        confirmedById: new Map(),
        syncingDeletedById: new Map(),
        lastSyncError: null,
        syncChain: Promise.resolve(),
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
