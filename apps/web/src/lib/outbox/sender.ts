import { idbRequestToPromise, type OutboxDb, OutboxDbError } from "./db";
import type { OutboxLockManager } from "./locks";
import {
  computeBackoffMs,
  createInitialMetaRecord,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_IDB_POLL_INTERVAL_MS,
  DEFAULT_PROLONGED_FAILURE_THRESHOLD_MS,
  isValidSaveAck,
  OUTBOX_LOCK_NAME,
  OUTBOX_META_KEY,
  OUTBOX_STORE_ENTRIES,
  OUTBOX_STORE_META,
  type OutboxBroadcastMessage,
  type OutboxEntry,
  type OutboxErrorClass,
  type OutboxHttpResponse,
  type OutboxMetaRecord,
  type OutboxSaveAck,
  type OutboxTransport,
} from "./types";

/**
 * Retry-After ヘッダを解釈して解除時刻（Unix ms）を返す（B3 §6.1）。
 * - 非負の整数秒 → nowMs + seconds * 1000
 * - 有効な HTTP 日付 → 未来ならその時刻、過去なら nowMs（経過済み）
 * - 欠落・不正値 → null（呼び出し側は通常バックオフのみ適用）
 */
export function parseRetryAfter(
  rawHeader: string | null | undefined,
  nowMs: number,
): number | null {
  if (rawHeader == null) return null;
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
    return nowMs + seconds * 1000;
  }

  // 負数や小数などの純粋数値文字列は HTTP 日付として誤解釈させない
  if (/^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
    return null;
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return null;
  }
  return Math.max(parsedMs, nowMs);
}

function getHeaderCaseInsensitive(
  headers: OutboxHttpResponse["headers"],
  name: string,
): string | null {
  if (!headers) return null;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get(name);
  }
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
    if (k.toLowerCase() === lower && typeof v === "string") {
      return v;
    }
  }
  return null;
}

function extractServerErrorInfo(body: unknown): { code: string | null; message: string | null } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { code: null, message: null };
  }
  const obj = body as Record<string, unknown>;
  const code =
    typeof obj.error === "string" ? obj.error : typeof obj.code === "string" ? obj.code : null;
  const message =
    typeof obj.message === "string"
      ? obj.message
      : typeof obj.detail === "string"
        ? obj.detail
        : null;
  return { code, message };
}

export type ClassifiedResponse =
  | { readonly kind: "acked"; readonly ack: OutboxSaveAck }
  | {
      readonly kind: "failed_permanent";
      readonly errorClass: OutboxErrorClass;
      readonly errorCode: string | null;
      readonly errorMessage: string | null;
    }
  | {
      readonly kind: "paused_auth";
      readonly errorCode: string | null;
      readonly errorMessage: string | null;
    }
  | {
      readonly kind: "rate_limited";
      readonly retryAfterUntil: number | null;
    }
  | {
      readonly kind: "temp_failure";
      readonly errorClass: OutboxErrorClass;
      readonly acceptanceUnknown: boolean;
      readonly errorCode: string | null;
      readonly errorMessage: string | null;
    };

