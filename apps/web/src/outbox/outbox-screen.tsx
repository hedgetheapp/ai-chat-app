import { Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../components/ui/button";
import { useOutboxEngine, useOutboxSnapshot } from "../frame";
import type {
  CancelResult,
  OutboxEntry,
  OutboxReplaceInput,
  OutboxStorageStatus,
  ReplaceResult,
} from "../lib/outbox";
import {
  canMutateOutbox,
  canNavigateBackInApp,
  computePendingSummary,
  formatPendingSummaryText,
  getAckedEntries,
  getGlobalPauseState,
  getGuaranteeNoticeText,
  groupPendingEntries,
  isStorageUnreadable,
  resolveConversationInfo,
  resolveMemberInfo,
} from "./model";
import { OutboxAckedSection } from "./outbox-acked-section";
import { type EvictedResyncStatus, OutboxBanners } from "./outbox-banners";
import { type ConflictCheckState, OutboxEntryRow } from "./outbox-entry-row";
import { useOutboxLookups } from "./use-outbox-lookups";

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

/**
 * 表示中で値が変化する項目がある間だけ現在時刻を更新する（仕上げ §3 P8）。
 * - 1 分未満の滞留行または 429 制限中がある場合は 1 秒間隔
 * - それ以外の行がある場合は 15 秒間隔
 * - 非表示中または対象なしの場合は更新しない
 */
function useOutboxClock(hasEntries: boolean, needsSecondTick: boolean): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!hasEntries && !needsSecondTick) {
      return;
    }

    const intervalMs = needsSecondTick ? 1_000 : 15_000;
    let timer: ReturnType<typeof setInterval> | null = null;

    const startTimer = () => {
      if (timer !== null) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      timer = setInterval(() => {
        setNowMs(Date.now());
      }, intervalMs);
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
        setNowMs(Date.now());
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

  return nowMs;
}

/**
 * S21 送信箱専用画面（P4-1、仕上げ §1・§2・§3、B3 §3〜§10）。
 */
