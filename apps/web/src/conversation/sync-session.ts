import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { useOutboxEngine } from "../frame";
import type { ConfirmedMessage, ConversationDisplayState, OutboxEngine } from "../lib/outbox";
import { observeProposalCommit } from "../tasks/proposal-arrival";
import { type CancelJobReceipt, ConversationApiError, syncConversationApi } from "./api";
import { getJobStatusPresentation } from "./labels";
import { conversationSessionStore } from "./store";
import type {
  CompletedJobNotice,
  ConversationSyncResponse,
  SyncJobSnapshot,
  SyncSummary,
  ThreadReplyCountEntry,
} from "./types";
import {
  getSharedWebSyncClient,
  type LiveProgressFrame,
  type WebSyncClient,
  type WebSyncHealth,
} from "./web-sync-client";

/** /sync が別単位で追加するライブ進捗比較用フィールド（未実装 Worker では欠落しうるため任意）。 */
type LiveProgressSyncFields = {
  readonly live_generation?: number | null;
  readonly live_seq?: number | null;
  readonly job_generation?: number | null;
};

type SyncJobSnapshotWithLive = SyncJobSnapshot & LiveProgressSyncFields;

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** 進行中ポーリングの速い相（活動直後）の間隔 */
export const ACTIVE_SYNC_POLL_FAST_MS = 1_000;
/** 進行中ポーリングの遅い相（活動から時間が経った後）の間隔 */
export const ACTIVE_SYNC_POLL_SLOW_MS = 2_000;
/** 活動からこの時間内は速い相にする */
export const ACTIVE_SYNC_POLL_FAST_WINDOW_MS = 20_000;
/** 自分の投稿の ack 受領後、summary フラグに依らずポーリングを続ける安全弁の長さ */
export const OWN_POST_POLL_GUARD_MS = 30_000;
/** 健全・劣化の両状態で残す照合ポーリングの間隔 */
export const SYNC_RECONCILE_INTERVAL_MS = 30_000;
/** 購読 ack を待つ上限 */
export const WEB_SYNC_ACK_TIMEOUT_MS = 5_000;
const MAX_CATCHUP_PAGES = 50;

const WORKING_STATUSES = new Set(["queued", "running", "handoff"]);

type WebSyncMode = "off" | "shadow" | "primary";

function resolveWebSyncMode(): WebSyncMode {
  // ビルド時 env は `import.meta.env.VITE_WEB_SYNC_MODE` の直接参照で読む。
  // 別名（const meta = import.meta）経由だと Vite の静的置換が効かず、
  // 本番ビルドで常に undefined → off 固定になる（2026-12-27 実測で確認）。
  const value = import.meta.env?.VITE_WEB_SYNC_MODE;
  return value === "shadow" || value === "primary" ? value : "off";
}

function isDisplayRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function minimumDisplayRevision(values: readonly unknown[]): number | null {
  if (!Array.isArray(values) || values.length === 0) return null;
  let smallest = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    // 欠落・暗黙変換可能な値・小数・安全範囲外は観測値として扱わない。
    if (!Object.prototype.hasOwnProperty.call(values, i) || !isDisplayRevision(value)) {
      return null;
    }
    smallest = Math.min(smallest, value);
  }
  return smallest;
}

interface DisplayPair<T> {
  readonly display: T;
  readonly revision: number;
}

type DisplayAdoptionResult<T> =
  | { readonly adopted: true; readonly pair: DisplayPair<T>; readonly reason: "adopted" }
  | {
      readonly adopted: false;
      readonly pair: DisplayPair<T> | null;
      readonly reason:
        | "incomplete"
        | "invalid_revision"
        | "no_base"
        | "revision_mismatch"
        | "invalid_kind"
        | "missing_display";
    };

function adoptDisplayCandidate<T>(
  previous: DisplayPair<T> | null,
  candidate: {
    readonly complete: boolean;
    readonly kind: "full" | "incremental";
    readonly pageRevisions: readonly unknown[];
    readonly display: T;
  } | null,
): DisplayAdoptionResult<T> {
  const reject = (
    reason: Extract<DisplayAdoptionResult<T>, { readonly adopted: false }>["reason"],
  ): DisplayAdoptionResult<T> => ({ adopted: false, pair: previous, reason });
  if (!candidate || candidate.complete !== true) return reject("incomplete");
  if (candidate.kind !== "full" && candidate.kind !== "incremental") {
    return reject("invalid_kind");
  }
  if (
    !Object.prototype.hasOwnProperty.call(candidate, "display") ||
    candidate.display === undefined
  ) {
    return reject("missing_display");
  }
  const least = minimumDisplayRevision(candidate.pageRevisions);
  if (least === null) return reject("invalid_revision");
  if (candidate.kind === "incremental") {
    if (previous === null || !isDisplayRevision(previous.revision)) {
      return reject("no_base");
    }
    // 増分では最終ページや最小値だけでなく、全ページが保持値と一致する必要がある。
    if (!candidate.pageRevisions.every((r) => r === previous.revision)) {
      return reject("revision_mismatch");
    }
    return {
      adopted: true,
      pair: Object.freeze({ display: candidate.display, revision: previous.revision }),
      reason: "adopted",
    };
  }
  // 保持値を変更できるのは全件読み（full）の採用経路だけ。
  return {
    adopted: true,
    pair: Object.freeze({ display: candidate.display, revision: least }),
    reason: "adopted",
  };
}

export interface ConversationSyncSessionState {
  readonly displayState: ConversationDisplayState;
  readonly jobSnapshots: readonly SyncJobSnapshot[];
  readonly summary: SyncSummary;
  readonly threadReplyCounts: Readonly<Record<string, ThreadReplyCountEntry>>;
  readonly hasLoadedOnce: boolean;
  readonly isSyncing: boolean;
  readonly syncError: string | null;
  readonly lastFetchedAt: string | null;
  readonly lastFetchedAtMs: number | null;
  readonly hasCaughtUpToBoundary: boolean;
  readonly completedNotices: readonly CompletedJobNotice[];
  readonly pendingBodies: boolean;
  readonly bodyReadActive: boolean;
  readonly pendingOperations: ReadonlyMap<string, JobOperationFeedback>;
  readonly jobRefusals: ReadonlyMap<string, string>;
  readonly dismissCompletedNotice: (jobId: string) => void;
  readonly syncNow: (options?: SyncOptions) => Promise<boolean>;
  readonly onViewportScroll: () => void;
}

interface SyncOptions {
  readonly forceReset?: boolean;
  readonly targetTurn?: number;
}
type Snapshot = Omit<
  ConversationSyncSessionState,
  "syncNow" | "dismissCompletedNotice" | "onViewportScroll"
>;
type Observer = { turns: () => readonly number[]; visible: () => boolean };
type Batch = {
  reset: boolean;
  turns: Set<number>;
  waiters: Array<(ok: boolean) => void>;
};
export type JobOperationOutcome =
  | { readonly kind: "accepted"; readonly cancellation?: CancelJobReceipt }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "unknown" };