export function classifyHttpResponse(
  response: OutboxHttpResponse,
  expectedMessageId: string,
  nowMs: number,
): ClassifiedResponse {
  const { status, body, headers } = response;
  const { code, message } = extractServerErrorInfo(body);

  if (status === 200 || status === 201) {
    if (isValidSaveAck(body, expectedMessageId)) {
      return { kind: "acked", ack: body };
    }
    return {
      kind: "temp_failure",
      errorClass: "invalid_ack",
      acceptanceUnknown: true,
      errorCode: code,
      errorMessage: "保存 ACK を検証できませんでした",
    };
  }

  if (status === 409) {
    return {
      kind: "failed_permanent",
      errorClass: "http_409",
      errorCode: code,
      errorMessage: message,
    };
  }

  if (status === 429) {
    const rawRetryAfter = getHeaderCaseInsensitive(headers, "Retry-After");
    return {
      kind: "rate_limited",
      retryAfterUntil: parseRetryAfter(rawRetryAfter, nowMs),
    };
  }

  if (status === 401) {
    return {
      kind: "paused_auth",
      errorCode: code,
      errorMessage: message,
    };
  }

  if (status === 403) {
    return {
      kind: "failed_permanent",
      errorClass: "http_403",
      errorCode: code,
      errorMessage: message,
    };
  }

  if (status === 400 || status === 422) {
    return {
      kind: "failed_permanent",
      errorClass: status === 400 ? "http_400" : "http_422",
      errorCode: code,
      errorMessage: message,
    };
  }

  if (status >= 400 && status < 500) {
    return {
      kind: "failed_permanent",
      errorClass: "http_4xx_other",
      errorCode: code,
      errorMessage: message,
    };
  }

  // 5xx およびその他（表外サーバー応答）は一時障害・受付結果未確認として再送
  return {
    kind: "temp_failure",
    errorClass: "http_5xx",
    acceptanceUnknown: true,
    errorCode: code,
    errorMessage: message,
  };
}

/**
 * 送信対象エントリの選出（B3 §5）。
 * - 同一会話は enqueue_seq 順（先行が acked になるまで後続を送らない）
 * - failed_permanent / paused_auth は同一会話の後続を止める
 * - 各会話の先頭のうち送信可能なものから enqueue_seq 最小の1件を選ぶ
 */
export function selectNextSendableEntry(
  entries: readonly OutboxEntry[],
  meta: OutboxMetaRecord,
  nowMs: number,
): { readonly entry: OutboxEntry | null; readonly nextWakeAt: number | null } {
  if (meta.auth_paused || meta.logged_out || meta.prolonged_failure_paused) {
    return { entry: null, nextWakeAt: null };
  }
  if (meta.rate_limit_until !== null && meta.rate_limit_until > nowMs) {
    return { entry: null, nextWakeAt: meta.rate_limit_until };
  }

  const byConversation = new Map<string, OutboxEntry[]>();
  for (const entry of entries) {
    if (entry.state === "acked") continue;
    let list = byConversation.get(entry.conversation_id);
    if (!list) {
      list = [];
      byConversation.set(entry.conversation_id, list);
    }
    list.push(entry);
  }

  let best: OutboxEntry | null = null;
  let earliestWait: number | null = null;

  for (const list of byConversation.values()) {
    list.sort((a, b) => a.enqueue_seq - b.enqueue_seq);
    const head = list[0];
    if (head?.state !== "queued") continue;

    if (head.next_attempt_at === null || head.next_attempt_at <= nowMs) {
      if (!best || head.enqueue_seq < best.enqueue_seq) {
        best = head;
      }
    } else if (earliestWait === null || head.next_attempt_at < earliestWait) {
      earliestWait = head.next_attempt_at;
    }
  }

  return { entry: best, nextWakeAt: best ? null : earliestWait };
}

interface PendingPostSendCommit {
  readonly messageId: string;
  readonly conversationId: string;
  readonly attemptAuthGeneration: number;
  readonly classified: ClassifiedResponse;
  readonly observedAt: number;
}

export interface VisibilitySource {
  readonly visibilityState: DocumentVisibilityState;
  addVisibilityListener(cb: () => void): () => void;
}

export interface OnlineSource {
  addOnlineListener(cb: () => void): () => void;
}

export interface OutboxSenderOptions {
  readonly db: OutboxDb;
  readonly lockManager: OutboxLockManager;
  readonly transport: OutboxTransport;
  readonly lockName?: string;
  readonly httpTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly prolongedFailureThresholdMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly now?: () => number;
  readonly visibilitySource?: VisibilitySource;
  readonly onlineSource?: OnlineSource;
  readonly onLeaderChange?: (isLeader: boolean) => void;
  readonly onPendingAckCommitCountChange?: (count: number) => void;
  readonly onCommitted?: (
    reason: OutboxBroadcastMessage["reason"],
    conversationId?: string,
  ) => void;
  readonly onReconcileAcked?: (ackedEntries: readonly OutboxEntry[]) => Promise<void>;
}

