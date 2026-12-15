import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOutboxEngine } from "../frame";
import type { ConversationDisplayState } from "../lib/outbox";
import { ConversationApiError, syncConversationApi } from "./api";
import type {
  CompletedJobNotice,
  SyncJobSnapshot,
  SyncSummary,
  ThreadReplyCountEntry,
} from "./types";

/** 画面側の短間隔ポーリング値（判断2：実環境での確定は T-32 の範囲） */
export const ACTIVE_SYNC_POLL_INTERVAL_MS = 5_000;
const MAX_CATCHUP_PAGES = 50;

const WORKING_STATUSES = new Set(["queued", "running", "handoff"]);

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
  readonly dismissCompletedNotice: (jobId: string) => void;
  readonly syncNow: (options?: { readonly forceReset?: boolean }) => Promise<boolean>;
}

const EMPTY_SUMMARY: SyncSummary = {
  needs_attention: false,
  auto_progressing: false,
};

/**
 * 会話単位の同期セッション（判断2・3・4・6）。
 * - `GET /api/v1/conversations/:id/sync` を会話単位で直列化実行する
 * - 確定行を OutboxEngine の `applyConfirmedMessages` へ渡して統合表示する
 * - `summary.auto_progressing` かつタブ可視中のみ 5 秒間隔で適応型ポーリングを行う
 * - 同一セッション内で作業中を観測済みのジョブが完了へ遷移した場合のみ 1 回通知を積む
 */