export type JobOperationFeedback = {
  readonly outcome: JobOperationOutcome | null;
  readonly syncFailed: boolean;
};

type Operation = {
  before: SyncJobSnapshot;
  readAfter: number;
  feedback: JobOperationFeedback;
  action: "cancel" | "reject" | "confirm-handoff";
};

function operationReflected(op: Operation, job: SyncJobSnapshot) {
  if (job.message_id !== op.before.message_id || job.turn_seq !== op.before.turn_seq) return false;
  // 同じ秒の状態変更はあり得る。一方、同一状態・時刻だけでは結果喪失の証拠にならない。
  if (!(Date.parse(job.updated_at) >= Date.parse(op.before.updated_at))) return false;
  if (op.feedback.outcome?.kind === "refused") return true;
  switch (op.action) {
    case "cancel":
      return job.cancel_requested || getJobStatusPresentation(job.status).isTerminal;
    case "reject":
      // completed は承認先行。却下成功とは表示せず、再送不能な記録だけを終了する。
      return (
        op.before.status === "waiting_approval" &&
        (job.status === "cancelled" || job.status === "completed")
      );
    case "confirm-handoff":
      return (
        op.before.status === "handoff" &&
        (job.status === "completed" ||
          (job.status === "failed" && job.error_code === "BATON_HOP_LIMIT"))
      );
  }
}

const EMPTY: Snapshot = {
  displayState: { conversation_id: "", cursor_seq: 0, rows: [], last_sync_error: null },
  jobSnapshots: [],
  summary: { needs_attention: false, auto_progressing: false },
  threadReplyCounts: {},
  hasLoadedOnce: false,
  isSyncing: false,
  syncError: null,
  lastFetchedAt: null,
  lastFetchedAtMs: null,
  hasCaughtUpToBoundary: false,
  completedNotices: [],
  pendingBodies: false,
  bodyReadActive: false,
  pendingOperations: new Map(),
  jobRefusals: new Map(),
};

const sessions = new WeakMap<OutboxEngine, Map<string, Session>>();

export function conversationSession(engine: OutboxEngine, id: string): Session {
  let pool = sessions.get(engine);
  if (!pool) {
    pool = new Map();
    sessions.set(engine, pool);
  }
  let session = pool.get(id);
  if (!session) {
    session = new Session(engine, id);
    pool.set(id, session);
  }
  return session;
}

const MAX_BODY_RETRIES = 6;
const BODY_INTERVAL = 1500;

// API と永続化層でキー順が異なっても、同じ実体なら更新と数えない。
function messageStamp(m: ConfirmedMessage) {
  return JSON.stringify([
    m.id,
    m.conversation_id,
    m.project_id,
    m.server_seq,
    m.turn_seq,
    m.sender_type,
    m.sender_member_id,
    m.content_md,
    m.delivery_status,
    m.job_id,
    m.structured_actions_json,
    m.public_steps ? JSON.stringify(m.public_steps) : null,
    m.created_at,
    m.updated_at,
  ]);
}

function unresolved(state: Snapshot) {
  const found = new Set<string>();
  const waiting: string[] = [];
  for (const row of state.displayState.rows) {
    if (row.kind === "confirmed") {
      if (row.has_body && row.display_category !== "system_status_notice")
        found.add(row.message_id);
    } else if (
      row.kind === "provisional" ||
      row.entry.state === "acked" ||
      row.syncing_after_remote_delete
    ) {
      waiting.push(row.message_id);
    }
  }
  for (const job of state.jobSnapshots) {
    if (
      (job.status === "completed" || job.status === "cancelled") &&
      job.result_message_id &&
      !found.has(job.result_message_id)
    ) {
      waiting.push(job.result_message_id);
    }
  }
  return waiting.length ? JSON.stringify(waiting.sort()) : "";
}

// 読取所有者は画面ではなく (engine, conversationId) に一つ。
// 探索もこの入口を通る。旧世代の通信が中断を無視しても finally まで次を始めない。
class Session {
  private readonly engine: OutboxEngine;
  private readonly id: string;
  private readonly webSyncMode: WebSyncMode;
  private state: Snapshot;
  private readonly listeners = new Set<() => void>();
  private readonly observers = new Set<Observer>();
  private readonly observed = new Set<string>();
  private readonly notified = new Set<string>();
  private readonly operations = new Map<string, Operation>();
  private readonly receipts = new Map<string, string>();
  private subscription: (() => void) | null = null;
  private users = 0;
  private generation = 0;
  private sequence = 0;
  private running: AbortController | null = null;
  private queued: Batch | null = null;
  private committing = false;
  private pollTimer: number | undefined;
  private pollDueAt = 0;
  private lastPollFiredAt = 0;
  private lastActivityAt = 0;
  private ownPostGuardUntil = 0;
  private jobStatusStamp = "";
  private summaryStamp = "";
  private timer: number | undefined;
  private deferredReceipt = false;
  private retryCount = 0;
  private missing = "";
  // エンジンの公開 API は merge。reset 後は会話側の確定集合・カーソルを正とする。
  private rebuilt: Map<string, ConfirmedMessage> | null = null;
  private resetNeeded = false;
  private rawBaseline = new Map<string, string>();
  private readonly queriedTurns = new Set<number>();
  private readonly incomingTurns = new Set<number>();
  private scrollTimer: number | undefined;
  private scrollDue = false;
  private proposalCursor: number | null = null;
  private displayRevision: number | null = null;
  private pushClient: WebSyncClient | null = null;
  private pushChangedOff: (() => void) | null = null;
  private pushLiveProgressOff: (() => void) | null = null;
  private pushInvalidatedOff: (() => void) | null = null;
  private pushHealthOff: (() => void) | null = null;
  private pushSubscribed = false;
  private pushAwaitingAck = false;
  private pushHealth: WebSyncHealth = "degraded";
  private pushAckTimer: number | undefined;
  private pushAckFallbackDone = false;
  private pushPendingChange = false;
  private reconcileTimer: number | undefined;
  private reconcileDueAt = 0;
  private lastReconcileFiredAt = 0;
  private reconcileDue = false;
  private rawJobSnapshots: readonly SyncJobSnapshotWithLive[] = [];
  private readonly liveOverlays = new Map<string, LiveProgressFrame>();
  private readonly liveLastSeqByJob = new Map<string, { generation: number; seq: number }>();
  private sessionInvalidated = false;
  private invalidatedClient: WebSyncClient | null = null;

  constructor(engine: OutboxEngine, id: string) {
    this.engine = engine;
    this.id = id;
    this.webSyncMode = resolveWebSyncMode();
    this.state = id ? { ...EMPTY, displayState: engine.getConversationDisplay(id) } : EMPTY;
    this.trackConfirmed(this.state.displayState, false);
  }

  snapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private visible = () =>
    document.visibilityState === "visible" && [...this.observers].some((o) => o.visible());

