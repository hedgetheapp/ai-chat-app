import {
  createInitialMetaRecord,
  DEFAULT_TOMBSTONE_MAX_ENTRIES,
  DEFAULT_TOMBSTONE_TTL_MS,
  OUTBOX_DB_NAME,
  OUTBOX_DB_VERSION,
  OUTBOX_META_KEY,
  OUTBOX_STORE_ENTRIES,
  OUTBOX_STORE_META,
  OUTBOX_TOMBSTONES_KEY,
  type OutboxDeletionTombstone,
  type OutboxEntry,
  type OutboxMetaRecord,
  type OutboxStorageStatus,
  type OutboxTombstonesRecord,
} from "./types";

export class OutboxDbError extends Error {
  readonly status: OutboxStorageStatus;
  readonly causeError?: unknown;

  constructor(status: OutboxStorageStatus, message: string, causeError?: unknown) {
    super(message);
    this.name = "OutboxDbError";
    this.status = status;
    this.causeError = causeError;
  }
}

export interface OutboxDbOptions {
  readonly dbName?: string;
  readonly version?: number;
  readonly indexedDB?: IDBFactory | null;
  readonly now?: () => number;
  readonly onUpgrade?: (
    db: IDBDatabase,
    tx: IDBTransaction,
    oldVersion: number,
    newVersion: number | null,
  ) => void;
  readonly onStatusChange?: (status: OutboxStorageStatus) => void;
  readonly onVersionChange?: () => void;
  readonly onBlocked?: () => void;
}

export function classifyIdbError(err: unknown, mode: "read" | "write"): OutboxStorageStatus {
  if (err instanceof OutboxDbError) {
    return err.status;
  }
  const name =
    err instanceof DOMException
      ? err.name
      : err instanceof Error
        ? err.name
        : typeof err === "object" && err !== null && "name" in err
          ? String((err as { name: unknown }).name)
          : "";
  if (name === "QuotaExceededError") {
    return "quota_exceeded";
  }
  if (name === "VersionError" || name === "AbortError") {
    return mode === "write" ? "write_error" : "read_error";
  }
  return mode === "write" ? "write_error" : "read_error";
}

export function idbRequestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

export function pruneDeletionTombstones(
  tombstones: readonly OutboxDeletionTombstone[],
  nowMs: number,
  ttlMs = DEFAULT_TOMBSTONE_TTL_MS,
  maxEntries = DEFAULT_TOMBSTONE_MAX_ENTRIES,
): OutboxDeletionTombstone[] {
  const cutoff = nowMs - ttlMs;
  const byId = new Map<string, OutboxDeletionTombstone>();
  for (const item of tombstones) {
    if (item.deleted_at < cutoff) continue;
    const prev = byId.get(item.message_id);
    if (!prev || item.deleted_at >= prev.deleted_at) {
      byId.set(item.message_id, item);
    }
  }
  const sorted = [...byId.values()].sort((a, b) => a.deleted_at - b.deleted_at);
  if (sorted.length > maxEntries) {
    return sorted.slice(sorted.length - maxEntries);
  }
  return sorted;
}

export async function appendDeletionTombstones(
  metaStore: IDBObjectStore,
  additions: readonly OutboxDeletionTombstone[],
  nowMs: number,
): Promise<void> {
  if (additions.length === 0) return;
  const existing = (await idbRequestToPromise(metaStore.get(OUTBOX_TOMBSTONES_KEY))) as
    | OutboxTombstonesRecord
    | undefined;
  const merged = pruneDeletionTombstones([...(existing?.entries ?? []), ...additions], nowMs);
  const record: OutboxTombstonesRecord = {
    key: OUTBOX_TOMBSTONES_KEY,
    entries: merged,
  };
  await idbRequestToPromise(metaStore.put(record));
}

export function waitForTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction error"));
  });
}

function trackStoreWrites(store: IDBObjectStore, onWrite: () => void): IDBObjectStore {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") {
        return value;
      }
      if (prop === "put" || prop === "delete" || prop === "add" || prop === "clear") {
        return (...args: unknown[]) => {
          onWrite();
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
    },
  });
}

/**
 * Outbox 用 IndexedDB ラッパー。
 * - スキーマ v1（outbox ストア + meta ストア）の初期化とバージョン更新トランザクション移行
 * - 移行失敗時はロールバックのみ行い、DB 削除・再作成による復旧は行わない（B3 §6.2）
 * - versionchange 受信時は旧タブとして書き込み・送信を停止し接続を閉じる
 * - blocked 時は状態を公開する
 */
export class OutboxDb {
  private readonly dbName: string;
  private readonly version: number;
  private readonly idbFactory: IDBFactory | null;
  private readonly now: () => number;
  private readonly onUpgradeHook?: OutboxDbOptions["onUpgrade"];
  private readonly onStatusChange?: (status: OutboxStorageStatus) => void;
  private readonly onVersionChange?: () => void;
  private readonly onBlocked?: () => void;