export function OutboxScreen() {
  const engine = useOutboxEngine();
  const snapshot = useOutboxSnapshot();
  const navigate = useNavigate();
  const lookups = useOutboxLookups();

  const [canGoBack] = useState<boolean>(() => canNavigateBackInApp());
  const [isResumingProlonged, setIsResumingProlonged] = useState(false);
  const [prolongedResumeError, setProlongedResumeError] = useState<string | null>(null);
  const [isRetryingStorage, setIsRetryingStorage] = useState(false);
  const [evictedResyncStatus, setEvictedResyncStatus] = useState<EvictedResyncStatus>("idle");
  const [conflictCheckById, setConflictCheckById] = useState<
    Readonly<Record<string, ConflictCheckState>>
  >({});

  const unreadable = isStorageUnreadable(snapshot.storageStatus);
  const hasEntries = !unreadable && snapshot.entries.length > 0;
  const nowSnapshotHint = Date.now();
  const hasSubMinuteEntry =
    hasEntries && snapshot.entries.some((entry) => nowSnapshotHint - entry.enqueued_at < 60_000);
  const hasFutureRateLimit =
    snapshot.meta?.rate_limit_until !== null &&
    snapshot.meta?.rate_limit_until !== undefined &&
    snapshot.meta.rate_limit_until > nowSnapshotHint;

  const nowMs = useOutboxClock(hasEntries, hasSubMinuteEntry || hasFutureRateLimit);

  const globalPause = useMemo(() => getGlobalPauseState(snapshot, nowMs), [snapshot, nowMs]);
  const canMutate = useMemo(() => canMutateOutbox(snapshot), [snapshot]);

  const pendingSummary = useMemo(() => computePendingSummary(snapshot.entries), [snapshot.entries]);
  const conversationGroups = useMemo(
    () => groupPendingEntries(snapshot.entries),
    [snapshot.entries],
  );
  const ackedEntries = useMemo(() => getAckedEntries(snapshot.entries), [snapshot.entries]);
  const guaranteeNotice = useMemo(
    () => (unreadable ? null : getGuaranteeNoticeText(pendingSummary.total, globalPause)),
    [unreadable, pendingSummary.total, globalPause],
  );

  const resolveConversation = useCallback(
    (conversationId: string) =>
      resolveConversationInfo(conversationId, lookups.conversationsById, lookups.projectsById),
    [lookups.conversationsById, lookups.projectsById],
  );

  const resolveMember = useCallback(
    (memberId: string) => resolveMemberInfo(memberId, lookups.membersById),
    [lookups.membersById],
  );

  const handleResumeProlongedFailure = useCallback(async () => {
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

  const handleEvictedResync = useCallback(async () => {
    setEvictedResyncStatus("running");
    try {
      await engine.retryStorageAndSync();
      const next = engine.getSnapshot();
      if (next.storageStatus === "ready" && !next.meta?.storage_evicted) {
        setEvictedResyncStatus("succeeded");
      } else {
        setEvictedResyncStatus("failed");
      }
    } catch {
      setEvictedResyncStatus("failed");
    }
  }, [engine]);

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

  const handleCheckConflict = useCallback(
    async (entry: OutboxEntry) => {
      setConflictCheckById((prev) => ({ ...prev, [entry.message_id]: "checking" }));
      const ok = await engine.syncConversation(entry.conversation_id);
      if (!ok) {
        setConflictCheckById((prev) => ({ ...prev, [entry.message_id]: "not_found" }));
        return;
      }
      const displayState = engine.getConversationDisplay(entry.conversation_id);
      const found = displayState.rows.some(
        (row) => row.kind === "confirmed" && row.message_id === entry.message_id,
      );
      setConflictCheckById((prev) => ({
        ...prev,
        [entry.message_id]: found ? "found" : "not_found",
      }));
    },
    [engine],
  );

  const handleResyncConversation = useCallback(
    (conversationId: string): Promise<boolean> => engine.syncConversation(conversationId),
    [engine],
  );

  const isEmpty =
    !unreadable &&
    pendingSummary.total === 0 &&
    ackedEntries.length === 0 &&
    snapshot.pendingAckCommitCount === 0;

  return (
    <div
      data-testid="outbox-screen"
      className="mx-auto flex w-full max-w-[var(--outbox-content-max-width)] flex-col gap-5 text-foreground"
    >
      {/* 1. 画面ヘッダ（判断2・6） */}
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
          <h1 className="text-lg font-semibold text-foreground">送信箱</h1>
          <p
            data-testid="outbox-summary"
            className="text-sm font-medium text-foreground tabular-nums"
          >
            {unreadable ? "取得不可" : formatPendingSummaryText(pendingSummary)}
          </p>
        </div>

        {guaranteeNotice ? (
          <p data-testid="outbox-guarantee-notice" className="text-xs text-muted-foreground">
            {guaranteeNotice}
          </p>
        ) : null}
      </header>

      {/* 2. 全体停止・異常帯（判断7・8） */}
      <OutboxBanners
        snapshot={snapshot}
        globalPause={globalPause}
        pendingCount={pendingSummary.total}
        nowMs={nowMs}
        canMutate={canMutate}
        isResumingProlonged={isResumingProlonged}
        prolongedResumeError={prolongedResumeError}
        isRetryingStorage={isRetryingStorage}
        evictedResyncStatus={evictedResyncStatus}
        onResumeProlongedFailure={() => void handleResumeProlongedFailure()}
        onRetryStorage={() => void handleRetryStorage()}
        onEvictedResync={() => void handleEvictedResync()}
        onReloadPage={handleReloadPage}
      />

      {/* 取得不可 / IDB 利用不可表示（0 件に置き換えない） */}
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
                この端末では保存領域（IndexedDB）を利用できないため、送信機能を停止しています。入力中の内容は各画面に残っています（メモリのみでの送信は行いません）
              </p>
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

      {/* 空状態（未達 0 件かつ acked 0 件かつ pendingAckCommitCount 0 件・IDB 正常） */}
      {isEmpty ? (
        <section
          data-testid="outbox-empty-state"
          className="flex flex-col gap-1.5 rounded-[var(--radius-md)] border border-border bg-surface p-6 text-center"
        >
          <p className="text-base font-medium text-foreground">未達のメッセージはありません</p>
          <p className="text-sm text-muted-foreground">
            通信断やエラーで送信が完了していないメッセージがここに表示されます
          </p>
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
                className="overflow-hidden rounded-[var(--radius-md)] border border-border bg-surface"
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
                      未達 {group.entries.length}件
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

                {/* 先頭行 failed_permanent で後続がある場合の案内行 */}
                {group.headFailedPermanent && trailingCount > 0 ? (
                  <p
                    data-testid={`outbox-group-blocked-${group.conversationId}`}
                    className="border-b border-border bg-background/30 px-[var(--outbox-row-padding-inline)] py-2 text-xs text-foreground"
                  >
                    先頭の未確認行が要対応のため、この会話の後続 {trailingCount}件
                    は順序を保って停止中です
                    {!globalPause.hasAnyGlobalPause ? "。他の会話の送信は継続されます。" : ""}
                  </p>
                ) : null}

                {/* 同一会話内エントリ（enqueue_seq 昇順） */}
                <ul className="divide-y divide-border">
                  {group.entries.map((entry, index) => {
                    const memberInfo = resolveMember(entry.request.recipients[0]?.member_id ?? "");
                    let precedingHint: string | null = null;
                    if (index > 0) {
                      precedingHint = group.headFailedPermanent
                        ? "先行メッセージの対応待ち"
                        : "先行メッセージの受付完了待ち（投入順を保持）";
                    }

                    return (
                      <OutboxEntryRow
                        key={entry.message_id}
                        entry={entry}
                        conversationInfo={convInfo}
                        memberInfo={memberInfo}
                        activeMembers={lookups.activeMembers}
                        membersLoaded={lookups.membersLoaded}
                        globalPause={globalPause}
                        precedingHint={precedingHint}
                        canMutate={canMutate}
                        nowMs={nowMs}
                        isResumingProlonged={isResumingProlonged}
                        conflictCheckState={conflictCheckById[entry.message_id] ?? "idle"}
                        onCancelEntry={handleCancelEntry}
                        onReplaceEntry={handleReplaceEntry}
                        onCheckConflict={handleCheckConflict}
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

      {/* 4. 受付済み・同期確認中セクション（判断10） */}
      {!unreadable ? (
        <OutboxAckedSection
          ackedEntries={ackedEntries}
          pendingAckCommitCount={snapshot.pendingAckCommitCount}
          nowMs={nowMs}
          isRetryingStorage={isRetryingStorage}
          resolveConversation={resolveConversation}
          resolveMember={resolveMember}
          onRetryStorage={() => void handleRetryStorage()}
          onResyncConversation={handleResyncConversation}
        />
      ) : null}
    </div>
  );
}