  private update(patch: Partial<Snapshot>) {
    const next = { ...this.state, ...patch };
    const missing = unresolved(next);
    if (this.missing !== missing) {
      this.retryCount = 0;
      this.missing = missing;
    }
    this.state = { ...next, pendingBodies: !!missing, bodyReadActive: !!missing && next.isSyncing };
    for (const notify of this.listeners) notify();
    this.schedule();
    this.schedulePoll();
    if (this.pushEnabled()) this.scheduleReconcile();
  }

  private schedule() {
    window.clearTimeout(this.timer);
    if (
      !this.observers.size ||
      this.running ||
      !this.missing ||
      this.retryCount >= MAX_BODY_RETRIES
    )
      return;
    this.timer = window.setTimeout(() => {
      if (!this.visible()) {
        this.schedule();
        return;
      }
      this.retryCount++;
      void this.request();
    }, BODY_INTERVAL);
  }

  // ポーリングを続ける条件：進行中フラグ／手元の未完ジョブ／自分の投稿直後の安全弁のいずれか。
  private pollWanted() {
    if (this.state.summary.auto_progressing) return true;
    if (Date.now() < this.ownPostGuardUntil) return true;
    return this.state.jobSnapshots.some((job) => WORKING_STATUSES.has(job.status));
  }

  private noteActivity() {
    this.lastActivityAt = Date.now();
  }

  private pushEnabled() {
    return this.webSyncMode !== "off";
  }

  private reconciliationEnabled() {
    return this.webSyncMode !== "off";
  }