function createDefaultVisibilitySource(): VisibilitySource {
  return {
    get visibilityState(): DocumentVisibilityState {
      if (typeof document === "undefined") return "visible";
      return document.visibilityState;
    },
    addVisibilityListener(cb: () => void) {
      if (typeof document === "undefined") return () => {};
      document.addEventListener("visibilitychange", cb);
      return () => document.removeEventListener("visibilitychange", cb);
    },
  };
}

function createDefaultOnlineSource(): OnlineSource {
  return {
    addOnlineListener(cb: () => void) {
      if (typeof window === "undefined") return () => {};
      window.addEventListener("online", cb);
      return () => window.removeEventListener("online", cb);
    },
  };
}

/**
 * 送信主体（B3 §2・§4・§5・§6・§8・§12）。
 * Web Locks で選ばれた単一タブの単一ループだけが送信する。
 * 送信中でないリーダーはタブ非表示時にロックを手放し、可視復帰後に再取得を試みる。
 */
export class OutboxSender {
  private readonly db: OutboxDb;
  private readonly lockManager: OutboxLockManager;
  private readonly transport: OutboxTransport;
  private readonly lockName: string;
  private readonly httpTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly prolongedFailureThresholdMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly now: () => number;
  private readonly visibilitySource: VisibilitySource;
  private readonly onlineSource: OnlineSource;
  private readonly onLeaderChange?: (isLeader: boolean) => void;
  private readonly onPendingAckCommitCountChange?: (count: number) => void;
  private readonly onCommitted?: (
    reason: OutboxBroadcastMessage["reason"],
    conversationId?: string,
  ) => void;
  private readonly onReconcileAcked?: (ackedEntries: readonly OutboxEntry[]) => Promise<void>;

  private started = false;
  private stopped = false;
  private isLeader = false;
  private requestingLock = false;
  private inFlightSend = false;
  private releaseAfterSend = false;
  private lockAbortController: AbortController | null = null;
  private activeSendAbortController: AbortController | null = null;
  private wakeResolvers: Array<() => void> = [];
  private pendingCommit: PendingPostSendCommit | null = null;
  private unsubVisibility: (() => void) | null = null;
  private unsubOnline: (() => void) | null = null;

  constructor(options: OutboxSenderOptions) {
    this.db = options.db;
    this.lockManager = options.lockManager;
    this.transport = options.transport;
    this.lockName = options.lockName ?? OUTBOX_LOCK_NAME;
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_IDB_POLL_INTERVAL_MS;
    this.prolongedFailureThresholdMs =
      options.prolongedFailureThresholdMs ?? DEFAULT_PROLONGED_FAILURE_THRESHOLD_MS;
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    this.now = options.now ?? Date.now;
    this.visibilitySource = options.visibilitySource ?? createDefaultVisibilitySource();
    this.onlineSource = options.onlineSource ?? createDefaultOnlineSource();
    this.onLeaderChange = options.onLeaderChange;
    this.onPendingAckCommitCountChange = options.onPendingAckCommitCountChange;
    this.onCommitted = options.onCommitted;
    this.onReconcileAcked = options.onReconcileAcked;
  }

  getIsLeader(): boolean {
    return this.isLeader;
  }