export function useConversationSyncSession(
  conversationId: string | null,
  options?: {
    readonly enabled?: boolean;
    readonly visibleTurnSeqs?: readonly number[];
  },
): ConversationSyncSessionState {
  const enabled = (options?.enabled ?? true) && conversationId !== null;
  const engine = useOutboxEngine();

  const [displayState, setDisplayState] = useState<ConversationDisplayState>(() =>
    conversationId
      ? engine.getConversationDisplay(conversationId)
      : { conversation_id: "", cursor_seq: 0, rows: [], last_sync_error: null },
  );
  const [jobSnapshots, setJobSnapshots] = useState<readonly SyncJobSnapshot[]>([]);
  const [summary, setSummary] = useState<SyncSummary>(EMPTY_SUMMARY);
  const [threadReplyCounts, setThreadReplyCounts] = useState<
    Readonly<Record<string, ThreadReplyCountEntry>>
  >({});
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastFetchedAt, setLastFetchedAt] = useState<string | null>(null);
  const [lastFetchedAtMs, setLastFetchedAtMs] = useState<number | null>(null);
  const [hasCaughtUpToBoundary, setHasCaughtUpToBoundary] = useState(false);
  const [completedNotices, setCompletedNotices] = useState<readonly CompletedJobNotice[]>([]);

  // 同一セッション内で作業中を観測済みのジョブ ID（判断4）
  const observedWorkingJobsRef = useRef<Set<string>>(new Set());
  const notifiedCompletedJobsRef = useRef<Set<string>>(new Set());

  // 直列化制御
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const pendingResyncRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const visibleTurnSeqsRef = useRef<readonly number[] | undefined>(options?.visibleTurnSeqs);
  visibleTurnSeqsRef.current = options?.visibleTurnSeqs;

  // 会話 ID 切替時に状態初期化＋エンジン購読
  useEffect(() => {
    mountedRef.current = true;
    observedWorkingJobsRef.current.clear();
    notifiedCompletedJobsRef.current.clear();
    setJobSnapshots([]);
    setSummary(EMPTY_SUMMARY);
    setThreadReplyCounts({});
    setHasLoadedOnce(false);
    setSyncError(null);
    setLastFetchedAt(null);
    setLastFetchedAtMs(null);
    setHasCaughtUpToBoundary(false);
    setCompletedNotices([]);

    if (!conversationId) {
      setDisplayState({ conversation_id: "", cursor_seq: 0, rows: [], last_sync_error: null });
      return;
    }

    setDisplayState(engine.getConversationDisplay(conversationId));
    const unsubscribe = engine.subscribeConversation(conversationId, (next) => {
      setDisplayState(next);
    });

    return () => {
      mountedRef.current = false;
      unsubscribe();
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      inFlightRef.current = null;
      pendingResyncRef.current = false;
    };
  }, [conversationId, engine]);

  const runSync = useCallback(
    async (syncOpts?: { readonly forceReset?: boolean }): Promise<boolean> => {
      if (!conversationId || !enabled) return false;

      if (inFlightRef.current) {
        pendingResyncRef.current = true;
        return inFlightRef.current;
      }

      const execute = async (): Promise<boolean> => {
        const controller = new AbortController();
        abortControllerRef.current = controller;
        if (mountedRef.current) {
          setIsSyncing(true);
        }

        try {
          let afterSeq = syncOpts?.forceReset
            ? 0
            : engine.getConversationDisplay(conversationId).cursor_seq;
          let pageCount = 0;
          let latestResponse = null;

          while (pageCount < MAX_CATCHUP_PAGES) {
            if (controller.signal.aborted) return false;
            pageCount += 1;

            const turnSeqs =
              visibleTurnSeqsRef.current && visibleTurnSeqsRef.current.length > 0
                ? visibleTurnSeqsRef.current
                : collectTurnSeqsFromDisplay(engine.getConversationDisplay(conversationId));

            const res = await syncConversationApi(
              conversationId,
              {
                afterSeq,
                visibleTurnSeqs: turnSeqs.length > 0 ? turnSeqs : undefined,
              },
              controller.signal,
            );

            if (controller.signal.aborted) return false;

            if (res.reset_required) {
              // カーソルを 0 に戻して全件再取得し、スナップショットも置き換える（判断2）
              afterSeq = 0;
              if (res.messages.length > 0) {
                engine.applyConfirmedMessages(
                  conversationId,
                  res.messages,
                  res.applied_last_seq ?? undefined,
                );
                afterSeq = res.applied_last_seq ?? afterSeq;
              }
              latestResponse = res;
              if (!res.has_more) {
                // reset_required かつ今回ページが空だった場合は after_seq=0 から改めて取得
                if (res.messages.length === 0 && pageCount === 1) {
                  continue;
                }
                break;
              }
              continue;
            }

            if (res.messages.length > 0 || res.applied_last_seq !== null) {
              engine.applyConfirmedMessages(
                conversationId,
                res.messages,
                res.applied_last_seq ?? undefined,
              );
            }

            latestResponse = res;

            if (!res.has_more) {
              break;
            }

            const nextSeq = res.applied_last_seq ?? afterSeq;
            if (nextSeq <= afterSeq) {
              break;
            }
            afterSeq = nextSeq;
          }

          if (!latestResponse || !mountedRef.current || controller.signal.aborted) {
            return false;
          }

          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();

          // 完了遷移の検知（判断4：同一セッション内で作業中を観測済みのジョブが完了へ遷移した時のみ 1 回）
          const newCompletedNotices: CompletedJobNotice[] = [];
          for (const job of latestResponse.job_snapshot) {
            if (WORKING_STATUSES.has(job.status)) {
              observedWorkingJobsRef.current.add(job.job_id);
            } else if (
              job.status === "completed" &&
              observedWorkingJobsRef.current.has(job.job_id) &&
              !notifiedCompletedJobsRef.current.has(job.job_id)
            ) {
              notifiedCompletedJobsRef.current.add(job.job_id);
              newCompletedNotices.push({
                jobId: job.job_id,
                messageId: job.message_id,
                resultMessageId: job.result_message_id,
                conversationId,
                detectedAt: nowMs,
              });
            }
          }

          const nextReplyCounts: Record<string, ThreadReplyCountEntry> = {};
          for (const entry of latestResponse.thread_reply_counts) {
            if (entry.root_message_id) {
              nextReplyCounts[entry.root_message_id] = entry;
            }
          }

          setJobSnapshots(latestResponse.job_snapshot);
          setSummary(latestResponse.summary);
          setThreadReplyCounts((prev) => ({ ...prev, ...nextReplyCounts }));
          setHasLoadedOnce(true);
          setSyncError(null);
          setLastFetchedAt(nowIso);
          setLastFetchedAtMs(nowMs);
          setHasCaughtUpToBoundary(!latestResponse.has_more);
          if (newCompletedNotices.length > 0) {
            setCompletedNotices((prev) => [...prev, ...newCompletedNotices]);
          }

          return true;
        } catch (err) {
          if (controller.signal.aborted || !mountedRef.current) {
            return false;
          }
          const message =
            err instanceof ConversationApiError ? err.message : "最新の状態を取得できませんでした";
          setSyncError(message);
          return false;
        } finally {
          if (abortControllerRef.current === controller) {
            abortControllerRef.current = null;
          }
          inFlightRef.current = null;
          if (mountedRef.current) {
            setIsSyncing(false);
          }
          if (pendingResyncRef.current && mountedRef.current && enabled) {
            pendingResyncRef.current = false;
            void runSync();
          }
        }
      };

      const promise = execute();
      inFlightRef.current = promise;
      return promise;
    },
    [conversationId, enabled, engine],
  );

  // 初回同期＋表示復帰・オンライン復帰時の即時同期
  useEffect(() => {
    if (!enabled || !conversationId) return;

    void runSync();

    const handleVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void runSync();
      }
    };
    const handleOnline = () => {
      void runSync();
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibility);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", handleOnline);
    }

    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibility);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleOnline);
      }
    };
  }, [enabled, conversationId, runSync]);

  // 適応型ポーリング（判断2：自動進行中かつタブ可視中のみ 5 秒間隔）
  const shouldPoll = enabled && conversationId !== null && summary.auto_progressing;

  useEffect(() => {
    if (!shouldPoll) return;

    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      void runSync();
    }, ACTIVE_SYNC_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
    };
  }, [shouldPoll, runSync]);

  // acked / 確定待ちの本文同期中がある場合は追いつくまで再同期
  const hasSyncingBodyJob = useMemo(
    () =>
      jobSnapshots.some(
        (job) =>
          (job.status === "completed" || job.status === "cancelled") &&
          job.result_message_id !== null &&
          !displayState.rows.some(
            (r) => r.kind === "confirmed" && r.message.id === job.result_message_id,
          ),
      ),
    [jobSnapshots, displayState.rows],
  );

  useEffect(() => {
    if (!enabled || !conversationId || !hasSyncingBodyJob) return;
    const timer = window.setTimeout(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      void runSync();
    }, 1_500);
    return () => window.clearTimeout(timer);
  }, [enabled, conversationId, hasSyncingBodyJob, runSync]);

  const dismissCompletedNotice = useCallback((jobId: string) => {
    setCompletedNotices((prev) => prev.filter((item) => item.jobId !== jobId));
  }, []);

  return {
    displayState,
    jobSnapshots,
    summary,
    threadReplyCounts,
    hasLoadedOnce,
    isSyncing,
    syncError,
    lastFetchedAt,
    lastFetchedAtMs,
    hasCaughtUpToBoundary,
    completedNotices,
    dismissCompletedNotice,
    syncNow: runSync,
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
