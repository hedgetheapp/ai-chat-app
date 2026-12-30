import { Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { useOutboxEngine, useOutboxSnapshot } from "../frame";
import type {
  CancelResult,
  OutboxEntry,
  OutboxReplaceInput,
  OutboxSnapshot,
  OutboxStorageStatus,
  ReplaceResult,
} from "../lib/outbox";
import { SettingsTabs } from "../settings/settings-shell";
import type { OutboxConversationSummary } from "./api";
import { outboxHeading } from "./g8-presentation";
import {
  canMutateOutbox,
  canNavigateBackInApp,
  canOtherConversationsContinue,
  computePendingSummary,
  entryRecipientIds,
  formatPendingSummaryText,
  getAckedEntries,
  getGlobalPauseState,
  getGuaranteeNoticeText,
  getMutateBlockedReason,
  groupPendingEntries,
  isEditDraftMatchingEntry,
  isPendingCountAvailable,
  isStorageEvicted,
  isStorageUnreadable,
  type OutboxEditDraft,
  type OutboxEntryOperation,
  type OutboxEntryOperationKind,
  resolveConversationInfo,
  resolveMemberInfo,
} from "./model";
import { OutboxAckedSection } from "./outbox-acked-section";
import { type EvictedResyncStatus, OutboxBanners } from "./outbox-banners";
import { type ConflictCheckState, OutboxEntryRow } from "./outbox-entry-row";
import {
  combineLookupStatus,
  resolveConversationProject,
  useOutboxLookups,
} from "./use-outbox-lookups";

function getUnreadableReasonText(status: OutboxStorageStatus): string {
  switch (status) {
    case "read_error":
      return "端末の保存領域（IndexedDB）からの読み取りに失敗しました。";
    case "migration_failed":
      return "保存領域のスキーマ移行に失敗しました。ページを再読み込みするか、再試行してください。";
    case "upgrade_blocked":
      return "他のタブで古い接続が開いているため、保存領域の更新が待機中です。他のタブを閉じてから再読み込みまたは再試行してください。";
    default:
      return "端末の保存領域（IndexedDB）を読み取れませんでした。";
  }
}

function isStorageRecovered(snapshot: OutboxSnapshot): boolean {
  return (
    snapshot.storageStatus === "ready" &&
    snapshot.meta !== null &&
    snapshot.meta.storage_evicted !== true
  );
}

/**
 * 表示中で値が変化する項目がある間だけ現在時刻を更新する（仕上げ §3 P8・判断変更6・N-2）。
 * - 新しいスナップショット受領時点で時計基準を最新化し、空状態後の古い nowMs を使わない
 * - 1 分未満の滞留行または 429 制限中がある場合は 1 秒間隔
 * - それ以外の行がある場合は 15 秒間隔
 * - 非表示中または対象なしの場合は更新しない
 */
function useOutboxClock(snapshot: OutboxSnapshot, unreadable: boolean): number {
  const [clockState, setClockState] = useState<{
    readonly snapshot: OutboxSnapshot;
    readonly nowMs: number;
  }>(() => ({ snapshot, nowMs: Date.now() }));

  let currentNowMs = clockState.nowMs;
  if (clockState.snapshot !== snapshot) {
    currentNowMs = Date.now();
    setClockState({ snapshot, nowMs: currentNowMs });
  }

  const hasEntries = !unreadable && snapshot.entries.length > 0;
  const hasSubMinuteEntry =
    hasEntries && snapshot.entries.some((entry) => currentNowMs - entry.enqueued_at < 60_000);
  const hasFutureRateLimit =
    snapshot.meta?.rate_limit_until !== null &&
    snapshot.meta?.rate_limit_until !== undefined &&
    snapshot.meta.rate_limit_until > currentNowMs;
  const needsSecondTick = hasSubMinuteEntry || hasFutureRateLimit;

  useEffect(() => {
    if (!hasEntries && !needsSecondTick) {
      return;
    }

    const intervalMs = needsSecondTick ? 1_000 : 15_000;
    let timer: ReturnType<typeof setInterval> | null = null;

    const updateNow = () => {
      const now = Date.now();
      setClockState((prev) => ({ snapshot: prev.snapshot, nowMs: now }));
    };

    const startTimer = () => {
      if (timer !== null) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      timer = setInterval(updateNow, intervalMs);
    };

    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const handleVisibilityChange = () => {
      if (typeof document === "undefined") return;
      if (document.visibilityState === "visible") {
        updateNow();
        startTimer();
      } else {
        stopTimer();
      }
    };

    startTimer();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    return () => {
      stopTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
  }, [hasEntries, needsSecondTick]);

  return currentNowMs;
}

/**
 * S21 送信箱専用画面（P4-1、仕上げ §1・§2・§3、B3 §3〜§10）。
 */
export function OutboxScreen() {
  const engine = useOutboxEngine();
  const snapshot = useOutboxSnapshot();
  const navigate = useNavigate();
  const lookups = useOutboxLookups();

  const unreadable = isStorageUnreadable(snapshot.storageStatus);
  const isEvicted = isStorageEvicted(snapshot);
  const pendingCountAvailable = useMemo(() => isPendingCountAvailable(snapshot), [snapshot]);

  const [canGoBack] = useState<boolean>(() => canNavigateBackInApp());
  const [isResumingProlonged, setIsResumingProlonged] = useState(false);
  const [prolongedResumeError, setProlongedResumeError] = useState<string | null>(null);
  const [isRetryingStorage, setIsRetryingStorage] = useState(false);
  const [isRetryingAckCommit, setIsRetryingAckCommit] = useState(false);

  // 重要2（I-4）：消失世代（eviction epoch）と再取得結果の対応付け
  const evictionEpochRef = useRef<number>(isEvicted ? 1 : 0);
  const prevIsEvictedRef = useRef<boolean>(isEvicted);
  const evictedResyncRunIdRef = useRef<number>(0);
  const [evictionEpoch, setEvictionEpoch] = useState<number>(() => (isEvicted ? 1 : 0));
  const [evictedResyncState, setEvictedResyncState] = useState<{
    readonly status: EvictedResyncStatus;
    readonly epoch: number;
  }>(() => ({ status: "idle", epoch: isEvicted ? 1 : 0 }));

  const [conflictCheckById, setConflictCheckById] = useState<
    Readonly<Record<string, ConflictCheckState>>
  >({});
  const [editDraftsById, setEditDraftsById] = useState<Readonly<Record<string, OutboxEditDraft>>>(
    {},
  );
  const draftGenerationByIdRef = useRef<Map<string, number>>(new Map());

  // 重要1（I-1/I-7）：行操作レジストリ（ref が権威、state は描画ミラー）
  const entryOperationsRef = useRef<Map<string, OutboxEntryOperation>>(new Map());
  const nextOperationTokenRef = useRef<number>(0);
  const [operationsById, setOperationsById] = useState<
    Readonly<Record<string, OutboxEntryOperation>>
  >({});

  // 会話一覧の最新採用状態を非同期処理から参照するための ref ミラー
  const latestConversationsRef = useRef({
    conversations: lookups.conversations,
    status: lookups.conversationsStatus,
    getAdoptedConversations: lookups.getAdoptedConversations,
  });
  latestConversationsRef.current = {
    conversations: lookups.conversations,
    status: lookups.conversationsStatus,
    getAdoptedConversations: lookups.getAdoptedConversations,
  };

  const nowMs = useOutboxClock(snapshot, unreadable);

  const globalPause = useMemo(() => getGlobalPauseState(snapshot, nowMs), [snapshot, nowMs]);
  const canMutate = useMemo(() => canMutateOutbox(snapshot), [snapshot]);
  const mutateBlockedReason = useMemo(
    () => (canMutate ? null : getMutateBlockedReason(snapshot)),
    [canMutate, snapshot],
  );
  const otherConversationsContinue = useMemo(
    () => canOtherConversationsContinue(snapshot, globalPause),
    [snapshot, globalPause],
  );

  const pendingSummary = useMemo(() => computePendingSummary(snapshot.entries), [snapshot.entries]);
  const conversationGroups = useMemo(
    () => groupPendingEntries(snapshot.entries),
    [snapshot.entries],
  );
  const ackedEntries = useMemo(() => getAckedEntries(snapshot.entries), [snapshot.entries]);
  const guaranteeNotice = useMemo(
    () =>
      pendingCountAvailable
        ? getGuaranteeNoticeText(pendingSummary.total, globalPause, snapshot)
        : null,
    [pendingCountAvailable, pendingSummary.total, globalPause, snapshot],
  );

  // 新しい消失（false → true）を検出したら消失世代を進め、旧世代の結果表示を失効させる（重要2・I-4）
  useEffect(() => {
    if (!prevIsEvictedRef.current && isEvicted) {
      const nextEpoch = evictionEpochRef.current + 1;
      evictionEpochRef.current = nextEpoch;
      setEvictionEpoch(nextEpoch);
      setEvictedResyncState({ status: "idle", epoch: nextEpoch });
    }
    prevIsEvictedRef.current = isEvicted;
  }, [isEvicted]);

  const effectiveEvictedResyncStatus: EvictedResyncStatus =
    evictedResyncState.epoch === evictionEpoch ? evictedResyncState.status : "idle";

  // 読み取り可能な間だけ、消滅・置換・状態変化した行の編集下書きを失効させる（I-7）
  // 読み取り不可の間はアンマウントを跨いで下書きを保持する
  useEffect(() => {
    if (unreadable) return;
    setEditDraftsById((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next: Record<string, OutboxEditDraft> = {};
      for (const messageId of keys) {
        const draft = prev[messageId];
        if (!draft) continue;
        const entry = snapshot.entries.find((item) => item.message_id === messageId);
        if (entry && isEditDraftMatchingEntry(draft, entry)) {
          next[messageId] = draft;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [unreadable, snapshot.entries]);

  const resolveConversation = useCallback(
    (conversationId: string) =>
      resolveConversationInfo(conversationId, lookups.conversationsById, lookups.projectsById),
    [lookups.conversationsById, lookups.projectsById],
  );

  const resolveMember = useCallback(
    (memberId: string) => resolveMemberInfo(memberId, lookups.membersById),
    [lookups.membersById],
  );

  const getLatestSnapshot = useCallback(() => engine.getSnapshot(), [engine]);

  const getEntryOperation = useCallback(
    (messageId: string): OutboxEntryOperation | null =>
      entryOperationsRef.current.get(messageId) ?? null,
    [],
  );

  const beginEntryOperation = useCallback(
    (
      messageId: string,
      kind: OutboxEntryOperationKind,
      draftGeneration: number | null,
    ): number | null => {
      if (entryOperationsRef.current.has(messageId)) {
        return null;
      }
      const token = nextOperationTokenRef.current + 1;
      nextOperationTokenRef.current = token;
      const operation: OutboxEntryOperation = { kind, token, draftGeneration };
      entryOperationsRef.current.set(messageId, operation);
      setOperationsById((prev) => ({ ...prev, [messageId]: operation }));
      return token;
    },
    [],
  );

  const endEntryOperation = useCallback((messageId: string, token: number): void => {
    const current = entryOperationsRef.current.get(messageId);
    if (!current || current.token !== token) {
      return;
    }
    entryOperationsRef.current.delete(messageId);
    setOperationsById((prev) => {
      const existing = prev[messageId];
      if (!existing || existing.token !== token) {
        return prev;
      }
      const next = { ...prev };
      delete next[messageId];
      return next;
    });
  }, []);

  const handleOpenEditDraft = useCallback(
    (entry: OutboxEntry, initialRecipientIds: readonly string[]) => {
      setEditDraftsById((prev) => {
        const existing = prev[entry.message_id];
        if (existing && isEditDraftMatchingEntry(existing, entry)) {
          return prev;
        }
        const nextGeneration = (draftGenerationByIdRef.current.get(entry.message_id) ?? 0) + 1;
        draftGenerationByIdRef.current.set(entry.message_id, nextGeneration);
        return {
          ...prev,
          [entry.message_id]: {
            messageId: entry.message_id,
            conversationId: entry.conversation_id,
            enqueueSeq: entry.enqueue_seq,
            originalContent: entry.request.content_md,
            originalRecipientIds: entryRecipientIds(entry),
            draftContent: entry.request.content_md,
            draftRecipientIds: [...initialRecipientIds],
            feedback: null,
            generation: nextGeneration,
          },
        };
      });
    },
    [],
  );

  const handleUpdateEditDraft = useCallback(
    (
      messageId: string,
      patch: {
        readonly draftContent?: string;
        readonly draftRecipientIds?: readonly string[];
        readonly feedback?: string | null;
      },
      expectedGeneration?: number,
    ) => {
      setEditDraftsById((prev) => {
        const current = prev[messageId];
        if (!current) return prev;
        if (expectedGeneration !== undefined && current.generation !== expectedGeneration) {
          return prev;
        }
        return {
          ...prev,
          [messageId]: {
            ...current,
            ...(patch.draftContent !== undefined ? { draftContent: patch.draftContent } : {}),
            ...(patch.draftRecipientIds !== undefined
              ? { draftRecipientIds: [...patch.draftRecipientIds] }
              : {}),
            ...(patch.feedback !== undefined ? { feedback: patch.feedback } : {}),
          },
        };
      });
    },
    [],
  );

  const handleCloseEditDraft = useCallback((messageId: string, expectedGeneration?: number) => {
    setEditDraftsById((prev) => {
      const current = prev[messageId];
      if (!current) return prev;
      if (expectedGeneration !== undefined && current.generation !== expectedGeneration) {
        return prev;
      }
      const next = { ...prev };
      delete next[messageId];
      return next;
    });
  }, []);

  const handleResumeProlongedFailure = useCallback(async () => {
    if (!canMutateOutbox(engine.getSnapshot())) return;
    setIsResumingProlonged(true);
    setProlongedResumeError(null);
    try {
      const ok = await engine.resumeProlongedFailure();
      if (!ok) {
        setProlongedResumeError("変更は反映されていません");
      }
    } finally {
      setIsResumingProlonged(false);
    }
  }, [engine]);

  const handleRetryStorage = useCallback(async () => {
    setIsRetryingStorage(true);
    try {
      await engine.retryStorageAndSync();
    } finally {
      setIsRetryingStorage(false);
    }
  }, [engine]);

  const handleRetryAckCommit = useCallback(async () => {
    if (!canMutateOutbox(engine.getSnapshot())) return;
    setIsRetryingAckCommit(true);
    try {
      await engine.retryStorageAndSync();
    } finally {
      setIsRetryingAckCommit(false);
    }
  }, [engine]);

  // 判断変更3・I-4・重要2：消失世代と各非同期出口の保存状態を確認し、端末回復＋採用済み一覧成功＋全会話同期成功でのみ成功とする
  const handleEvictedResync = useCallback(async () => {
    const capturedEpoch = evictionEpochRef.current;
    const runId = evictedResyncRunIdRef.current + 1;
    evictedResyncRunIdRef.current = runId;

    const isCurrentRun = () =>
      evictionEpochRef.current === capturedEpoch && evictedResyncRunIdRef.current === runId;

    const setStatusIfCurrent = (status: EvictedResyncStatus) => {
      if (!isCurrentRun()) return;
      setEvictedResyncState({ status, epoch: capturedEpoch });
    };

    setStatusIfCurrent("running");

    // 出口 1: 保存再試行の後
    try {
      await engine.retryStorageAndSync();
    } catch {
      setStatusIfCurrent("storage_failed");
      return;
    }
    if (!isCurrentRun()) return;

    const afterStorage = engine.getSnapshot();
    if (!isStorageRecovered(afterStorage)) {
      setStatusIfCurrent("storage_failed");
      return;
    }

    // 出口 2: 会話一覧再取得の後
    const convResult = await lookups.refetchConversations();
    if (!isCurrentRun()) return;

    const afterConvFetch = engine.getSnapshot();
    if (!isStorageRecovered(afterConvFetch)) {
      if (isStorageEvicted(afterConvFetch)) {
        return;
      }
      setStatusIfCurrent("storage_failed");
      return;
    }

    let targetConversations: readonly OutboxConversationSummary[];
    if (convResult.adopted) {
      if (!convResult.ok) {
        setStatusIfCurrent("server_unconfirmed");
        return;
      }
      targetConversations = convResult.conversations;
    } else {
      const latestAdopted = latestConversationsRef.current.getAdoptedConversations();
      if (latestAdopted.status !== "success") {
        setStatusIfCurrent("server_unconfirmed");
        return;
      }
      targetConversations = latestAdopted.conversations;
    }

    // 出口 3: 各 syncConversation の後
    for (const conv of targetConversations) {
      let synced: boolean;
      try {
        synced = await engine.syncConversation(conv.id);
      } catch {
        if (!isCurrentRun()) return;
        const afterSyncError = engine.getSnapshot();
        if (!isStorageRecovered(afterSyncError)) {
          if (isStorageEvicted(afterSyncError)) {
            return;
          }
          setStatusIfCurrent("storage_failed");
          return;
        }
        setStatusIfCurrent("server_unconfirmed");
        return;
      }

      if (!isCurrentRun()) return;
      const afterSync = engine.getSnapshot();
      if (!isStorageRecovered(afterSync)) {
        if (isStorageEvicted(afterSync)) {
          return;
        }
        setStatusIfCurrent("storage_failed");
        return;
      }

      if (!synced) {
        setStatusIfCurrent("server_unconfirmed");
        return;
      }
    }

    // 出口 4: 最終保存確認
    if (!isCurrentRun()) return;
    const finalSnapshot = engine.getSnapshot();
    if (!isStorageRecovered(finalSnapshot)) {
      if (isStorageEvicted(finalSnapshot)) {
        return;
      }
      setStatusIfCurrent("storage_failed");
      return;
    }

    setStatusIfCurrent("succeeded");
  }, [engine, lookups.refetchConversations]);

  const handleReloadPage = useCallback(() => {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  }, []);

  const handleRelogin = useCallback(() => {
    void navigate({
      to: "/login",
      search: { redirect: "/outbox" },
    });
  }, [navigate]);

  const handleCancelEntry = useCallback(
    (messageId: string): Promise<CancelResult> => engine.cancel(messageId),
    [engine],
  );

  const handleReplaceEntry = useCallback(
    (messageId: string, input: OutboxReplaceInput): Promise<ReplaceResult> =>
      engine.replaceFailed(messageId, input),
    [engine],
  );

  // 判断変更2・I-3：sync_failed / not_confirmed 分離＋会話一覧再取得の並行促進
  const handleCheckConflict = useCallback(
    async (entry: OutboxEntry) => {
      setConflictCheckById((prev) => ({ ...prev, [entry.message_id]: "checking" }));
      void lookups.refetchConversations();
      try {
        const ok = await engine.syncConversation(entry.conversation_id);
        if (!ok) {
          setConflictCheckById((prev) => ({ ...prev, [entry.message_id]: "sync_failed" }));
          return;
        }
        const displayState = engine.getConversationDisplay(entry.conversation_id);
        const found = displayState.rows.some(
          (row) => row.kind === "confirmed" && row.message_id === entry.message_id,
        );
        setConflictCheckById((prev) => ({
          ...prev,
          [entry.message_id]: found ? "found" : "not_confirmed",
        }));
      } catch {
        setConflictCheckById((prev) => ({ ...prev, [entry.message_id]: "sync_failed" }));
      }
    },
    [engine, lookups.refetchConversations],
  );

  const handleResyncConversation = useCallback(
    (conversationId: string): Promise<boolean> => engine.syncConversation(conversationId),
    [engine],
  );

  const isEmpty =
    pendingCountAvailable &&
    pendingSummary.total === 0 &&
    ackedEntries.length === 0 &&
    snapshot.pendingAckCommitCount === 0;

  return (
    <div
      data-testid="outbox-screen"
      className="mx-auto flex w-full max-w-[var(--outbox-content-max-width)] flex-col gap-5 text-foreground"
    >
      {/* 1. 画面ヘッダ（判断2・6・判断変更4） */}
      <header className="flex flex-col gap-2" data-testid="outbox-header">
        <div>
          {canGoBack ? (
            <Button
              variant="ghost"
              size="sm"
              data-testid="outbox-back-button"
              className="-ml-3 min-h-[var(--size-touch-target-min)]"
              onClick={() => window.history.back()}
            >
              元の画面に戻る
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              data-testid="outbox-main-link"
              className="-ml-3 min-h-[var(--size-touch-target-min)]"
              asChild
            >
              <Link to="/">メイン会話へ</Link>
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h1 className="text-lg font-semibold text-foreground">
            {outboxHeading(pendingCountAvailable, pendingSummary.total)}
          </h1>
        </div>
        <SettingsTabs
          beforeNavigate={() => {
            if (
              entryOperationsRef.current.size > 0 ||
              isRetryingStorage ||
              isRetryingAckCommit ||
              isResumingProlonged
            )
              return false;
            return (
              Object.keys(editDraftsById).length === 0 ||
              window.confirm(
                "未保存の修正入力は失われます。送信箱の保存済みデータは保持されます。画面を移動しますか？",
              )
            );
          }}
        />
        <div>
          <p
            data-testid="outbox-summary"
            className="text-sm font-medium text-foreground tabular-nums"
          >
            {pendingCountAvailable ? formatPendingSummaryText(pendingSummary) : "取得不可"}
          </p>
        </div>

        {guaranteeNotice ? (
          <p data-testid="outbox-guarantee-notice" className="text-xs text-muted-foreground">
            {guaranteeNotice}
          </p>
        ) : null}
      </header>

      {/* 2. 全体停止・異常帯（判断7・8・判断変更3・4・5） */}
      <OutboxBanners
        snapshot={snapshot}
        globalPause={globalPause}
        pendingCount={pendingSummary.total}
        pendingCountAvailable={pendingCountAvailable}
        nowMs={nowMs}
        canMutate={canMutate}
        isResumingProlonged={isResumingProlonged}
        prolongedResumeError={prolongedResumeError}
        isRetryingStorage={isRetryingStorage}
        evictedResyncStatus={effectiveEvictedResyncStatus}
        onResumeProlongedFailure={() => void handleResumeProlongedFailure()}
        onRetryStorage={() => void handleRetryStorage()}
        onEvictedResync={() => void handleEvictedResync()}
        onReloadPage={handleReloadPage}
      />

      {/* 取得不可 / IDB 利用不可表示（0 件に置き換えない・I-5・I-7） */}
      {unreadable ? (
        <section
          role="alert"
          data-testid="outbox-storage-unreadable"
          className="flex flex-col gap-3 rounded-[var(--radius-md)] border border-border-strong bg-surface p-5 text-sm text-foreground"
        >
          {snapshot.storageStatus === "unavailable" ? (
            <>
              <h2 className="text-base font-semibold text-state-failed-foreground">
                送信機能を停止しています
              </h2>
              <p>
                この端末では保存領域（IndexedDB）を利用できないため、送信機能を停止しています。編集中の内容は、一時的に読み取れなくなっても、同じ送信待ちの行に戻れた場合に復元されます（メモリのみでの送信は行いません）。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-[var(--size-touch-target-min)]"
                  disabled={isRetryingStorage}
                  onClick={() => void handleRetryStorage()}
                >
                  再試行
                </Button>
              </div>
            </>
          ) : (
            <>
              <h2 className="text-base font-semibold text-state-failed-foreground">
                送信箱を読み取れませんでした（取得不可）
              </h2>
              <p>{getUnreadableReasonText(snapshot.storageStatus)}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-[var(--size-touch-target-min)]"
                  disabled={isRetryingStorage}
                  onClick={() => void handleRetryStorage()}
                >
                  再試行
                </Button>
                {snapshot.storageStatus === "migration_failed" ||
                snapshot.storageStatus === "upgrade_blocked" ? (
                  <Button
                    variant="default"
                    size="sm"
                    className="min-h-[var(--size-touch-target-min)]"
                    onClick={handleReloadPage}
                  >
                    再読み込み
                  </Button>
                ) : null}
              </div>
            </>
          )}
        </section>
      ) : null}

      {/* 空状態（件数利用可能かつ未達 0 件かつ acked 0 件かつ pendingAckCommitCount 0 件） */}
      {isEmpty ? (
        <section data-testid="outbox-empty-state" className="py-8 text-center">
          <p className="text-base text-foreground">未達の投稿はありません。</p>
        </section>
      ) : null}

      {/* 3. 会話別グループ一覧（判断3） */}
      {!unreadable && conversationGroups.length > 0 ? (
        <div className="flex flex-col gap-4" data-testid="outbox-conversation-groups">
          {conversationGroups.map((group) => {
            const convInfo = resolveConversation(group.conversationId);
            const trailingCount = group.entries.length - 1;
            const groupPauseLabel =
              group.headFailedPermanent && trailingCount > 0
                ? "先頭行が要対応のため後続停止中"
                : group.hasFailedPermanent
                  ? "要対応あり"
                  : group.headBackoffWaiting
                    ? "再試行待ち"
                    : null;

            return (
              <section
                key={group.conversationId}
                aria-label={convInfo.label}
                data-testid={`outbox-group-${group.conversationId}`}
                className="space-y-2"
              >
                {/* グループヘッダ */}
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-border bg-background/60 px-[var(--outbox-row-padding-inline)] py-2.5">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <h2 className="text-sm font-semibold text-foreground">
                      {convInfo.target ? (
                        convInfo.target.to === "/" ? (
                          <Link to="/" className="underline underline-offset-2 hover:text-accent">
                            {convInfo.label}
                          </Link>
                        ) : (
                          <Link
                            to="/projects/$projectId"
                            params={convInfo.target.params}
                            className="underline underline-offset-2 hover:text-accent"
                          >
                            {convInfo.label}
                          </Link>
                        )
                      ) : (
                        convInfo.label
                      )}
                    </h2>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {isEvicted
                        ? `端末から読める未達 ${group.entries.length}件`
                        : pendingCountAvailable
                          ? `未達 ${group.entries.length}件`
                          : `未達 ${group.entries.length}件（表示できる範囲）`}
                    </span>
                  </div>
                  {groupPauseLabel ? (
                    <span
                      className={
                        group.hasFailedPermanent
                          ? "text-xs font-medium text-state-failed-foreground"
                          : "text-xs font-medium text-state-awaiting-foreground"
                      }
                    >
                      {groupPauseLabel}
                    </span>
                  ) : null}
                </div>

                {/* 先頭行 failed_permanent で後続がある場合の案内行（判断変更5・I-6・軽微2） */}
                {group.headFailedPermanent && trailingCount > 0 ? (
                  <p
                    data-testid={`outbox-group-blocked-${group.conversationId}`}
                    className="border-b border-border bg-background/30 px-[var(--outbox-row-padding-inline)] py-2 text-xs text-foreground"
                  >
                    先頭の未確認行が要対応のため、この会話の後続 {trailingCount}件
                    {pendingCountAvailable ? "" : "（表示できる範囲）"}
                    は順序を保って停止中です
                    {otherConversationsContinue ? "。他の会話の送信は継続されます。" : "。"}
                  </p>
                ) : null}

                {/* 同一会話内エントリ（enqueue_seq 昇順） */}
                <ul className="space-y-3">
                  {group.entries.map((entry, index) => {
                    const memberInfos = entryRecipientIds(entry).map((memberId) =>
                      resolveMember(memberId),
                    );
                    let precedingHint: string | null = null;
                    if (index > 0) {
                      precedingHint = group.headFailedPermanent
                        ? "先行メッセージの対応待ち"
                        : "先行メッセージの受付完了待ち（投入順を保持）";
                    }
                    const rawDraft = editDraftsById[entry.message_id] ?? null;
                    const matchedDraft =
                      rawDraft && isEditDraftMatchingEntry(rawDraft, entry) ? rawDraft : null;
                    // U-23 R3 必須15: プロジェクト会話とそのスレッドでは、名鑑の
                    // アーカイブ状態ではなく有効な配属一覧で宛先を検証する。
                    // 配属解除済みの宛先は、本人が外すまで確定できない。
                    // U-23 R4 必須15: 所属未確認 (unknown) の会話はメイン会話と
                    // みなさず、検証不能として確定を止める。
                    // U-23 R4 必須18: プロジェクト会話の検証状態は、その
                    // プロジェクト自身の取得結果だけで決める。
                    const resolution = resolveConversationProject(
                      lookups.conversationsById.get(entry.conversation_id),
                      lookups.conversationsById,
                    );
                    const entryActiveMembers =
                      resolution.kind === "project"
                        ? (lookups.projectRostersById.get(resolution.projectId) ?? [])
                        : resolution.kind === "main"
                          ? lookups.activeMembers
                          : [];
                    const entryMembersStatus =
                      resolution.kind === "project"
                        ? combineLookupStatus(
                            lookups.membersStatus,
                            lookups.projectRostersStatusById.get(resolution.projectId) ?? "loading",
                          )
                        : resolution.kind === "main"
                          ? lookups.membersStatus
                          : lookups.conversationsStatus === "success"
                            ? "error"
                            : lookups.conversationsStatus;
                    // U-23 R5 必須19: 所属未確認の場合、entryMembersStatus は
                    // 会話一覧の取得状態を映している。再取得操作を会話一覧へ
                    // 向けるため、取得の実体を行コンポーネントへ明示する。
                    // 会話一覧の再取得が成功すれば loadProjectRosters が連動し、
                    // 対象プロジェクトの配属検証まで進む。
                    const entryRecipientLookupSource =
                      resolution.kind === "unknown" ? "conversations" : "members";

                    return (
                      <OutboxEntryRow
                        key={entry.message_id}
                        entry={entry}
                        conversationInfo={convInfo}
                        memberInfos={memberInfos}
                        activeMembers={entryActiveMembers}
                        membersStatus={entryMembersStatus}
                        recipientLookupSource={entryRecipientLookupSource}
                        conversationsStatus={lookups.conversationsStatus}
                        globalPause={globalPause}
                        precedingHint={precedingHint}
                        canMutate={canMutate}
                        nowMs={nowMs}
                        isResumingProlonged={isResumingProlonged}
                        conflictCheckState={conflictCheckById[entry.message_id] ?? "idle"}
                        editDraft={matchedDraft}
                        operation={operationsById[entry.message_id] ?? null}
                        getLatestSnapshot={getLatestSnapshot}
                        getEntryOperation={getEntryOperation}
                        onBeginEntryOperation={beginEntryOperation}
                        onEndEntryOperation={endEntryOperation}
                        onOpenEditDraft={handleOpenEditDraft}
                        onUpdateEditDraft={handleUpdateEditDraft}
                        onCloseEditDraft={handleCloseEditDraft}
                        onCancelEntry={handleCancelEntry}
                        onReplaceEntry={handleReplaceEntry}
                        onCheckConflict={handleCheckConflict}
                        onRefetchConversations={lookups.refetchConversations}
                        onRefetchMembers={lookups.refetchMembers}
                        onRelogin={handleRelogin}
                        onResumeProlongedFailure={() => void handleResumeProlongedFailure()}
                      />
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      ) : null}

      {/* 4. 受付済み・同期確認中セクション（判断10・判断変更4・I-5：読取不可でも pendingAckCommitCount を独立表示） */}
      <OutboxAckedSection
        ackedEntries={unreadable ? [] : ackedEntries}
        pendingAckCommitCount={snapshot.pendingAckCommitCount}
        nowMs={nowMs}
        canCommitAck={canMutate}
        commitAckBlockedReason={mutateBlockedReason}
        isRetryingAckCommit={isRetryingAckCommit}
        conversationsStatus={lookups.conversationsStatus}
        resolveConversation={resolveConversation}
        resolveMember={resolveMember}
        onRetryAckCommit={() => void handleRetryAckCommit()}
        onResyncConversation={handleResyncConversation}
        onRefetchConversations={lookups.refetchConversations}
      />
    </div>
  );
}