  // 自己再予約型の駆動。発火予定は前回の発火時刻に錨止めし、update() のたびの
  // 張り替えで後ろへずらさない（張り替えは前倒しと解除のときだけ）。
  private schedulePoll() {
    if (this.webSyncMode === "primary" && this.pushHealth === "healthy") {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
      this.pollDueAt = 0;
      this.lastPollFiredAt = 0;
      return;
    }
    if (!this.observers.size || !this.pollWanted()) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
      this.pollDueAt = 0;
      this.lastPollFiredAt = 0;
      return;
    }
    const now = Date.now();
    const elapsed = now - this.lastActivityAt;
    const delay =
      elapsed < ACTIVE_SYNC_POLL_FAST_WINDOW_MS
        ? ACTIVE_SYNC_POLL_FAST_MS
        : ACTIVE_SYNC_POLL_SLOW_MS;
    // 前倒し先が過去になる場合は now にそろえ、比較と保存で同じ値を使う
    // （補正前の値と比べると、即時タイマーを保持できず更新のたびに張り替えてしまう）。
    const dueAt = Math.max((this.lastPollFiredAt || now) + delay, now);
    // 既存の発火予定の方が早ければ保持する（応答や連続更新で間隔が伸びないように）。
    if (this.pollTimer !== undefined && this.pollDueAt <= dueAt) return;
    window.clearTimeout(this.pollTimer);
    this.pollDueAt = dueAt;
    this.pollTimer = window.setTimeout(() => {
      this.pollTimer = undefined;
      this.pollDueAt = 0;
      this.lastPollFiredAt = Date.now();
      if (this.visible() && this.pollWanted() && !this.running) void this.request();
      this.schedulePoll();
    }, dueAt - now);
  }

  // 健全・劣化の両状態で残す照合。プッシュ起因の取得では後ろへずらさない。
  private scheduleReconcile() {
    if (!this.reconciliationEnabled()) return;
    if (!this.observers.size) {
      window.clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
      this.reconcileDueAt = 0;
      this.reconcileDue = false;
      this.lastReconcileFiredAt = 0;
      return;
    }
    if (!this.visible()) {
      window.clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
      this.reconcileDueAt = 0;
      this.reconcileDue = false;
      return;
    }
    if (this.reconcileDue) {
      window.clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
      this.reconcileDueAt = 0;
      return;
    }
    const now = Date.now();
    const dueAt = Math.max((this.lastReconcileFiredAt || now) + SYNC_RECONCILE_INTERVAL_MS, now);
    if (this.reconcileTimer !== undefined && this.reconcileDueAt <= dueAt) return;
    window.clearTimeout(this.reconcileTimer);
    this.reconcileDueAt = dueAt;
    this.reconcileTimer = window.setTimeout(() => {
      this.reconcileTimer = undefined;
      this.reconcileDueAt = 0;
      if (!this.visible() || !this.observers.size) return;
      if (this.running) {
        this.reconcileDue = true;
        return;
      }
      this.fireReconcile();
    }, dueAt - now);
  }

  private fireReconcile() {
    if (!this.visible() || !this.observers.size || this.running) return;
    this.reconcileDue = false;
    this.lastReconcileFiredAt = Date.now();
    void this.request();
    this.scheduleReconcile();
  }

  private flushReconcileDue() {
    if (!this.reconcileDue) return;
    if (!this.visible() || !this.observers.size || this.running) return;
    this.fireReconcile();
  }

  private isLiveSubscriptionActive(): boolean {
    return (
      this.pushSubscribed &&
      this.pushHealth === "healthy" &&
      !this.pushAwaitingAck &&
      !this.sessionInvalidated
    );
  }

  private clearSnapshotLiveFields(job: SyncJobSnapshotWithLive): SyncJobSnapshot {
    const hasPublicPhase = "public_phase" in job && job.public_phase !== undefined;
    if (job.live_phase === null && job.live_summary === null && !hasPublicPhase) {
      return job;
    }
    if (hasPublicPhase) {
      return {
        ...job,
        live_phase: null,
        live_summary: null,
        public_phase: undefined,
      };
    }
    return {
      ...job,
      live_phase: null,
      live_summary: null,
    };
  }

  private projectJobSnapshot(job: SyncJobSnapshotWithLive): SyncJobSnapshot {
    if (getJobStatusPresentation(job.status).isTerminal) {
      return this.clearSnapshotLiveFields(job);
    }
    if (this.sessionInvalidated) {
      return this.clearSnapshotLiveFields(job);
    }

    const jobGen = isPositiveSafeInt(job.job_generation) ? job.job_generation : null;
    if (jobGen === null) {
      // 現在世代がスナップショットに無い場合は進捗を表示しない側に倒す。
      return this.clearSnapshotLiveFields(job);
    }

    const liveGen = isPositiveSafeInt(job.live_generation) ? job.live_generation : null;
    const liveSeq = isPositiveSafeInt(job.live_seq) ? job.live_seq : null;
    const recoveryValid = liveGen !== null && liveGen === jobGen;
    const basePhase = recoveryValid ? (job.live_phase ?? null) : null;
    const baseSummary = recoveryValid ? (job.live_summary ?? null) : null;

    const overlay = this.liveOverlays.get(job.job_id);
    const overlayEligible =
      overlay !== undefined &&
      overlay.conversation_id === this.id &&
      overlay.job_id === job.job_id &&
      overlay.attempt_generation === jobGen &&
      this.isLiveSubscriptionActive();

    // 回復行が無い（live_seq が無い）場合でも、現在世代が分かっていて一致する有効なオーバーレイがあれば表示してよい。
    const overlayNewer =
      overlayEligible && (!recoveryValid || liveSeq === null || overlay.seq > liveSeq);

    if (overlayNewer) {
      const nextPhase = overlay.kind === "phase" ? overlay.phase : null;
      const nextSummary = overlay.kind === "public_summary" ? overlay.live_text : null;
      if (
        job.live_phase === nextPhase &&
        job.live_summary === nextSummary &&
        !(job.public_phase !== undefined && !recoveryValid)
      ) {
        return job;
      }
      if (!recoveryValid && job.public_phase !== undefined) {
        return {
          ...job,
          live_phase: nextPhase,
          live_summary: nextSummary,
          public_phase: undefined,
        };
      }
      return {
        ...job,
        live_phase: nextPhase,
        live_summary: nextSummary,
      };
    }

    if (!recoveryValid) {
      return this.clearSnapshotLiveFields(job);
    }
    if (job.live_phase === basePhase && job.live_summary === baseSummary) {
      return job;
    }
    return {
      ...job,
      live_phase: basePhase,
      live_summary: baseSummary,
    };
  }

  // 表示への唯一の統合地点：正本スナップショット（rawJobSnapshots）に条件付きオーバーレイを重ねる。
  private projectJobSnapshots(): SyncJobSnapshot[] {
    return this.rawJobSnapshots.map((job) => this.projectJobSnapshot(job));
  }

  private refreshJobSnapshots() {
    this.update({ jobSnapshots: this.projectJobSnapshots() });
  }

  private clearLiveOverlays() {
    const hadState = this.liveOverlays.size > 0 || this.liveLastSeqByJob.size > 0;
    this.liveOverlays.clear();
    this.liveLastSeqByJob.clear();
    return hadState;
  }

  private invalidateLiveSession(client: WebSyncClient | null = this.pushClient) {
    let rawChanged = false;
    const clearedSnapshots = this.rawJobSnapshots.map((job): SyncJobSnapshotWithLive => {
      const hasPublicPhase = "public_phase" in job && job.public_phase !== undefined;
      if (
        job.live_phase === null &&
        job.live_summary === null &&
        job.live_generation === null &&
        job.live_seq === null &&
        !hasPublicPhase
      ) {
        return job;
      }
      rawChanged = true;
      if (hasPublicPhase) {
        return {
          ...job,
          live_phase: null,
          live_summary: null,
          live_generation: null,
          live_seq: null,
          public_phase: undefined,
        };
      }
      return {
        ...job,
        live_phase: null,
        live_summary: null,
        live_generation: null,
        live_seq: null,
      };
    });
    if (rawChanged) {
      this.rawJobSnapshots = clearedSnapshots;
    }
    const changed =
      !this.sessionInvalidated ||
      this.liveOverlays.size > 0 ||
      this.liveLastSeqByJob.size > 0 ||
      rawChanged;
    this.sessionInvalidated = true;
    this.invalidatedClient = client;
    this.liveOverlays.clear();
    this.liveLastSeqByJob.clear();
    if (changed) {
      this.refreshJobSnapshots();
    }
  }

  private invalidateEngineSessions() {
    const pool = sessions.get(this.engine);
    if (!pool) {
      this.invalidateLiveSession();
      return;
    }
    for (const session of pool.values()) {
      session.invalidateLiveSession();
    }
  }

  private pruneLiveOverlays(
    snapshots: ReadonlyMap<string, SyncJobSnapshotWithLive>,
    reset: boolean,
  ) {
    for (const [jobId, overlay] of this.liveOverlays) {
      if (!this.isLiveSubscriptionActive() || overlay.conversation_id !== this.id) {
        this.liveOverlays.delete(jobId);
        continue;
      }
      const job = snapshots.get(jobId);
      if (!job) {
        if (reset) {
          this.liveOverlays.delete(jobId);
          this.liveLastSeqByJob.delete(jobId);
        }
        continue;
      }
      if (getJobStatusPresentation(job.status).isTerminal) {
        this.liveOverlays.delete(jobId);
        this.liveLastSeqByJob.delete(jobId);
        continue;
      }
      const jobGen = isPositiveSafeInt(job.job_generation) ? job.job_generation : null;
      if (jobGen === null || overlay.attempt_generation !== jobGen) {
        this.liveOverlays.delete(jobId);
        const tracked = this.liveLastSeqByJob.get(jobId);
        if (tracked && (jobGen === null || tracked.generation !== jobGen)) {
          this.liveLastSeqByJob.delete(jobId);
        }
        continue;
      }
      const liveGen = isPositiveSafeInt(job.live_generation) ? job.live_generation : null;
      const liveSeq = isPositiveSafeInt(job.live_seq) ? job.live_seq : null;
      if (liveGen === jobGen && liveSeq !== null && overlay.seq <= liveSeq) {
        this.liveOverlays.delete(jobId);
      }
    }

    for (const [jobId, tracked] of this.liveLastSeqByJob) {
      const job = snapshots.get(jobId);
      if (!job) {
        if (reset) this.liveLastSeqByJob.delete(jobId);
        continue;
      }
      if (getJobStatusPresentation(job.status).isTerminal) {
        this.liveLastSeqByJob.delete(jobId);
        continue;
      }
      const jobGen = isPositiveSafeInt(job.job_generation) ? job.job_generation : null;
      if (jobGen !== null && tracked.generation < jobGen) {
        this.liveLastSeqByJob.delete(jobId);
      }
    }
  }

  private handleLiveProgress(frame: LiveProgressFrame) {
    if (frame.conversation_id !== this.id) return;
    if (!this.isLiveSubscriptionActive()) return;

    const job = this.rawJobSnapshots.find((item) => item.job_id === frame.job_id);
    if (job && getJobStatusPresentation(job.status).isTerminal) {
      const removed = this.liveOverlays.delete(frame.job_id);
      this.liveLastSeqByJob.delete(frame.job_id);
      if (removed) this.refreshJobSnapshots();
      return;
    }

    const jobGen = job && isPositiveSafeInt(job.job_generation) ? job.job_generation : null;
    if (jobGen !== null && frame.attempt_generation !== jobGen) {
      return;
    }

    const prev = this.liveLastSeqByJob.get(frame.job_id);
    let hasGap = false;
    if (!prev || prev.generation !== frame.attempt_generation) {
      if (prev && frame.attempt_generation < prev.generation) {
        return;
      }
      this.liveLastSeqByJob.set(frame.job_id, {
        generation: frame.attempt_generation,
        seq: frame.seq,
      });
    } else {
      if (frame.seq <= prev.seq) {
        return;
      }
      if (frame.seq > prev.seq + 1) {
        hasGap = true;
      }
      this.liveLastSeqByJob.set(frame.job_id, {
        generation: frame.attempt_generation,
        seq: frame.seq,
      });
    }

    this.liveOverlays.set(frame.job_id, frame);
    this.refreshJobSnapshots();
    if (hasGap) {
      this.handlePushChanged();
    }
  }

  private ensurePushClient(): WebSyncClient {
    const client = getSharedWebSyncClient();
    if (this.pushClient === client) return client;
    this.detachPushClient();
    if (this.invalidatedClient !== client) {
      this.sessionInvalidated = false;
      this.invalidatedClient = null;
    }
    this.pushClient = client;
    this.pushChangedOff = client.onChanged((conversationId) => {
      if (conversationId !== this.id || !this.pushSubscribed) return;
      this.handlePushChanged();
    });
    this.pushLiveProgressOff =
      client.onLiveProgress?.((frame) => {
        if (frame.conversation_id !== this.id || !this.pushSubscribed) return;
        this.handleLiveProgress(frame);
      }) ?? null;
    this.pushInvalidatedOff =
      client.onInvalidated?.(() => {
        this.invalidateLiveSession(client);
      }) ?? null;
    this.pushHealthOff = client.onHealth((conversationId, health) => {
      if (conversationId !== this.id || !this.pushSubscribed) return;
      this.handlePushHealth(health);
    });
    return client;
  }

  private detachPushClient() {
    this.pushChangedOff?.();
    this.pushLiveProgressOff?.();
    this.pushInvalidatedOff?.();
    this.pushHealthOff?.();
    this.pushChangedOff = null;
    this.pushLiveProgressOff = null;
    this.pushInvalidatedOff = null;
    this.pushHealthOff = null;
    this.pushClient = null;
  }

  private clearPushAckTimer() {
    if (this.pushAckTimer !== undefined) {
      window.clearTimeout(this.pushAckTimer);
      this.pushAckTimer = undefined;
    }
  }

  private startPushAckTimer() {
    this.clearPushAckTimer();
    this.pushAckTimer = window.setTimeout(() => {
      this.pushAckTimer = undefined;
      if (!this.pushSubscribed || !this.pushAwaitingAck) return;
      this.pushAwaitingAck = false;
      this.pushHealth = "degraded";
      this.fallbackInitialFetch();
      this.schedulePoll();
      this.scheduleReconcile();
    }, WEB_SYNC_ACK_TIMEOUT_MS);
  }

  private fallbackInitialFetch() {
    if (this.pushAckFallbackDone) return;
    this.pushAckFallbackDone = true;
    this.pushPendingChange = false;
    void this.request();
  }

  private handlePushChanged() {
    if (!this.pushSubscribed) return;
    if (this.pushAwaitingAck) {
      this.pushPendingChange = true;
      return;
    }
    void this.request();
  }

  private handlePushHealth(health: WebSyncHealth) {
    if (!this.pushSubscribed) return;
    if (health === "healthy") {
      if (this.pushHealth === "healthy" && !this.pushAwaitingAck) return;
      this.pushAwaitingAck = false;
      this.clearPushAckTimer();
      this.pushHealth = "healthy";
      this.pushPendingChange = false;
      void this.request();
      this.schedulePoll();
      this.scheduleReconcile();
      return;
    }
    this.pushHealth = "degraded";
    if (this.pushAwaitingAck) {
      this.pushAwaitingAck = false;
      this.clearPushAckTimer();
      this.fallbackInitialFetch();
    }
    if (this.clearLiveOverlays()) {
      this.refreshJobSnapshots();
    }
    this.schedulePoll();
    this.scheduleReconcile();
  }

  private syncPushSubscription() {
    if (!this.pushEnabled() || !this.id) return;
    if (this.visible()) {
      if (this.pushSubscribed) return;
      const client = this.ensurePushClient();
      this.pushSubscribed = true;
      this.pushAwaitingAck = true;
      this.pushAckFallbackDone = false;
      this.pushPendingChange = false;
      this.pushHealth = "degraded";
      this.startPushAckTimer();
      client.subscribe(this.id);
      this.schedulePoll();
      this.scheduleReconcile();
      return;
    }
    this.unsubscribePush();
  }

  private unsubscribePush() {
    if (!this.pushSubscribed) return;
    this.pushSubscribed = false;
    this.pushAwaitingAck = false;
    this.pushPendingChange = false;
    this.pushHealth = "degraded";
    this.clearPushAckTimer();
    const hadOverlays = this.clearLiveOverlays();
    this.pushClient?.unsubscribe(this.id);
    if (hadOverlays) {
      this.refreshJobSnapshots();
    }
    this.schedulePoll();
    this.scheduleReconcile();
  }

  dismiss = (jobId: string) => {
    this.update({ completedNotices: this.state.completedNotices.filter((n) => n.jobId !== jobId) });
  };

  private operationFeedback() {
    return new Map([...this.operations].map(([id, op]) => [id, op.feedback] as const));
  }

  // POST の前から占有し、応答（または通信断）の後で開始した GET だけを証拠にする。
  beginOperation(before: SyncJobSnapshot, action: Operation["action"]) {
    if (this.operations.has(before.job_id)) return null;
    const latest = this.state.jobSnapshots.find((job) => job.job_id === before.job_id);
    if (this.state.hasLoadedOnce && latest !== before) return null;
    const refusals = new Map(this.state.jobRefusals);
    refusals.delete(before.job_id);
    const op: Operation = {
      before,
      readAfter: Infinity,
      feedback: { outcome: null, syncFailed: false },
      action,
    };
    this.operations.set(before.job_id, op);
    this.update({ jobRefusals: refusals, pendingOperations: this.operationFeedback() });
    return {
      finish: (outcome: JobOperationOutcome) => {
        if (this.operations.get(before.job_id) !== op) return;
        op.feedback = { outcome, syncFailed: false };
        op.readAfter = this.sequence;
        this.update({
          jobRefusals:
            outcome.kind === "refused"
              ? new Map(this.state.jobRefusals).set(before.job_id, outcome.reason)
              : this.state.jobRefusals,
          pendingOperations: this.operationFeedback(),
        });
      },
      syncFailed: () => {
        if (this.operations.get(before.job_id) !== op) return;
        op.feedback = { ...op.feedback, syncFailed: true };
        this.update({ pendingOperations: this.operationFeedback() });
      },
    };
  }

  // merge の既存行を復活させず、外から届いた新規・更新・同一IDの照合だけを検出する。
  private trackConfirmed(raw: ConversationDisplayState, notify: boolean) {
    const baseline = new Map<string, string>();
    let changed = false;
    for (const row of raw.rows) {
      if (row.kind !== "confirmed") continue;
      const stamp = messageStamp(row.message) + JSON.stringify(row.local_outbox);
      baseline.set(row.message_id, stamp);
      if (notify && this.rawBaseline.get(row.message_id) !== stamp) {
        changed = true;
        if (row.message.turn_seq > 0) this.incomingTurns.add(row.message.turn_seq);
      }
    }
    this.rawBaseline = baseline;
    return changed;
  }

  private project(raw: ConversationDisplayState, cursor = this.state.displayState.cursor_seq) {
    if (!this.rebuilt) return raw;
    const confirmed = [...this.rebuilt.values()].sort((a, b) => a.server_seq - b.server_seq);
    const canonical = new Map(
      raw.rows.flatMap((row) => (row.kind === "confirmed" ? [[row.message_id, row] as const] : [])),
    );
    const placed: Extract<
      ConversationDisplayState["rows"][number],
      { kind: "confirmed" | "provisional" }
    >[] = confirmed.map((message) => {
      const row = canonical.get(message.id);
      // 同じIDでも旧世代の本文は採用しない。内容が一致すれば表示分類もエンジンのまま。
      if (row && (row.message === message || messageStamp(row.message) === messageStamp(message)))
        return row;
      return {
        kind: "confirmed",
        message_id: message.id,
        message,
        server_seq: message.server_seq,
        local_outbox: null,
        display_category:
          message.sender_type === "system"
            ? "system_status_notice"
            : message.sender_type === "ai_member" &&
                message.delivery_status === "cancelled" &&
                message.content_md.length > 0
              ? "partial_cancelled"
              : "normal",
        has_body: message.sender_type !== "system" && message.content_md.length > 0,
      };
    });
    // 前回この会話で表示した仮行だけを引き継ぐ。raw は存在の確認にだけ使う。
    const rawIds = new Set(raw.rows.map((row) => row.message_id));
    const provisional = new Map<
      string,
      Extract<ConversationDisplayState["rows"][number], { kind: "provisional" }>
    >();
    for (const row of this.state.displayState.rows) {
      if (
        row.kind === "provisional" &&
        rawIds.has(row.message_id) &&
        !this.rebuilt.has(row.message_id)
      ) {
        provisional.set(row.message_id, row);
      }
    }
    for (const row of raw.rows) {
      if (row.kind === "provisional" && !this.rebuilt.has(row.message_id)) {
        provisional.set(row.message_id, row);
      }
    }
    for (const row of provisional.values()) placed.push(row);
    placed.sort((a, b) => a.server_seq - b.server_seq || a.message_id.localeCompare(b.message_id));
    const rows: ConversationDisplayState["rows"][number][] = placed;
    for (const row of raw.rows) {
      if (
        row.kind === "local" &&
        (row.is_conflict_separate ||
          (!this.rebuilt.has(row.message_id) && !provisional.has(row.message_id)))
      ) {
        rows.push(row);
      }
    }
    return { ...raw, cursor_seq: cursor, rows };
  }

  private onDisplay = (raw: ConversationDisplayState) => {
    if (this.committing || !this.users || raw.conversation_id !== this.id) return;
    const displayState = this.project(raw);
    let wake = this.trackConfirmed(raw, true);
    for (const row of raw.rows) {
      if (row.kind === "confirmed") continue;
      const entry = row.entry;
      if (entry.state !== "acked" && !row.syncing_after_remote_delete && !entry.save_ack) continue;
      const key = JSON.stringify([
        entry.state,
        entry.reconcile_failed,
        row.syncing_after_remote_delete,
      ]);
      if (this.receipts.get(row.message_id) !== key) {
        this.ownPostGuardUntil = Date.now() + OWN_POST_POLL_GUARD_MS;
        this.noteActivity();
        this.receipts.set(row.message_id, key);
        wake = true;
      }
    }
    this.update({ displayState });
    if (wake) {
      if (this.visible()) void this.request();
      else this.deferredReceipt = true;
    }
  };

  private retain() {
    if (this.users++ !== 0) return;
    this.generation++;
    this.subscription = this.engine.subscribeConversation(this.id, this.onDisplay);
    this.onDisplay(this.engine.getConversationDisplay(this.id));
  }

  private release() {
    if (--this.users !== 0) return;
    this.proposalCursor = null;
    this.generation++;
    if (this.pushEnabled()) {
      this.unsubscribePush();
      this.detachPushClient();
    }
    this.subscription?.();
    this.subscription = null;
    this.running?.abort();
    const pending = this.queued;
    this.queued = null;
    pending?.waiters.forEach((resolve) => {
      resolve(false);
    });
    this.update({ isSyncing: false });
  }

  private resume = () => {
    if (!this.pushEnabled()) {
      if (this.visible()) {
        this.deferredReceipt = false;
        void this.request();
      }
      return;
    }
    if (!this.visible()) {
      this.syncPushSubscription();
      this.scheduleReconcile();
      return;
    }
    const healthyBefore = this.pushSubscribed && this.pushHealth === "healthy";
    this.syncPushSubscription();
    if (this.deferredReceipt) {
      this.deferredReceipt = false;
      void this.request();
    }
    if (healthyBefore && this.pushSubscribed) {
      void this.request();
    }
    this.scheduleReconcile();
  };

  attach(observer: Observer) {
    this.retain();
    this.observers.add(observer);
    if (this.observers.size === 1) {
      document.addEventListener("visibilitychange", this.resume);
      window.addEventListener("online", this.resume);
      this.schedulePoll();
      if (this.pushEnabled()) {
        window.addEventListener("focus", this.resume);
        this.scheduleReconcile();
      } else {
        this.deferredReceipt = false;
        void this.request();
      }
    }
    if (this.pushEnabled()) {
      this.syncPushSubscription();
      if (this.visible() && this.deferredReceipt) {
        this.deferredReceipt = false;
        void this.request();
      }
    }
    this.update({});
    return () => {
      this.observers.delete(observer);
      if (!this.observers.size) {
        document.removeEventListener("visibilitychange", this.resume);
        window.removeEventListener("online", this.resume);
        if (this.pushEnabled()) window.removeEventListener("focus", this.resume);
        window.clearTimeout(this.pollTimer);
        this.pollTimer = undefined;
        window.clearTimeout(this.scrollTimer);
        this.scrollDue = false;
        window.clearTimeout(this.timer);
        if (this.pushEnabled()) {
          window.clearTimeout(this.reconcileTimer);
          this.reconcileTimer = undefined;
          this.reconcileDueAt = 0;
          this.reconcileDue = false;
          this.lastReconcileFiredAt = 0;
        }
      }
      if (this.pushEnabled()) this.syncPushSubscription();
      this.release();
      this.update({});
    };
  }

  viewChanged() {
    if (this.pushEnabled()) {
      this.syncPushSubscription();
      if (this.visible() && this.deferredReceipt) {
        this.deferredReceipt = false;
        void this.request();
      }
      this.update({});
      return;
    }
    if (this.visible() && this.deferredReceipt) {
      this.deferredReceipt = false;
      void this.request();
    }
    this.update({});
  }

  // スクロール中は最後の位置に集約。読取と重なったら成功した範囲を差し引いてから再判定。
  onViewportScroll = () => {
    window.clearTimeout(this.scrollTimer);
    this.scrollTimer = window.setTimeout(this.readVisible, 120);
  };

  private readVisible = () => {
    this.scrollDue = false;
    if (!this.visible()) return;
    for (const observer of this.observers) {
      if (!observer.visible()) continue;
      const missing = observer.turns().find((turn) => turn > 0 && !this.queriedTurns.has(turn));
      if (missing === undefined) continue;
      if (this.running) this.scrollDue = true;
      else void this.request({ targetTurn: missing });
      return;
    }
  };

  noticeOwner(observer: Observer) {
    return ([...this.observers].find((o) => o.visible()) ?? [...this.observers][0]) === observer;
  }

  // 非展開の子は閲覧専用で照合。メッセージを確認するまで展開しない。
  async probe(messageId: string, kind: "confirmed" | "local", signal: AbortSignal) {
    if (signal.aborted) return false;
    this.retain();
    let released = false;
    const release = () => {
      if (!released) this.release();
      released = true;
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      const findRow = () =>
        this.state.displayState.rows.find(
          (r) =>
            (r.kind === kind || (kind === "local" && r.kind === "provisional")) &&
            r.message_id === messageId,
        );
      // 表示許可を確認した会話内の403はローカルだけでも到達できる。
      if (kind === "local" && findRow()) return true;
      const ok = await this.request();
      if (signal.aborted || (!ok && kind === "confirmed")) return false;
      const row = findRow();
      if (row?.kind === "confirmed" && row.message.turn_seq > 0) {
        if (!(await this.request({ targetTurn: row.message.turn_seq })) || signal.aborted)
          return false;
      }
      return !!findRow();
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  }

  request = (options: SyncOptions = {}): Promise<boolean> => {
    if (!this.id || !this.users) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const batch: Batch = this.queued ?? { reset: false, turns: new Set<number>(), waiters: [] };
      this.queued = batch;
      batch.waiters.push(resolve);
      if (options.forceReset) batch.reset = true;
      if (options.targetTurn) batch.turns.add(options.targetTurn);
      if (!this.running) this.start();
    });
  };

  private start() {
    const batch = this.queued;
    if (!batch || !this.users || this.running) return;
    this.queued = null;
    const owner = new AbortController();
    const epoch = this.generation;
    this.running = owner;
    const valid = () =>
      this.running === owner && this.generation === epoch && !owner.signal.aborted;
    this.update({ isSyncing: true });
    void this.read(batch, owner.signal, ++this.sequence)
      .then(
        (ok) => {
          for (const resolve of batch.waiters) resolve(ok && valid());
        },
        (error: unknown) => {
          if (valid()) {
            if (
              error instanceof ConversationApiError &&
              (error.status === 401 || error.status === 403)
            ) {
              this.invalidateEngineSessions();
            }
            this.update({
              syncError:
                error instanceof ConversationApiError
                  ? error.message
                  : "最新の状態を取得できませんでした",
              hasCaughtUpToBoundary: false,
            });
          }
          for (const resolve of batch.waiters) resolve(false);
        },
      )
      .finally(() => {
        if (this.running !== owner) return;
        this.running = null;
        if (this.queued) this.start();
        else {
          this.update({ isSyncing: false });
          if (this.scrollDue) this.readVisible();
          if (this.pushEnabled()) this.flushReconcileDue();
        }
      });
  }

  private async read(batch: Batch, signal: AbortSignal, readNumber: number): Promise<boolean> {
    const requested = new Set(batch.turns);
    for (const { before } of this.operations.values()) requested.add(before.turn_seq);
    for (const turn of this.incomingTurns) requested.add(turn);
    this.incomingTurns.clear();
    for (const observer of this.observers) {
      if (observer.visible()) for (const turn of observer.turns()) requested.add(turn);
    }
    const display = this.state.displayState;
    for (const job of this.state.jobSnapshots) {
      if (
        job.result_message_id &&
        !display.rows.some(
          (row) =>
            row.kind === "confirmed" && row.has_body && row.message_id === job.result_message_id,
        )
      ) {
        requested.add(job.turn_seq);
      }
    }
    for (const turn of collectTurnSeqsFromDisplay(display)) requested.add(turn);
    const turns = [...requested].filter((turn) => turn > 0).slice(0, 50);
    const staged: ConfirmedMessage[] = [];
    const pageRevisions: unknown[] = [];
    let reset = batch.reset || this.resetNeeded;
    let afterSeq = reset ? 0 : display.cursor_seq;
    let candidateStartSeq = afterSeq;
    let pages = 0;
    let restarted = false;
    while (!signal.aborted) {
      const requestAfterSeq = afterSeq;
      const res = await syncConversationApi(
        this.id,
        {
          afterSeq: requestAfterSeq,
          visibleTurnSeqs: turns.length ? turns : undefined,
        },
        signal,
      );
      if (signal.aborted) return false;
      if (
        res.conversation_id !== this.id ||
        res.messages.some((m) => m.conversation_id !== this.id)
      ) {
        throw new Error("異なる会話");
      }
      if (res.reset_required) {
        if (restarted) throw new Error("再構成不能");
        reset = this.resetNeeded = restarted = true;
        afterSeq = 0;
        staged.length = 0;
        pageRevisions.length = 0;
        continue;
      }
      const next = res.applied_last_seq ?? afterSeq;
      if (
        next < afterSeq ||
        (res.has_more && next === afterSeq) ||
        (!res.has_more && next < res.boundary_seq)
      )
        throw new Error("同期が未完了です");
      if (pageRevisions.length === 0) candidateStartSeq = requestAfterSeq;
      for (const message of res.messages) staged.push(message);
      pageRevisions.push(res.b9_revision);
      if (!res.has_more) {
        const previous: DisplayPair<unknown> | null =
          this.displayRevision === null
            ? null
            : { display: this.state.displayState, revision: this.displayRevision };
        // 先頭（カーソル0）から全ページを観測した候補だけを full として扱う。
        const startedFromZero = candidateStartSeq === 0;
        const kind = startedFromZero && (reset || previous === null) ? "full" : "incremental";
        const decision = adoptDisplayCandidate(previous, {
          complete: true,
          kind,
          pageRevisions,
          display: staged,
        });
        if (!decision.adopted) {
          if (decision.reason === "no_base" || (previous === null && !startedFromZero)) {
            this.resetNeeded = true;
            throw new Error("同期リビジョンが不明です");
          }
          if (decision.reason === "revision_mismatch" && previous !== null) {
            if (pageRevisions.some((r) => isDisplayRevision(r) && r < previous.revision)) {
              this.resetNeeded = true;
              throw new Error("同期リビジョンが一致しません");
            }
            if (restarted) throw new Error("再構成不能");
            reset = this.resetNeeded = restarted = true;
            afterSeq = 0;
            staged.length = 0;
            pageRevisions.length = 0;
            continue;
          }
          throw new Error("同期リビジョンが不正です");
        }
        this.commit(res, staged, next, reset, readNumber, decision.pair.revision);
        if (reset) this.queriedTurns.clear();
        // 空結果も照会済み。未完・中断・失敗・50件超の切捨て分は含めない。
        for (const turn of turns) this.queriedTurns.add(turn);
        return true;
      }
      afterSeq = next;
      // 50 ページで一度 UI へ制御を戻す。未完の集合・カーソルは公開しない。
      if (++pages % MAX_CATCHUP_PAGES === 0) {
        await new Promise<void>((resume) => window.setTimeout(resume, 0));
      }
    }
    return false;
  }

  private commit(
    res: ConversationSyncResponse,
    messages: ConfirmedMessage[],
    next: number,
    reset: boolean,
    readNumber: number,
    displayRevision: number,
  ) {
    this.committing = true;
    try {
      if (messages.length || res.applied_last_seq !== null || reset) {
        this.engine.applyConfirmedMessages(this.id, messages, next);
      }
    } finally {
      this.committing = false;
    }
    const now = Date.now();
    const snapshots = new Map<string, SyncJobSnapshotWithLive>();
    if (!reset) {
      for (const job of this.rawJobSnapshots) {
        if (getJobStatusPresentation(job.status).isTerminal) snapshots.set(job.job_id, job);
      }
    }
    const notices = reset ? [] : [...this.state.completedNotices];
    if (reset) this.observed.clear();
    for (const job of res.job_snapshot as readonly SyncJobSnapshotWithLive[]) {
      const op = this.operations.get(job.job_id);
      if (op && (job.message_id !== op.before.message_id || job.turn_seq !== op.before.turn_seq)) {
        continue;
      }
      snapshots.set(job.job_id, job);
      if (op && readNumber > op.readAfter && operationReflected(op, job)) {
        this.operations.delete(job.job_id);
      }
      if (WORKING_STATUSES.has(job.status)) this.observed.add(job.job_id);
      if (
        job.status === "completed" &&
        this.observed.has(job.job_id) &&
        !this.notified.has(job.job_id)
      ) {
        this.notified.add(job.job_id);
        notices.push({
          jobId: job.job_id,
          messageId: job.message_id,
          resultMessageId: job.result_message_id,
          conversationId: this.id,
          detectedAt: now,
        });
      }
    }
    // 対象ターンが今回の応答に無くても、以前の表示と照会手段を保持する。
    const rawById = new Map(this.rawJobSnapshots.map((j) => [j.job_id, j] as const));
    for (const [id, op] of this.operations) {
      if (!snapshots.has(id)) snapshots.set(id, rawById.get(id) ?? op.before);
    }
    this.rawJobSnapshots = [...snapshots.values()];
    this.pruneLiveOverlays(snapshots, reset);
    const counts: Record<string, ThreadReplyCountEntry> = reset
      ? {}
      : { ...this.state.threadReplyCounts };
    for (const entry of res.thread_reply_counts) {
      if (entry.root_message_id) counts[entry.root_message_id] = entry;
    }
    if (reset) this.rebuilt = new Map();
    for (const message of messages) this.rebuilt?.set(message.id, message);
    this.resetNeeded = false;
    this.displayRevision = displayRevision;
    const raw = this.engine.getConversationDisplay(this.id);
    this.trackConfirmed(raw, false);
    const displayState = this.project(raw, next);
    if (reset) {
      conversationSessionStore.clearThreadPosition(this.id);
      conversationSessionStore.updateViewState(this.id, (view) => ({
        ...view,
        anchorMessageId: null,
        anchorOffsetPx: 0,
        followTail: true,
        expandedThreads: Object.fromEntries(
          Object.entries(view.expandedThreads).filter(
            ([root, thread]) =>
              this.rebuilt?.has(root) &&
              counts[root]?.conversation_id === thread.threadConversationId,
          ),
        ),
      }));
    }
    const priorProposalCursor = this.proposalCursor;
    const receiptGeneration = this.generation;
    this.proposalCursor = next;
    const statusStamp = [...snapshots.values()]
      .map((job) => `${job.job_id}:${job.status}`)
      .sort()
      .join("|");
    const summaryStamp = `${res.summary.auto_progressing}/${res.summary.needs_attention}`;
    if (
      messages.length > 0 ||
      statusStamp !== this.jobStatusStamp ||
      summaryStamp !== this.summaryStamp
    ) {
      this.noteActivity();
    }
    this.jobStatusStamp = statusStamp;
    this.summaryStamp = summaryStamp;
    this.update({
      displayState,
      jobSnapshots: this.projectJobSnapshots(),
      summary: res.summary,
      threadReplyCounts: counts,
      hasLoadedOnce: true,
      syncError: null,
      lastFetchedAt: new Date(now).toISOString(),
      lastFetchedAtMs: now,
      hasCaughtUpToBoundary: true,
      completedNotices: notices,
      pendingOperations: this.operationFeedback(),
    });
    // Initial history and reset are baselines. Only the existing successful
    // receive/commit path can create a new proposal arrival.
    if (!reset && priorProposalCursor !== null && this.generation === receiptGeneration) {
      observeProposalCommit(this.id, messages, priorProposalCursor, next, now);
    }
  }
}