  private db: IDBDatabase | null = null;
  private openPromise: Promise<IDBDatabase> | null = null;
  private status: OutboxStorageStatus = "ready";
  private closed = false;
  private knownInitializedAt: number | null = null;
  private pendingEvictedFlagPersist = false;
  private persistingEvictedFlag = false;

  constructor(options: OutboxDbOptions = {}) {
    this.dbName = options.dbName ?? OUTBOX_DB_NAME;
    this.version = options.version ?? OUTBOX_DB_VERSION;
    this.idbFactory =
      options.indexedDB !== undefined
        ? options.indexedDB
        : typeof indexedDB !== "undefined"
          ? indexedDB
          : null;
    this.now = options.now ?? Date.now;
    this.onUpgradeHook = options.onUpgrade;
    this.onStatusChange = options.onStatusChange;
    this.onVersionChange = options.onVersionChange;
    this.onBlocked = options.onBlocked;

    if (!this.idbFactory) {
      this.setStatus("unavailable");
    }
  }

  getStatus(): OutboxStorageStatus {
    return this.status;
  }

  isOutdated(): boolean {
    return this.status === "version_outdated";
  }

  getKnownInitializedAt(): number | null {
    return this.knownInitializedAt;
  }

  setKnownInitializedAt(ts: number | null): void {
    this.knownInitializedAt = ts;
  }

  private setStatus(next: OutboxStorageStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.onStatusChange?.(next);
  }

  async open(): Promise<IDBDatabase> {
    if (this.status === "version_outdated") {
      throw new OutboxDbError("version_outdated", "Database connection outdated by schema upgrade");
    }
    if (!this.idbFactory) {
      this.setStatus("unavailable");
      throw new OutboxDbError("unavailable", "IndexedDB is unavailable in this environment");
    }
    if (this.db && !this.closed) {
      return this.db;
    }
    if (this.openPromise) {
      return this.openPromise;
    }

    this.closed = false;
    const factory = this.idbFactory;
    let upgradeAttempted = false;
    let upgradeError: unknown = null;

    this.openPromise = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(this.dbName, this.version);
      } catch (err) {
        this.setStatus("unavailable");
        reject(new OutboxDbError("unavailable", "Failed to open IndexedDB", err));
        return;
      }

      request.onblocked = () => {
        this.setStatus("upgrade_blocked");
        this.onBlocked?.();
      };

