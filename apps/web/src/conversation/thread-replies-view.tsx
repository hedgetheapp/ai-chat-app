import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FetchErrorView, StatusBanner } from "../components/anomaly";
import { MemberIcon } from "../components/member/member-icon";
import { ContextualDateTime, FullDateTime, StandardDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import {
  ConversationApiError,
  fetchMembers,
  fetchThreadRepliesInitial,
  fetchThreadRepliesNextPage,
} from "./api";
import { getJobStatusPresentation, toPlainTextExcerpt } from "./labels";
import type { ConversationMember, SyncJobSnapshot, ThreadReplyListItem } from "./types";

function ReplyTimestamp({ value }: { readonly value: string }) {
  const [showFull, setShowFull] = useState(false);
  return (
    <button
      type="button"
      onClick={() => setShowFull((prev) => !prev)}
      aria-expanded={showFull}
      className="inline-flex items-center text-xs text-muted-foreground hover:text-foreground"
    >
      {showFull ? <FullDateTime value={value} /> : <ContextualDateTime value={value} />}
    </button>
  );
}

export interface ThreadRepliesViewProps {
  readonly projectId: string;
  readonly projectName: string;
  readonly openGeneration?: number;
  /** B1 スナップショットから取得できているジョブ状態（不明時は省略し推定しない） */
  readonly knownJobSnapshotsById?: ReadonlyMap<string, SyncJobSnapshot>;
  readonly knownJobSnapshotsByThread?: ReadonlyMap<string, ReadonlyMap<string, SyncJobSnapshot>>;
  readonly onOpenThreadReply: (
    item: ThreadReplyListItem,
    signal: AbortSignal,
  ) => Promise<boolean | null>;
}

/**
 * S11 スレッド返信一覧（判断10・仕上げ §4 案 (a) 確定仕様）。
 */
export function ThreadRepliesView({
  projectId,
  projectName,
  knownJobSnapshotsById,
  knownJobSnapshotsByThread,
  openGeneration = 0,
  onOpenThreadReply,
}: ThreadRepliesViewProps) {
  const [items, setItems] = useState<readonly ThreadReplyListItem[]>([]);
  const [boundaryToken, setBoundaryToken] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [lastFetchedAt, setLastFetchedAt] = useState<string | null>(null);

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const [openingItemId, setOpeningItemId] = useState<string | null>(null);
  const [failedOpenItem, setFailedOpenItem] = useState<ThreadReplyListItem | null>(null);

  const [membersById, setMembersById] = useState<ReadonlyMap<string, ConversationMember>>(
    () => new Map(),
  );

  // 世代管理（プロジェクト切替・最新取得でインクリメントし、旧境界の遅延応答を破棄する）
  const generationRef = useRef(0);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const opening = useRef<AbortController | null>(null);
  const moreAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetchMembers(true, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        const map = new Map<string, ConversationMember>();
        for (const m of list) map.set(m.id, m);
        setMembersById(map);
      })
      .catch(() => {
        // メンバー名前解決失敗でも一覧表示は継続（ID 短縮フォールバック）
      });
    return () => controller.abort();
  }, []);

  const cancelOpening = useCallback(() => {
    opening.current?.abort();
    opening.current = null;
    setOpeningItemId(null);
    setFailedOpenItem(null);
  }, []);
  useLayoutEffect(() => {
    void openGeneration;
    cancelOpening();
  }, [openGeneration, cancelOpening]);

  const loadLatest = useCallback(async () => {
    cancelOpening();
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;

    moreAbortRef.current?.abort();
    moreAbortRef.current = null;
    const targetProjectId = projectId;
    const requestGen = generationRef.current + 1;
    generationRef.current = requestGen;

    setIsLoadingMore(false);
    setIsRefreshing(true);
    setRefreshError(null);

    try {
      const page = await fetchThreadRepliesInitial(targetProjectId, 50, controller.signal);
      if (controller.signal.aborted || generationRef.current !== requestGen) {
        return;
      }
      if (refreshAbortRef.current !== controller) return;
      if (page.project_id !== targetProjectId) throw new Error("異なるプロジェクト");
      // 成功時点で一覧・境界・カーソルを一括入れ替え（旧境界の遅延応答は無効化済み）
      setItems(page.items);
      setBoundaryToken(page.boundary_token);
      setNextCursor(page.next_cursor);
      setHasMore(page.has_more);
      setHasLoadedOnce(true);
      setLastFetchedAt(new Date().toISOString());
      setRefreshError(null);
      setLoadMoreError(null);
    } catch (err) {
      if (controller.signal.aborted || generationRef.current !== requestGen) {
        return;
      }
      // 失敗時は旧一覧・旧境界・旧カーソルを丸ごと保持する
      setRefreshError(
        err instanceof ConversationApiError
          ? err.message
          : "スレッド返信一覧を取得できませんでした",
      );
    } finally {
      if (refreshAbortRef.current === controller && generationRef.current === requestGen) {
        refreshAbortRef.current = null;
        setIsRefreshing(false);
      }
    }
  }, [projectId, cancelOpening]);

  // プロジェクト切替時は状態を初期化し、旧プロジェクトの応答を破棄する
  useLayoutEffect(() => {
    refreshAbortRef.current?.abort();
    moreAbortRef.current?.abort();
    moreAbortRef.current = null;
    generationRef.current += 1;

    setItems([]);
    setBoundaryToken(null);
    setNextCursor(null);
    setHasMore(false);
    setHasLoadedOnce(false);
    setLastFetchedAt(null);
    setRefreshError(null);
    setIsLoadingMore(false);
    setLoadMoreError(null);
    setFailedOpenItem(null);

    void loadLatest();

    return () => {
      opening.current?.abort();
      generationRef.current++;
      refreshAbortRef.current?.abort();
      moreAbortRef.current?.abort();
    };
  }, [loadLatest]);

  const loadMore = useCallback(async () => {
    if (
      refreshAbortRef.current ||
      moreAbortRef.current ||
      isRefreshing ||
      !boundaryToken ||
      !nextCursor ||
      !hasMore ||
      isLoadingMore
    )
      return;
    const controller = new AbortController();
    moreAbortRef.current = controller;

    const capturedGen = generationRef.current;
    const capturedBoundary = boundaryToken;
    setIsLoadingMore(true);
    setLoadMoreError(null);

    try {
      const page = await fetchThreadRepliesNextPage(
        projectId,
        { boundaryToken: capturedBoundary, cursor: nextCursor, limit: 50 },
        controller.signal,
      );
      if (controller.signal.aborted || generationRef.current !== capturedGen) {
        // 旧境界の遅延応答は破棄
        return;
      }
      if (moreAbortRef.current !== controller) return;
      if (page.project_id !== projectId || page.boundary_token !== capturedBoundary) {
        throw new Error("異なる境界");
      }
      setItems((prev) => {
        const seen = new Set(prev.map((i) => i.id));
        const merged = [...prev];
        for (const item of page.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            merged.push(item);
          }
        }
        return merged;
      });
      setNextCursor(page.next_cursor);
      setHasMore(page.has_more);
      // 最終取得時刻は現在の表示境界を取得した時刻のため、次ページ取得の成功だけでは更新しない
    } catch {
      if (controller.signal.aborted || generationRef.current !== capturedGen) {
        return;
      }
      setLoadMoreError("続きを読み込めませんでした");
    } finally {
      if (moreAbortRef.current === controller && generationRef.current === capturedGen) {
        moreAbortRef.current = null;
        setIsLoadingMore(false);
      }
    }
  }, [boundaryToken, nextCursor, hasMore, isLoadingMore, isRefreshing, projectId]);

  const handleOpenReply = async (item: ThreadReplyListItem) => {
    if (opening.current || openingItemId !== null) return;
    const owner = new AbortController();
    opening.current = owner;
    setOpeningItemId(item.id);
    setFailedOpenItem(null);
    try {
      const ok = await onOpenThreadReply(item, owner.signal);
      if (opening.current === owner && !owner.signal.aborted && ok === false) {
        setFailedOpenItem(item);
      }
    } catch {
      if (opening.current === owner && !owner.signal.aborted) setFailedOpenItem(item);
    } finally {
      if (opening.current === owner && !owner.signal.aborted) {
        opening.current = null;
        setOpeningItemId(null);
      }
    }
  };

  return (
    <section
      data-testid={`thread-replies-view-${projectId}`}
      className="mx-auto flex w-full max-w-[var(--container-conversation)] flex-col gap-4"
    >
      {/* 上部バー（仕上げ §4） */}
      <header className="flex flex-wrap items-start justify-between gap-3 rounded-[var(--radius-lg)] border border-border bg-surface px-4 py-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-foreground">
            {projectName}のスレッド返信一覧
          </h2>
          <p className="text-xs text-muted-foreground">
            このプロジェクト内の全スレッドの返信を新しい順に表示しています
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-3">
          {lastFetchedAt ? (
            <span className="text-xs text-muted-foreground">
              最終取得 <StandardDateTime value={lastFetchedAt} />
            </span>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            data-testid="thread-replies-refresh"
            disabled={isRefreshing}
            onClick={() => void loadLatest()}
          >
            {isRefreshing ? "取得中…" : "最新を取得"}
          </Button>
        </div>
      </header>

      {/* 「スレッドを開く」遷移失敗（一覧と閲覧位置を保持・仕上げ §4） */}
      {failedOpenItem ? (
        <StatusBanner
          role="alert"
          title="該当するスレッドを取得できませんでした"
          titleTone="failed"
          data-testid="thread-reply-open-error"
          className="rounded-[var(--radius-md)]"
          actions={
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={openingItemId !== null}
                onClick={() => void handleOpenReply(failedOpenItem)}
              >
                同じ対象で再試行
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setFailedOpenItem(null)}>
                一覧に戻る
              </Button>
            </>
          }
        />
      ) : null}

      {/* 初回取得失敗 */}
      {refreshError && !hasLoadedOnce ? (
        <FetchErrorView
          variant="initial"
          target="スレッド返信一覧"
          detail={refreshError}
          retrying={isRefreshing}
          onRetry={() => void loadLatest()}
        />
      ) : (
        <div className="space-y-3">
          {/* 先頭再取得失敗（前回正常一覧を保持） */}
          {refreshError && hasLoadedOnce ? (
            <FetchErrorView
              variant="update"
              target="スレッド返信一覧"
              lastFetchedAt={lastFetchedAt}
              detail={refreshError}
              retrying={isRefreshing}
              onRetry={() => void loadLatest()}
            />
          ) : null}

          {!hasLoadedOnce ? (
            <p className="py-8 text-center text-sm text-muted-foreground">読み込み中…</p>
          ) : items.length === 0 ? (
            <div
              data-testid="thread-replies-empty"
              className="rounded-[var(--radius-lg)] border border-border bg-surface px-4 py-8 text-center text-sm text-muted-foreground"
            >
              スレッドの返信はまだありません
            </div>
          ) : (
            <ul
              data-testid="thread-replies-list"
              className="divide-y divide-border rounded-[var(--radius-lg)] border border-border bg-surface"
            >
              {items.map((item) => {
                const isAi = item.sender_type === "ai_member";
                const member =
                  isAi && item.sender_member_id
                    ? (membersById.get(item.sender_member_id) ?? null)
                    : null;
                const senderName = isAi
                  ? (member?.name ?? item.sender_member_id?.slice(0, 8) ?? "AI メンバー")
                  : "清志";
                const isPartialCancelled =
                  item.sender_type === "ai_member" && item.delivery_status === "cancelled";
                const knownJobs = knownJobSnapshotsByThread
                  ? knownJobSnapshotsByThread.get(item.conversation_id)
                  : knownJobSnapshotsById;
                const jobSnapshot = item.job_id ? knownJobs?.get(item.job_id) : undefined;
                const jobPres = jobSnapshot
                  ? getJobStatusPresentation(jobSnapshot.status, {
                      cancelRequested: jobSnapshot.cancel_requested,
                      hasPartialBody: isPartialCancelled,
                    })
                  : null;

                return (
                  <li
                    key={item.id}
                    data-testid={`thread-reply-row-${item.id}`}
                    className="flex flex-col gap-2 px-[var(--reply-list-row-padding-inline)] py-[var(--reply-list-row-padding-block)]"
                  >
                    {/* スレッド名・アーカイブ注記・スレッドを開く */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {item.thread_title.trim() || "スレッド"}
                        </span>
                        {item.thread_is_archived === 1 ? (
                          <StateBadge state="idle" label="アーカイブ済みスレッド" />
                        ) : null}
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        data-testid={`open-thread-reply-${item.id}`}
                        disabled={openingItemId !== null}
                        onClick={() => void handleOpenReply(item)}
                      >
                        {openingItemId === item.id ? "移動中…" : "スレッドを開く"}
                      </Button>
                    </div>

                    {/* 発言者・時刻・途中本文区別・現状態併記 */}
                    <div className="flex flex-wrap items-center gap-[var(--member-icon-gap)] text-xs">
                      {isAi ? (
                        <MemberIcon
                          iconPresetId={member?.icon_preset_id ?? null}
                          name={senderName}
                          size="sm"
                        />
                      ) : null}
                      <span className="font-medium text-foreground">{senderName}</span>
                      <ReplyTimestamp value={item.created_at} />
                      {isPartialCancelled ? (
                        <StateBadge state="idle" label="中断済み（途中まで）" />
                      ) : null}
                      {jobPres ? (
                        <StateBadge state={jobPres.badgeState} label={jobPres.label} />
                      ) : null}
                    </div>

                    {/* 本文のプレーンテキスト抜粋（Markdown 描画しない） */}
                    <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm leading-[var(--density-message-leading)] text-foreground">
                      {toPlainTextExcerpt(item.content_md)}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}

          {/* 次ページ取得失敗 */}
          {loadMoreError ? (
            <StatusBanner
              role="alert"
              title={loadMoreError}
              titleTone="failed"
              className="rounded-[var(--radius-md)]"
              actions={
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isLoadingMore || isRefreshing}
                  onClick={() => void loadMore()}
                >
                  再試行
                </Button>
              }
            />
          ) : null}

          {/* さらに読み込む */}
          {hasMore ? (
            <div className="flex justify-center pt-1">
              <Button
                variant="outline"
                size="sm"
                data-testid="thread-replies-load-more"
                disabled={isLoadingMore || isRefreshing}
                onClick={() => void loadMore()}
              >
                {isLoadingMore ? "読み込み中…" : "さらに読み込む"}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