export function useConversationSyncSession(
  conversationId: string | null,
  options?: {
    readonly enabled?: boolean;
    readonly visibleTurnSeqs?: readonly number[];
    readonly list?: RefObject<HTMLElement | null>;
    readonly visible?: boolean;
  },
): ConversationSyncSessionState {
  const engine = useOutboxEngine();
  const session = conversationSession(engine, conversationId ?? "");
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const enabled = !!conversationId && options?.enabled !== false;
  const latest = useRef(options);
  const observer = useMemo<Observer>(
    () => ({
      visible: () => latest.current?.visible !== false,
      turns: () => {
        const list = latest.current?.list?.current;
        if (!list) return latest.current?.visibleTurnSeqs ?? [];
        const viewport = list.closest("[data-sync-viewport]") ?? list;
        const bounds = viewport.getBoundingClientRect();
        const visible: number[] = [];
        for (const row of list.querySelectorAll<HTMLElement>("[data-turn]")) {
          if (row.dataset.conversation !== conversationId) continue;
          const rect = row.getBoundingClientRect();
          if (rect.bottom > bounds.top && rect.top < bounds.bottom)
            visible.push(Number(row.dataset.turn));
        }
        return visible;
      },
    }),
    [conversationId],
  );
  useLayoutEffect(() => {
    latest.current = options;
  });
  const visible = options?.visible !== false;
  useLayoutEffect(() => {
    void visible;
    if (enabled) session.viewChanged();
  }, [enabled, visible, session]);
  useLayoutEffect(() => {
    if (enabled) return session.attach(observer);
  }, [session, enabled, observer]);
  const syncNow = useCallback(
    (opts?: SyncOptions) => (enabled ? session.request(opts) : Promise.resolve(false)),
    [enabled, session],
  );
  return {
    ...state,
    syncNow,
    dismissCompletedNotice: session.dismiss,
    onViewportScroll: session.onViewportScroll,
    completedNotices: session.noticeOwner(observer) ? state.completedNotices : [],
  };
}

function collectTurnSeqsFromDisplay(display: ConversationDisplayState): number[] {
  const set = new Set<number>();
  for (const row of display.rows) {
    if (row.kind === "confirmed" && row.message.turn_seq > 0) {
      set.add(row.message.turn_seq);
    }
  }
  const sorted = Array.from(set).sort((a, b) => b - a);
  return sorted.slice(0, 50);
}