      request.onupgradeneeded = (event) => {
        upgradeAttempted = true;
        const db = request.result;
        const tx = request.transaction;
        if (!tx) {
          upgradeError = new Error("Missing upgrade transaction");
          return;
        }
        try {
          if (!db.objectStoreNames.contains(OUTBOX_STORE_ENTRIES)) {
            const store = db.createObjectStore(OUTBOX_STORE_ENTRIES, { keyPath: "message_id" });
            store.createIndex("by_conversation_seq", ["conversation_id", "enqueue_seq"], {
              unique: false,
            });
            store.createIndex("by_state", "state", { unique: false });
            store.createIndex("by_enqueue_seq", "enqueue_seq", { unique: true });
          }
          if (!db.objectStoreNames.contains(OUTBOX_STORE_META)) {
            const metaStore = db.createObjectStore(OUTBOX_STORE_META, { keyPath: "key" });
            metaStore.put(createInitialMetaRecord(this.now(), this.version));
          } else {
            const metaStore = tx.objectStore(OUTBOX_STORE_META);
            const getReq = metaStore.get(OUTBOX_META_KEY);
            getReq.onsuccess = () => {
              const existing = getReq.result as OutboxMetaRecord | undefined;
              if (!existing) {
                metaStore.put(createInitialMetaRecord(this.now(), this.version));
              } else if (existing.schema_version !== this.version) {
                metaStore.put({ ...existing, schema_version: this.version });
              }
            };
          }
          if (this.onUpgradeHook) {
            this.onUpgradeHook(db, tx, event.oldVersion, event.newVersion);
          }
        } catch (err) {
          upgradeError = err;
          // 移行失敗時はロールバックする。DB の削除・再作成は行わない（B3 §6.2）。
          try {
            tx.abort();
          } catch {
            // already aborting
          }
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        this.db = db;
        db.onversionchange = () => {
          // 旧タブは新規書き込み・送信を停止して接続を閉じる（B3 §6.2）
          this.setStatus("version_outdated");
          this.closeInternal();
          this.onVersionChange?.();
        };
        db.onclose = () => {
          this.db = null;
          this.closed = true;
        };
        if (
          this.status !== "storage_evicted" &&
          this.status !== "write_error" &&
          this.status !== "quota_exceeded"
        ) {
          this.setStatus("ready");
        }
        resolve(db);
      };

      request.onerror = () => {
        const err = upgradeError ?? request.error ?? new Error("IndexedDB open failed");
        const status: OutboxStorageStatus = upgradeAttempted
          ? "migration_failed"
          : classifyIdbError(err, "read") === "quota_exceeded"
            ? "quota_exceeded"
            : "unavailable";
        this.setStatus(status);
        reject(new OutboxDbError(status, `IndexedDB open failed (${status})`, err));
      };
    }).finally(() => {
      this.openPromise = null;
    });

    return this.openPromise;
  }

  close(): void {
    this.closeInternal();
  }

  private closeInternal(): void {
    this.closed = true;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore close errors
      }
      this.db = null;
    }
  }

  async runTransaction<T>(
    storeNames: readonly string[],
    mode: IDBTransactionMode,
    fn: (stores: {
      outbox?: IDBObjectStore;
      meta?: IDBObjectStore;
      tx: IDBTransaction;
    }) => Promise<T>,
  ): Promise<T> {
    if (this.status === "version_outdated") {
      throw new OutboxDbError("version_outdated", "Tab is outdated due to schema versionchange");
    }
    const db = await this.open();
    if (this.isOutdated()) {
      throw new OutboxDbError("version_outdated", "Tab is outdated due to schema versionchange");
    }

    let tx: IDBTransaction;
    try {
      tx = db.transaction([...storeNames], mode);
    } catch (err) {
      const status = classifyIdbError(err, mode === "readonly" ? "read" : "write");
      this.setStatus(status);
      throw new OutboxDbError(status, "Failed to start IndexedDB transaction", err);
    }

    const txDone = waitForTransaction(tx);
    let didWrite = false;
    const markWrite = () => {
      didWrite = true;
    };
    const stores: { outbox?: IDBObjectStore; meta?: IDBObjectStore; tx: IDBTransaction } = { tx };
    if (storeNames.includes(OUTBOX_STORE_ENTRIES)) {
      const rawOutbox = tx.objectStore(OUTBOX_STORE_ENTRIES);
      stores.outbox = mode === "readonly" ? rawOutbox : trackStoreWrites(rawOutbox, markWrite);
    }
    if (storeNames.includes(OUTBOX_STORE_META)) {
      const rawMeta = tx.objectStore(OUTBOX_STORE_META);
      stores.meta = mode === "readonly" ? rawMeta : trackStoreWrites(rawMeta, markWrite);
    }

    try {
      const result = await fn(stores);
      await txDone;
      // L-02: write_error / quota_exceeded は実書き込み（put/delete/add/clear）を伴うトランザクション成功時のみ解除する
      if (mode === "readonly") {
        if (this.status === "read_error") {
          this.setStatus("ready");
        }
      } else if (didWrite) {
        if (
          this.status === "read_error" ||
          this.status === "write_error" ||
          this.status === "quota_exceeded"
        ) {
          this.setStatus("ready");
        }
      } else if (this.status === "read_error") {
        this.setStatus("ready");
      }

      // I-10: 書き込み成功機会に未永続化の storage_evicted フラグを再試行する
      if (
        mode !== "readonly" &&
        didWrite &&
        this.pendingEvictedFlagPersist &&
        !this.persistingEvictedFlag
      ) {
        await this.retryPendingEvictedFlagPersist();
      }
      return result;
    } catch (err) {
      try {
        tx.abort();
      } catch {
        // already completed or aborted
      }
      await txDone.catch(() => {});
      if (err instanceof OutboxDbError) {
        throw err;
      }
      const status = classifyIdbError(err, mode === "readonly" ? "read" : "write");
      this.setStatus(status);
      throw new OutboxDbError(status, `IndexedDB ${mode} transaction failed`, err);
    }
  }

  async readAll(): Promise<{
    entries: OutboxEntry[];
    meta: OutboxMetaRecord;
    deletionTombstones: OutboxDeletionTombstone[];
  }> {
    const result = await this.runTransaction(
      [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
      "readonly",
      async ({ outbox, meta }) => {
        if (!outbox || !meta) {
          throw new OutboxDbError("read_error", "Missing object stores");
        }
        const [rawEntries, rawMeta, rawTombstones] = await Promise.all([
          idbRequestToPromise(outbox.getAll()) as Promise<OutboxEntry[]>,
          idbRequestToPromise(meta.get(OUTBOX_META_KEY)) as Promise<OutboxMetaRecord | undefined>,
          idbRequestToPromise(meta.get(OUTBOX_TOMBSTONES_KEY)) as Promise<
            OutboxTombstonesRecord | undefined
          >,
        ]);
        return { rawEntries, rawMeta, rawTombstones };
      },
    );

    const entries = [...result.rawEntries].sort((a, b) => a.enqueue_seq - b.enqueue_seq);
    const deletionTombstones = pruneDeletionTombstones(
      result.rawTombstones?.entries ?? [],
      this.now(),
    );
    let meta = result.rawMeta;
    if (!meta) {
      // meta が消失している場合は保存領域の追い出しを検出し、消失状態を meta にも保持する（Q-03 / I-10）
      const evicted = this.knownInitializedAt !== null || this.pendingEvictedFlagPersist;
      if (evicted) {
        this.pendingEvictedFlagPersist = true;
        this.setStatus("storage_evicted");
      }
      meta = await this.ensureMetaInitialized(evicted);
    } else if (
      this.knownInitializedAt !== null &&
      meta.initialized_at !== this.knownInitializedAt &&
      entries.length === 0 &&
      meta.next_enqueue_seq === 1
    ) {
      // 既知の初期化時刻から作り直されており未達も空なら保存領域消失を検出（Q-03 / I-10）
      this.setStatus("storage_evicted");
      this.knownInitializedAt = meta.initialized_at;
      if (!meta.storage_evicted) {
        this.pendingEvictedFlagPersist = true;
        meta = await this.persistStorageEvictedFlag(meta);
      } else {
        this.pendingEvictedFlagPersist = false;
      }
    } else {
      if (meta.storage_evicted) {
        this.pendingEvictedFlagPersist = false;
        this.setStatus("storage_evicted");
      } else if (this.pendingEvictedFlagPersist) {
        // I-10: 消失検出済み・永続化未完了なら読み取り機会でも再試行する
        this.setStatus("storage_evicted");
        meta = await this.persistStorageEvictedFlag(meta);
      }
      if (this.knownInitializedAt === null) {
        this.knownInitializedAt = meta.initialized_at;
      }
    }

    return { entries, meta, deletionTombstones };
  }

  private async ensureMetaInitialized(evicted = false): Promise<OutboxMetaRecord> {
    const initialized: OutboxMetaRecord = {
      ...createInitialMetaRecord(this.now(), this.version),
      storage_evicted: evicted,
    };
    let saved = initialized;
    this.persistingEvictedFlag = true;
    try {
      await this.runTransaction([OUTBOX_STORE_META], "readwrite", async ({ meta }) => {
        if (!meta) return;
        const existing = (await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
          | OutboxMetaRecord
          | undefined;
        if (!existing) {
          await idbRequestToPromise(meta.put(initialized));
          saved = initialized;
        } else if (evicted && !existing.storage_evicted) {
          saved = { ...existing, storage_evicted: true };
          await idbRequestToPromise(meta.put(saved));
        } else {
          saved = existing;
        }
      });
      if (saved.storage_evicted) {
        this.pendingEvictedFlagPersist = false;
      }
    } finally {
      this.persistingEvictedFlag = false;
    }
    this.knownInitializedAt = saved.initialized_at;
    return saved;
  }

  private async persistStorageEvictedFlag(current: OutboxMetaRecord): Promise<OutboxMetaRecord> {
    const updated: OutboxMetaRecord = { ...current, storage_evicted: true };
    this.persistingEvictedFlag = true;
    try {
      await this.runTransaction([OUTBOX_STORE_META], "readwrite", async ({ meta }) => {
        if (!meta) return;
        const existing = (await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
          | OutboxMetaRecord
          | undefined;
        await idbRequestToPromise(meta.put({ ...(existing ?? current), storage_evicted: true }));
      });
      this.pendingEvictedFlagPersist = false;
    } catch {
      // 書き込み失敗時もメモリ上の storage_evicted 状態と再試行フラグを維持する（I-10）
      this.pendingEvictedFlagPersist = true;
      this.setStatus("storage_evicted");
    } finally {
      this.persistingEvictedFlag = false;
    }
    return updated;
  }

  private async retryPendingEvictedFlagPersist(): Promise<void> {
    if (!this.pendingEvictedFlagPersist || this.persistingEvictedFlag) return;
    this.persistingEvictedFlag = true;
    try {
      await this.runTransaction([OUTBOX_STORE_META], "readwrite", async ({ meta }) => {
        if (!meta) return;
        const existing = (await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
          | OutboxMetaRecord
          | undefined;
        if (!existing) return;
        if (!existing.storage_evicted) {
          await idbRequestToPromise(meta.put({ ...existing, storage_evicted: true }));
        }
      });
      this.pendingEvictedFlagPersist = false;
    } catch {
      this.pendingEvictedFlagPersist = true;
      this.setStatus("storage_evicted");
    } finally {
      this.persistingEvictedFlag = false;
    }
  }

  /**
   * テストまたは上位層からの保存領域消失通知用。
   */
  markStorageEvicted(): void {
    this.setStatus("storage_evicted");
  }
}