  getPendingCommitCount(): number {
    return this.pendingCommit ? 1 : 0;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;

    if (!this.lockManager.isAvailable) {
      return;
    }

    this.unsubVisibility = this.visibilitySource.addVisibilityListener(() => {
      this.handleVisibilityChange();
    });
    this.unsubOnline = this.onlineSource.addOnlineListener(() => {
      void this.handleOnline();
    });

    if (this.visibilitySource.visibilityState !== "hidden") {
      this.ensureLockRequested();
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubVisibility?.();
    this.unsubVisibility = null;
    this.unsubOnline?.();
    this.unsubOnline = null;
    this.activeSendAbortController?.abort();
    this.activeSendAbortController = null;
    this.lockAbortController?.abort();
    this.lockAbortController = null;
    this.wake();
  }

  /**
   * 旧タブ停止（versionchange）時など、新規送信を直ちに止める。
   */
  haltForOutdatedVersion(): void {
    this.stop();
  }

  wake(): void {
    const resolvers = this.wakeResolvers;
    this.wakeResolvers = [];
    for (const r of resolvers) {
      r();
    }
  }

  private isHidden(): boolean {
    return this.visibilitySource.visibilityState === "hidden";
  }

  private setLeader(next: boolean): void {
    if (this.isLeader === next) return;
    this.isLeader = next;
    this.onLeaderChange?.(next);
  }

  private setPendingCommit(next: PendingPostSendCommit | null): void {
    this.pendingCommit = next;
    this.onPendingAckCommitCountChange?.(next ? 1 : 0);
  }

  private handleVisibilityChange(): void {
    if (this.stopped || !this.lockManager.isAvailable) return;
    const isHidden = this.visibilitySource.visibilityState === "hidden";
    if (isHidden) {
      // 送信中でないリーダーはタブ非表示でロックを手放す（B3 §12 本人決定）
      if (this.isLeader) {
        if (!this.inFlightSend) {
          this.releaseAfterSend = true;
          this.wake();
        } else {
          this.releaseAfterSend = true;
        }
      } else if (this.requestingLock) {
        // ロック待機中も非表示なら取り下げ、可視復帰時に再取得する
        this.lockAbortController?.abort();
        this.lockAbortController = null;
      }
    } else {
      // 可視復帰時にロック再取得と再確認を試みる
      this.releaseAfterSend = false;
      this.ensureLockRequested();
      this.wake();
    }
  }

  async handleOnline(): Promise<void> {
    if (this.stopped || this.db.isOutdated() || !this.lockManager.isAvailable) return;
    try {
      const changed = await this.db.runTransaction(
        [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
        "readwrite",
        async ({ outbox, meta }) => {
          if (!outbox || !meta) return false;
          const currentMeta = (await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
            | OutboxMetaRecord
            | undefined;
          if (!currentMeta) return false;
          // 認証停止・ログアウト・長期障害停止は online 復帰で解除しない（B3 §5・仕上げ §1）
          if (
            currentMeta.auth_paused ||
            currentMeta.logged_out ||
            currentMeta.prolonged_failure_paused
          ) {
            return false;
          }
          const entries = (await idbRequestToPromise(outbox.getAll())) as OutboxEntry[];
          let updated = false;
          for (const entry of entries) {
            // 429 待機は共有の停止期限を維持する（B3 §5）
            if (
              entry.state === "queued" &&
              entry.next_attempt_at !== null &&
              entry.last_error_class !== "http_429"
            ) {
              await idbRequestToPromise(outbox.put({ ...entry, next_attempt_at: null }));
              updated = true;
            }
          }
          return updated;
        },
      );
      if (changed) {
        this.onCommitted?.("state_changed");
      }
    } catch {
      // IDB 障害時はそのまま維持し、次の復旧契機で再確認する
    }
    this.wake();
  }

  private ensureLockRequested(): void {
    if (this.stopped || this.requestingLock || this.isLeader || !this.lockManager.isAvailable) {
      return;
    }
    if (this.db.isOutdated()) return;

    this.requestingLock = true;
    const controller = new AbortController();
    this.lockAbortController = controller;

    void this.lockManager
      .requestExclusive(
        this.lockName,
        async (releaseSignal) => {
          this.requestingLock = false;
          if (this.stopped || this.db.isOutdated()) return;
          if (this.visibilitySource.visibilityState === "hidden") return;

          this.releaseAfterSend = false;
          this.setLeader(true);
          try {
            await this.runLeaderLoop(releaseSignal);
          } finally {
            this.setLeader(false);
          }
        },
        controller.signal,
      )
      .catch(() => {
        // ロック待機の中断やエラー時は安全に終了
      })
      .finally(() => {
        if (this.lockAbortController === controller) {
          this.lockAbortController = null;
        }
        this.requestingLock = false;
        // まだ稼働中で可視状態、かつ停止していない場合は再取得を試みる
        if (
          !this.stopped &&
          !this.isLeader &&
          !this.db.isOutdated() &&
          this.visibilitySource.visibilityState !== "hidden"
        ) {
          setTimeout(() => {
            if (
              !this.stopped &&
              !this.isLeader &&
              !this.db.isOutdated() &&
              this.visibilitySource.visibilityState !== "hidden"
            ) {
              this.ensureLockRequested();
            }
          }, 50);
        }
      });
  }

  private async runLeaderLoop(releaseSignal: AbortSignal): Promise<void> {
    const onRelease = () => this.wake();
    releaseSignal.addEventListener("abort", onRelease, { once: true });

    try {
      // リーダー取得直後に IDB を読み直し、残存 sending を受付不明の一時失敗として回復（B3 §4）
      await this.recoverDanglingSendingEntries();

      while (!this.stopped && !releaseSignal.aborted && !this.db.isOutdated()) {
        if (this.releaseAfterSend || this.isHidden()) {
          break;
        }

        // 送信後の IDB 記録失敗が残っている場合、再 POST より記録の再試行を優先（B3 §6.2）
        if (this.pendingCommit) {
          const committed = await this.flushPendingCommit();
          if (!committed) {
            await this.waitUntilWakeOrTimeout(this.pollIntervalMs, releaseSignal);
            continue;
          }
        }

        let snapshot: { entries: OutboxEntry[]; meta: OutboxMetaRecord };
        try {
          snapshot = await this.db.readAll();
        } catch {
          // IDB 読み出し失敗時は次の HTTP 送信を止め、定期再確認・復帰・手動再試行で回復を待つ
          await this.waitUntilWakeOrTimeout(this.pollIntervalMs, releaseSignal);
          continue;
        }

        // acked エントリの確定一覧照合（B3 §8）
        const ackedEntries = snapshot.entries.filter(
          (e) => e.state === "acked" && e.save_ack !== null && !e.reconcile_failed,
        );
        if (ackedEntries.length > 0 && this.onReconcileAcked) {
          try {
            await this.onReconcileAcked(ackedEntries);
          } catch {
            // 照合失敗時は保持し、次回再試行する
          }
        }

        if (this.stopped || releaseSignal.aborted || this.db.isOutdated()) {
          break;
        }

        const nowMs = this.now();
        const { entry, nextWakeAt } = selectNextSendableEntry(
          snapshot.entries,
          snapshot.meta,
          nowMs,
        );

        if (!entry) {
          if (this.releaseAfterSend || this.isHidden()) {
            break;
          }
          const delayMs =
            nextWakeAt !== null
              ? Math.max(0, Math.min(nextWakeAt - nowMs, this.pollIntervalMs))
              : this.pollIntervalMs;
          await this.waitUntilWakeOrTimeout(delayMs, releaseSignal);
          continue;
        }

        await this.processEntry(entry, releaseSignal);
      }
    } finally {
      releaseSignal.removeEventListener("abort", onRelease);
    }
  }

  /**
   * リーダー引き継ぎ時、残存 sending を受付不明の一時失敗として queued に戻す（B3 §4）。
   * 連続一時失敗回数と next_attempt_at を last_attempt_at から進めてから再送する。
   */
  private async recoverDanglingSendingEntries(): Promise<void> {
    try {
      const recovered = await this.db.runTransaction(
        [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
        "readwrite",
        async ({ outbox, meta }) => {
          if (!outbox || !meta) return false;
          const entries = (await idbRequestToPromise(outbox.getAll())) as OutboxEntry[];
          const sendingEntries = entries.filter((e) => e.state === "sending");
          if (sendingEntries.length === 0) return false;

          const nowMs = this.now();
          let currentMeta =
            ((await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
              | OutboxMetaRecord
              | undefined) ?? createInitialMetaRecord(nowMs);
          let metaChanged = false;

          for (const entry of sendingEntries) {
            const baseTime = entry.last_attempt_at ?? nowMs;
            const consecutive = entry.consecutive_temp_failures + 1;
            const startedAt = entry.temp_failure_started_at ?? baseTime;
            const backoffMs = computeBackoffMs(consecutive, this.backoffBaseMs, this.backoffMaxMs);
            const nextAttemptAt = baseTime + backoffMs;

            const updatedEntry: OutboxEntry = {
              ...entry,
              state: "queued",
              last_error_class: "leader_takeover",
              last_error_code: null,
              last_error_message: "前回の送信結果を確認中",
              acceptance_unknown: true,
              consecutive_temp_failures: consecutive,
              temp_failure_started_at: startedAt,
              next_attempt_at: nextAttemptAt,
              attempt_auth_generation: null,
            };
            await idbRequestToPromise(outbox.put(updatedEntry));

            if (
              !currentMeta.prolonged_failure_paused &&
              nowMs - startedAt >= this.prolongedFailureThresholdMs
            ) {
              currentMeta = {
                ...currentMeta,
                prolonged_failure_paused: true,
                prolonged_failure_paused_at: nowMs,
                prolonged_failure_entry_id: entry.message_id,
              };
              metaChanged = true;
            }
          }

          if (metaChanged) {
            await idbRequestToPromise(meta.put(currentMeta));
          }
          return true;
        },
      );

      if (recovered) {
        this.onCommitted?.("state_changed");
      }
    } catch {
      // 読み書き失敗時はループ側で再試行する
    }
  }

  private async processEntry(candidate: OutboxEntry, releaseSignal: AbortSignal): Promise<void> {
    // 1. 試行開始を IDB にコミット（HTTP 送信直前）。失敗したらリクエストを開始しない（B3 §6.2）
    let startedEntry: OutboxEntry | null = null;
    try {
      startedEntry = await this.db.runTransaction(
        [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
        "readwrite",
        async ({ outbox, meta }) => {
          if (!outbox || !meta) return null;
          const currentMeta = (await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
            | OutboxMetaRecord
            | undefined;
          const nowMs = this.now();
          if (
            !currentMeta ||
            currentMeta.auth_paused ||
            currentMeta.logged_out ||
            currentMeta.prolonged_failure_paused ||
            (currentMeta.rate_limit_until !== null && currentMeta.rate_limit_until > nowMs)
          ) {
            return null;
          }
          const latest = (await idbRequestToPromise(outbox.get(candidate.message_id))) as
            | OutboxEntry
            | undefined;
          if (latest?.state !== "queued") {
            return null;
          }
          if (latest.next_attempt_at !== null && latest.next_attempt_at > nowMs) {
            return null;
          }

          const sending: OutboxEntry = {
            ...latest,
            state: "sending",
            attempt_count: latest.attempt_count + 1,
            last_attempt_at: nowMs,
            attempt_auth_generation: currentMeta.auth_generation,
          };
          await idbRequestToPromise(outbox.put(sending));
          return sending;
        },
      );
    } catch {
      // 送信前の IDB 更新に失敗した場合は HTTP リクエストを開始しない
      await this.waitUntilWakeOrTimeout(this.pollIntervalMs, releaseSignal);
      return;
    }

    if (!startedEntry) {
      return;
    }

    this.onCommitted?.("state_changed", startedEntry.conversation_id);

    // 2. HTTP 送信（15 秒タイムアウト）
    this.inFlightSend = true;
    const sendAbortController = new AbortController();
    this.activeSendAbortController = sendAbortController;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      sendAbortController.abort();
    }, this.httpTimeoutMs);

    let classified: ClassifiedResponse;
    try {
      const response = await this.transport.sendMessage(
        startedEntry.conversation_id,
        startedEntry.request,
        { signal: sendAbortController.signal },
      );
      classified = classifyHttpResponse(response, startedEntry.message_id, this.now());
    } catch (err) {
      if (this.stopped && !timedOut) {
        // タブ終了・停止による中断は IDB に書かず（前リーダー喪失として次リーダーに引き継ぐ）終了
        return;
      }
      classified = {
        kind: "temp_failure",
        errorClass: timedOut ? "timeout" : "network",
        acceptanceUnknown: true,
        errorCode: null,
        errorMessage: timedOut
          ? "送信がタイムアウトしました"
          : err instanceof Error
            ? err.message
            : "通信エラーが発生しました",
      };
    } finally {
      clearTimeout(timeoutId);
      if (this.activeSendAbortController === sendAbortController) {
        this.activeSendAbortController = null;
      }
      this.inFlightSend = false;
    }

    if (this.stopped || this.db.isOutdated()) {
      return;
    }

    const commitPayload: PendingPostSendCommit = {
      messageId: startedEntry.message_id,
      conversationId: startedEntry.conversation_id,
      attemptAuthGeneration: startedEntry.attempt_auth_generation ?? 1,
      classified,
      observedAt: this.now(),
    };

    const committed = await this.applyPostSendCommit(commitPayload);
    if (!committed) {
      // 送信後の IDB 更新失敗：同一リーダーが応答を保持できる間は記録の再試行を優先（B3 §6.2）
      this.setPendingCommit(commitPayload);
    }
  }

  private async flushPendingCommit(): Promise<boolean> {
    if (!this.pendingCommit) return true;
    const ok = await this.applyPostSendCommit(this.pendingCommit);
    if (ok) {
      this.setPendingCommit(null);
    }
    return ok;
  }

  private async applyPostSendCommit(commit: PendingPostSendCommit): Promise<boolean> {
    try {
      const result = await this.db.runTransaction(
        [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
        "readwrite",
        async ({ outbox, meta }) => {
          if (!outbox || !meta) {
            throw new OutboxDbError("write_error", "Missing object stores");
          }
          const currentEntry = (await idbRequestToPromise(outbox.get(commit.messageId))) as
            | OutboxEntry
            | undefined;
          if (!currentEntry) {
            return { updated: false };
          }
          let currentMeta =
            ((await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
              | OutboxMetaRecord
              | undefined) ?? createInitialMetaRecord(commit.observedAt);
          let metaChanged = false;

          const nowMs = commit.observedAt;
          let nextEntry: OutboxEntry;

          switch (commit.classified.kind) {
            case "acked": {
              nextEntry = {
                ...currentEntry,
                state: "acked",
                save_ack: commit.classified.ack,
                acceptance_unknown: false,
                last_error_class: null,
                last_error_code: null,
                last_error_message: null,
                consecutive_temp_failures: 0,
                temp_failure_started_at: null,
                next_attempt_at: null,
                attempt_auth_generation: null,
                reconcile_failed: false,
              };
              break;
            }
            case "failed_permanent": {
              // acceptance_unknown は一度立てたら acked 遷移または削除まで下げない（B3 §3・§6.1）
              nextEntry = {
                ...currentEntry,
                state: "failed_permanent",
                last_error_class: commit.classified.errorClass,
                last_error_code: commit.classified.errorCode,
                last_error_message: commit.classified.errorMessage,
                next_attempt_at: null,
                attempt_auth_generation: null,
              };
              break;
            }
            case "paused_auth": {
              // 遅延 401 ガード（B3 §3・§8）：世代が進んでいれば paused_auth に戻さず同一要求で再試行
              if (currentMeta.auth_generation > commit.attemptAuthGeneration) {
                nextEntry = {
                  ...currentEntry,
                  state: "queued",
                  next_attempt_at: null,
                  attempt_auth_generation: null,
                };
              } else {
                nextEntry = {
                  ...currentEntry,
                  state: "paused_auth",
                  last_error_class: "http_401",
                  last_error_code: commit.classified.errorCode,
                  last_error_message:
                    commit.classified.errorMessage ?? "セッションの有効期限が切れました",
                  next_attempt_at: null,
                  attempt_auth_generation: null,
                };
                if (!currentMeta.auth_paused) {
                  currentMeta = { ...currentMeta, auth_paused: true };
                  metaChanged = true;
                }
              }
              break;
            }
            case "rate_limited": {
              const consecutive = currentEntry.consecutive_temp_failures + 1;
              const startedAt = currentEntry.temp_failure_started_at ?? nowMs;
              const backoffUntil =
                nowMs + computeBackoffMs(consecutive, this.backoffBaseMs, this.backoffMaxMs);
              // 通常バックオフと有効な Retry-After のうち遅い方。30 秒上限でサーバー指定期限を短縮しない（B3 §6.1）
              const effectiveUntil =
                commit.classified.retryAfterUntil !== null
                  ? Math.max(backoffUntil, commit.classified.retryAfterUntil)
                  : backoffUntil;

              nextEntry = {
                ...currentEntry,
                state: "queued",
                last_error_class: "http_429",
                last_error_code: "rate_limited",
                last_error_message: "送信制限による再試行待ち",
                consecutive_temp_failures: consecutive,
                temp_failure_started_at: startedAt,
                next_attempt_at: effectiveUntil,
                attempt_auth_generation: null,
              };

              const nextRateLimitUntil =
                currentMeta.rate_limit_until !== null
                  ? Math.max(currentMeta.rate_limit_until, effectiveUntil)
                  : effectiveUntil;
              if (nextRateLimitUntil !== currentMeta.rate_limit_until) {
                currentMeta = { ...currentMeta, rate_limit_until: nextRateLimitUntil };
                metaChanged = true;
              }

              if (
                !currentMeta.prolonged_failure_paused &&
                nowMs - startedAt >= this.prolongedFailureThresholdMs
              ) {
                currentMeta = {
                  ...currentMeta,
                  prolonged_failure_paused: true,
                  prolonged_failure_paused_at: nowMs,
                  prolonged_failure_entry_id: currentEntry.message_id,
                };
                metaChanged = true;
              }
              break;
            }
            case "temp_failure": {
              const consecutive = currentEntry.consecutive_temp_failures + 1;
              const startedAt = currentEntry.temp_failure_started_at ?? nowMs;
              const backoffMs = computeBackoffMs(
                consecutive,
                this.backoffBaseMs,
                this.backoffMaxMs,
              );
              const nextAttemptAt = nowMs + backoffMs;

              nextEntry = {
                ...currentEntry,
                state: "queued",
                last_error_class: commit.classified.errorClass,
                last_error_code: commit.classified.errorCode,
                last_error_message: commit.classified.errorMessage,
                acceptance_unknown:
                  currentEntry.acceptance_unknown || commit.classified.acceptanceUnknown,
                consecutive_temp_failures: consecutive,
                temp_failure_started_at: startedAt,
                next_attempt_at: nextAttemptAt,
                attempt_auth_generation: null,
              };

              if (
                !currentMeta.prolonged_failure_paused &&
                nowMs - startedAt >= this.prolongedFailureThresholdMs
              ) {
                currentMeta = {
                  ...currentMeta,
                  prolonged_failure_paused: true,
                  prolonged_failure_paused_at: nowMs,
                  prolonged_failure_entry_id: currentEntry.message_id,
                };
                metaChanged = true;
              }
              break;
            }
          }

          await idbRequestToPromise(outbox.put(nextEntry));
          if (metaChanged) {
            await idbRequestToPromise(meta.put(currentMeta));
          }
          return { updated: true };
        },
      );

      if (result.updated) {
        this.onCommitted?.("state_changed", commit.conversationId);
      }
      return true;
    } catch {
      return false;
    }
  }

  private waitUntilWakeOrTimeout(ms: number, releaseSignal: AbortSignal): Promise<void> {
    if (this.stopped || releaseSignal.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const idx = this.wakeResolvers.indexOf(finish);
        if (idx >= 0) this.wakeResolvers.splice(idx, 1);
        resolve();
      };
      this.wakeResolvers.push(finish);
      const timer = setTimeout(finish, Math.max(0, ms));
    });
  }
}
