import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { FetchErrorView, StatusBanner } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { useOutboxEngine, useProjects, useProvidersStatus } from "../frame";
import { cn } from "../lib/utils";
import { useWindows } from "../windows";
import {
  ConversationApiError,
  createOrOpenThread,
  fetchConversations,
  fetchMainConversation,
  fetchMembers,
  fetchProjectMembers,
} from "./api";
import { ConversationComposer } from "./composer";
import { InlineThread } from "./inline-thread";
import { MessageRow } from "./message-row";
import { conversationSessionStore } from "./store";
import { useConversationSyncSession } from "./sync-session";
import type {
  ConversationDetail,
  ConversationMember,
  LandingRequest,
  SyncJobSnapshot,
} from "./types";

export interface ConversationViewProps {
  readonly conversationId: string;
  readonly displayTitle: string;
  readonly isMainConversation: boolean;
  readonly projectId: string | null;
  readonly isArchived: boolean;
  /** 小窓内で描画されている場合は true（ヘッダの未所属ノート導線等を調整） */
  readonly isInWindow?: boolean;
  readonly landingRequest?: LandingRequest | null;
  readonly onLandingHandled?: () => void;
  readonly onLandingFailed?: (message: string) => void;
  readonly className?: string;
}

/**
 * S8・S9・会話小窓で共用する会話本体コンポーネント（判断1・3・4・5・6・7・9・12）。
 */
export function ConversationView({
  conversationId,
  displayTitle,
  isMainConversation,
  projectId,
  isArchived,
  isInWindow = false,
  landingRequest = null,
  onLandingHandled,
  onLandingFailed,
  className,
}: ConversationViewProps) {
  const engine = useOutboxEngine();
  const { projects } = useProjects();
  const { hasZeroEnabledProviders } = useProvidersStatus(conversationId);
  const { open: openWindow } = useWindows();

  const session = useConversationSyncSession(conversationId, { enabled: true });

  const viewState = useSyncExternalStore(
    (onStoreChange) => conversationSessionStore.subscribeView(conversationId, onStoreChange),
    () => conversationSessionStore.getViewState(conversationId),
  );

  // メンバー一覧取得（名前解決用の全メンバー＋指名先候補）
  const [allMembers, setAllMembers] = useState<readonly ConversationMember[]>([]);
  const [projectCandidates, setProjectCandidates] = useState<readonly ConversationMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(true);
  const [membersError, setMembersError] = useState<string | null>(null);

  const loadMembers = useCallback(
    async (signal?: AbortSignal) => {
      setMembersLoading(true);
      setMembersError(null);
      try {
        const members = await fetchMembers(true, signal);
        if (signal?.aborted) return;
        setAllMembers(members);
        if (projectId) {
          const assignments = await fetchProjectMembers(projectId, signal);
          if (signal?.aborted) return;
          setProjectCandidates(
            assignments.filter((a) => a.is_active && !a.member.is_archived).map((a) => a.member),
          );
        } else {
          setProjectCandidates(members.filter((m) => !m.is_archived));
        }
      } catch (err) {
        if (signal?.aborted) return;
        setMembersError(
          err instanceof ConversationApiError ? err.message : "メンバー一覧を取得できませんでした",
        );
      } finally {
        if (!signal?.aborted) {
          setMembersLoading(false);
        }
      }
    },
    [projectId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadMembers(controller.signal);
    return () => controller.abort();
  }, [loadMembers]);

  // 開いた会話を記録（メイン面表示時のみ・判断7）
  useEffect(() => {
    if (!isInWindow) {
      conversationSessionStore.recordOpenedConversation(conversationId);
    }
  }, [conversationId, isInWindow]);

  const membersById = useMemo(() => {
    const map = new Map<string, ConversationMember>();
    for (const m of allMembers) {
      map.set(m.id, m);
    }
    return map;
  }, [allMembers]);

  const candidateMembers = useMemo(
    () => (projectId ? projectCandidates : allMembers.filter((m) => !m.is_archived)),
    [projectId, projectCandidates, allMembers],
  );

  const jobsByOrigin = useMemo(() => {
    const map = new Map<string, SyncJobSnapshot[]>();
    for (const job of session.jobSnapshots) {
      let list = map.get(job.message_id);
      if (!list) {
        list = [];
        map.set(job.message_id, list);
      }
      list.push(job);
    }
    return map;
  }, [session.jobSnapshots]);

  // スクロール位置管理（末尾追従・過去ログ閲覧時の基準メッセージ保持・新着案内）
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const prevRowCountRef = useRef<number>(session.displayState.rows.length);
  const [hasUnreadNew, setHasUnreadNew] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [focusStatusBarId, setFocusStatusBarId] = useState<string | null>(null);
  const [threadLandingTarget, setThreadLandingTarget] = useState<{
    readonly threadConversationId: string;
    readonly messageId: string;
  } | null>(null);
  const [landingError, setLandingError] = useState<string | null>(null);
  const [threadActionError, setThreadActionError] = useState<string | null>(null);

  // 「別の会話を小窓で開く」メニュー（判断12）
  const [miniWindowMenuOpen, setMiniWindowMenuOpen] = useState(false);
  const [miniWindowBusy, setMiniWindowBusy] = useState(false);
  const [miniWindowError, setMiniWindowError] = useState<string | null>(null);

  const scrollToBottom = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setHasUnreadNew(false);
    conversationSessionStore.updateViewState(conversationId, (prev) => ({
      ...prev,
      followTail: true,
      anchorMessageId: null,
      anchorOffsetPx: 0,
    }));
  }, [conversationId]);

  const scrollToMessage = useCallback((messageId: string, focusJobBar = false) => {
    setHighlightedId(messageId);
    setFocusStatusBarId(focusJobBar ? messageId : null);
    window.requestAnimationFrame(() => {
      const container = scrollContainerRef.current;
      if (!container) return;
      const selector = focusJobBar
        ? `[data-testid="job-status-bar-${CSS.escape(messageId)}"]`
        : `[data-message-id="${CSS.escape(messageId)}"]`;
      const target =
        container.querySelector<HTMLElement>(selector) ??
        container.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
      if (target) {
        target.scrollIntoView({ block: "center", behavior: "auto" });
        target.focus?.();
      }
    });
  }, []);

  // 行数増加時の末尾追従／新着案内
  useEffect(() => {
    const currentCount = session.displayState.rows.length;
    const prevCount = prevRowCountRef.current;
    prevRowCountRef.current = currentCount;

    if (landingRequest) return;

    if (currentCount > prevCount) {
      if (viewState.followTail) {
        window.requestAnimationFrame(() => {
          const el = scrollContainerRef.current;
          if (el) {
            el.scrollTop = el.scrollHeight;
          }
        });
      } else {
        setHasUnreadNew(true);
      }
    }
  }, [session.displayState.rows.length, viewState.followTail, landingRequest]);

  // 初回ロード完了時の位置復元（着地指定がない場合）
  const initialPositionedRef = useRef(false);
  useEffect(() => {
    void conversationId;
    initialPositionedRef.current = false;
  }, [conversationId]);

  useEffect(() => {
    if (!session.hasLoadedOnce || initialPositionedRef.current || landingRequest) return;
    initialPositionedRef.current = true;

    const el = scrollContainerRef.current;
    if (!el) return;

    if (viewState.followTail || !viewState.anchorMessageId) {
      window.requestAnimationFrame(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
        }
      });
    } else {
      const anchor = el.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(viewState.anchorMessageId)}"]`,
      );
      if (anchor) {
        el.scrollTop = Math.max(0, anchor.offsetTop - viewState.anchorOffsetPx);
      }
    }
  }, [
    session.hasLoadedOnce,
    landingRequest,
    viewState.followTail,
    viewState.anchorMessageId,
    viewState.anchorOffsetPx,
  ]);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 36;

    if (nearBottom) {
      setHasUnreadNew(false);
      if (!viewState.followTail) {
        conversationSessionStore.updateViewState(conversationId, (prev) => ({
          ...prev,
          followTail: true,
          anchorMessageId: null,
          anchorOffsetPx: 0,
        }));
      }
      return;
    }

    // 過去ログ閲覧中：表示上端に近いメッセージ ID と相対位置を記録
    const items = el.querySelectorAll<HTMLElement>("[data-message-id]");
    let anchorId: string | null = null;
    let anchorOffset = 0;
    for (const item of items) {
      if (item.offsetTop + item.offsetHeight >= el.scrollTop) {
        anchorId = item.getAttribute("data-message-id");
        anchorOffset = item.offsetTop - el.scrollTop;
        break;
      }
    }
    conversationSessionStore.updateViewState(conversationId, (prev) => ({
      ...prev,
      followTail: false,
      anchorMessageId: anchorId,
      anchorOffsetPx: anchorOffset,
    }));
  }, [conversationId, viewState.followTail]);

  // 着地処理（判断9：message パラメータ着地／S11 スレッドを開く）
  const handledLandingKeyRef = useRef<string | null>(null);
  const landingKey = landingRequest
    ? `${landingRequest.messageId}:${landingRequest.threadConversationId ?? ""}:${landingRequest.rootMessageId ?? ""}`
    : null;

  const executeLanding = useCallback(async () => {
    if (!landingRequest || !session.hasLoadedOnce) return;
    setLandingError(null);

    // 1. 親会話内の行にある場合
    const directRow = session.displayState.rows.find(
      (r) => r.message_id === landingRequest.messageId,
    );
    if (directRow) {
      const hasJobs = (jobsByOrigin.get(landingRequest.messageId)?.length ?? 0) > 0;
      scrollToMessage(landingRequest.messageId, hasJobs);
      onLandingHandled?.();
      return;
    }

    // 2. スレッド情報が明示されている場合（S11 等）
    if (landingRequest.threadConversationId && landingRequest.rootMessageId) {
      conversationSessionStore.expandThread(conversationId, {
        threadConversationId: landingRequest.threadConversationId,
        rootMessageId: landingRequest.rootMessageId,
        title: "スレッド",
        isArchived: false,
      });
      setThreadLandingTarget({
        threadConversationId: landingRequest.threadConversationId,
        messageId: landingRequest.messageId,
      });
      scrollToMessage(landingRequest.rootMessageId, false);
      return;
    }

    // 3. 親会話配下のスレッド一覧から該当スレッドを探索
    try {
      const threads = await fetchConversations({ parentConversationId: conversationId });
      for (const th of threads) {
        if (!th.root_message_id) continue;
        conversationSessionStore.expandThread(conversationId, {
          threadConversationId: th.id,
          rootMessageId: th.root_message_id,
          title: th.title,
          isArchived: th.is_archived === 1,
        });
        setThreadLandingTarget({
          threadConversationId: th.id,
          messageId: landingRequest.messageId,
        });
        scrollToMessage(th.root_message_id, false);
        return;
      }
      const msg = "指定されたメッセージを取得できませんでした";
      setLandingError(msg);
      onLandingFailed?.(msg);
    } catch {
      const msg = "指定されたメッセージを取得できませんでした";
      setLandingError(msg);
      onLandingFailed?.(msg);
    }
  }, [
    landingRequest,
    session.hasLoadedOnce,
    session.displayState.rows,
    jobsByOrigin,
    conversationId,
    scrollToMessage,
    onLandingHandled,
    onLandingFailed,
  ]);

  useEffect(() => {
    if (!landingKey || !session.hasLoadedOnce) return;
    if (handledLandingKeyRef.current === landingKey) return;
    handledLandingKeyRef.current = landingKey;
    void executeLanding();
  }, [landingKey, session.hasLoadedOnce, executeLanding]);

  // スレッド展開／作成（判断6）
  const handleToggleThread = useCallback(
    async (rootMessageId: string): Promise<string | null> => {
      setThreadActionError(null);
      if (viewState.expandedThreads[rootMessageId]) {
        conversationSessionStore.collapseThread(conversationId, rootMessageId);
        return null;
      }

      const known = session.threadReplyCounts[rootMessageId];
      if (known) {
        conversationSessionStore.expandThread(conversationId, {
          threadConversationId: known.conversation_id,
          rootMessageId,
          title: "スレッド",
          isArchived: false,
        });
        void session.syncNow();
        return null;
      }

      if (isArchived) {
        const msg = "アーカイブ済みのためスレッドを作成できません";
        setThreadActionError(msg);
        return msg;
      }

      try {
        const threadDetail = await createOrOpenThread(conversationId, rootMessageId);
        conversationSessionStore.expandThread(conversationId, {
          threadConversationId: threadDetail.id,
          rootMessageId,
          title: threadDetail.title,
          isArchived: threadDetail.is_archived === 1,
        });
        void session.syncNow();
        return null;
      } catch (err) {
        const msg =
          err instanceof ConversationApiError
            ? err.code === "root_not_branchable"
              ? "この発言からはスレッドを作成できません"
              : err.code === "conversation_archived"
                ? "アーカイブ済みのためスレッドを作成できません"
                : err.message
            : "スレッドを開けませんでした";
        setThreadActionError(msg);
        return msg;
      }
    },
    [conversationId, isArchived, session, viewState.expandedThreads],
  );

  // S8 unresumable 絞り込み再実行（判断13）
  const handleRerunWithProject = useCallback(
    async (params: {
      readonly contentMd: string;
      readonly recipientMemberId: string;
      readonly projectId: string;
    }): Promise<string | null> => {
      const result = await engine.enqueue({
        conversation_id: conversationId,
        content_md: params.contentMd,
        recipients: [{ member_id: params.recipientMemberId }],
        cross_reference_project_id: params.projectId,
      });
      if (!result.ok) {
        return result.message || "再実行の送信に失敗しました";
      }
      void session.syncNow();
      return null;
    },
    [conversationId, engine, session],
  );

  // 別の会話を小窓で開く（判断12）
  const openConversationInMiniWindow = async (
    target:
      | { readonly kind: "main" }
      | { readonly kind: "project"; readonly projectId: string; readonly name: string },
    triggerElement: HTMLElement | null,
  ) => {
    if (miniWindowBusy) return;
    setMiniWindowBusy(true);
    setMiniWindowError(null);
    try {
      let targetDetail: ConversationDetail | null = null;
      let title = "メイン会話";
      if (target.kind === "main") {
        targetDetail = await fetchMainConversation();
        title = "メイン会話";
      } else {
        const list = await fetchConversations({ projectId: target.projectId });
        targetDetail = list.find((c) => c.scope_type === "project_stream") ?? list[0] ?? null;
        title = target.name;
      }
      if (!targetDetail) {
        setMiniWindowError("対象の会話が見つかりませんでした");
        return;
      }
      const resolvedDetail = targetDetail;
      const resolvedTitle = title;
      setMiniWindowMenuOpen(false);
      openWindow({
        target: { kind: "conversation", id: resolvedDetail.id },
        title: resolvedTitle,
        triggerElement,
        renderContent: () => (
          <ConversationView
            conversationId={resolvedDetail.id}
            displayTitle={resolvedTitle}
            isMainConversation={resolvedDetail.scope_type === "main"}
            projectId={resolvedDetail.project_id}
            isArchived={resolvedDetail.is_archived === 1 || resolvedDetail.project_is_archived}
            isInWindow={true}
            className="h-full border-0 rounded-none"
          />
        ),
      });
    } catch {
      setMiniWindowError("会話を開けませんでした");
    } finally {
      setMiniWindowBusy(false);
    }
  };

  const miniWindowTargets = useMemo(() => {
    const items: Array<
      | { readonly key: string; readonly kind: "main"; readonly label: string }
      | {
          readonly key: string;
          readonly kind: "project";
          readonly projectId: string;
          readonly label: string;
        }
    > = [];
    if (!isMainConversation) {
      items.push({ key: "main", kind: "main", label: "メイン会話" });
    }
    for (const p of projects) {
      if (p.id === projectId) continue;
      items.push({
        key: `project:${p.id}`,
        kind: "project",
        projectId: p.id,
        label: p.status === "archived" ? `${p.name}（アーカイブ済み）` : p.name,
      });
    }
    return items;
  }, [isMainConversation, projects, projectId]);

  return (
    <section
      data-testid={`conversation-view-${conversationId}`}
      className={cn(
        "flex h-full min-h-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border bg-surface",
        className,
      )}
    >
      {/* 会話ヘッダ */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="truncate text-base font-semibold text-foreground">{displayTitle}</h2>
          {isArchived ? (
            <span className="text-xs font-medium text-muted-foreground">アーカイブ済み</span>
          ) : null}
          {session.isSyncing && session.hasLoadedOnce ? (
            <span className="text-xs text-muted-foreground">同期中…</span>
          ) : null}
        </div>

        <div className="relative flex flex-wrap items-center gap-2">
          {isMainConversation && !isInWindow ? (
            <Button variant="ghost" size="sm" asChild>
              <Link to="/documents/unaffiliated" data-testid="s8-unaffiliated-notes-link">
                未所属ノート
              </Link>
            </Button>
          ) : null}

          {miniWindowTargets.length > 0 ? (
            <div className="relative">
              <Button
                variant="outline"
                size="sm"
                aria-expanded={miniWindowMenuOpen}
                data-testid={`open-mini-window-menu-${conversationId}`}
                onClick={() => {
                  setMiniWindowMenuOpen((prev) => !prev);
                  setMiniWindowError(null);
                }}
              >
                別の会話を小窓で開く
              </Button>
              {miniWindowMenuOpen ? (
                <div
                  role="menu"
                  data-testid="mini-window-menu"
                  className="absolute right-0 z-20 mt-1 w-56 rounded-[var(--radius-md)] border border-border-strong bg-surface p-1 shadow-sm"
                >
                  {miniWindowTargets.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      role="menuitem"
                      disabled={miniWindowBusy}
                      onClick={(event) =>
                        void openConversationInMiniWindow(
                          item.kind === "main"
                            ? { kind: "main" }
                            : { kind: "project", projectId: item.projectId, name: item.label },
                          event.currentTarget,
                        )
                      }
                      className="flex min-h-9 w-full items-center rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-background disabled:opacity-50"
                    >
                      <span className="truncate">{item.label}</span>
                    </button>
                  ))}
                  {miniWindowError ? (
                    <p role="alert" className="px-2.5 py-1 text-xs text-state-failed-foreground">
                      {miniWindowError}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      {/* 完了通知領域（判断4：aria-live＋対象行へ移動） */}
      <div
        aria-live="polite"
        data-testid={`completed-notices-${conversationId}`}
        className="shrink-0 space-y-1.5 px-4 pt-2 empty:hidden"
      >
        {session.completedNotices.map((notice) => (
          <StatusBanner
            key={notice.jobId}
            role="status"
            title="返答が完了しました"
            className="rounded-[var(--radius-md)]"
            actions={
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    scrollToMessage(notice.resultMessageId ?? notice.messageId);
                    session.dismissCompletedNotice(notice.jobId);
                  }}
                >
                  対象行へ移動
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => session.dismissCompletedNotice(notice.jobId)}
                >
                  閉じる
                </Button>
              </>
            }
          />
        ))}
      </div>

      {/* 着地失敗・スレッド操作エラー */}
      {landingError ? (
        <div className="shrink-0 px-4 pt-2">
          <StatusBanner
            role="alert"
            title={landingError}
            titleTone="failed"
            className="rounded-[var(--radius-md)]"
            actions={
              <Button variant="outline" size="sm" onClick={() => void executeLanding()}>
                再試行
              </Button>
            }
          />
        </div>
      ) : null}

      {threadActionError ? (
        <div className="shrink-0 px-4 pt-2">
          <StatusBanner
            role="alert"
            title={threadActionError}
            titleTone="failed"
            className="rounded-[var(--radius-md)]"
            actions={
              <Button variant="ghost" size="sm" onClick={() => setThreadActionError(null)}>
                閉じる
              </Button>
            }
          />
        </div>
      ) : null}

      {/* メッセージ列 */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        data-testid={`message-list-${conversationId}`}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
      >
        {session.syncError && !session.hasLoadedOnce ? (
          <FetchErrorView
            variant="initial"
            target="会話"
            detail={session.syncError}
            retrying={session.isSyncing}
            onRetry={() => void session.syncNow()}
          />
        ) : (
          <div className="flex flex-col gap-[var(--density-message-gap)]">
            {session.syncError && session.hasLoadedOnce ? (
              <FetchErrorView
                variant="update"
                target="会話"
                lastFetchedAt={session.lastFetchedAt}
                detail={session.syncError}
                retrying={session.isSyncing}
                onRetry={() => void session.syncNow()}
              />
            ) : null}

            {session.displayState.rows.length === 0 ? (
              <p
                data-testid={`conversation-empty-${conversationId}`}
                className="py-8 text-center text-sm text-muted-foreground"
              >
                {session.hasLoadedOnce ? "まだ発言はありません。" : "会話を読み込み中…"}
              </p>
            ) : (
              session.displayState.rows.map((row) => {
                const expandedThread =
                  row.kind === "confirmed"
                    ? (viewState.expandedThreads[row.message_id] ?? null)
                    : null;
                const threadInfo =
                  row.kind === "confirmed"
                    ? (session.threadReplyCounts[row.message_id] ?? null)
                    : null;

                return (
                  <MessageRow
                    key={`${row.kind}:${row.message_id}`}
                    row={row}
                    allRows={session.displayState.rows}
                    jobsForOrigin={
                      row.kind === "confirmed" ? (jobsByOrigin.get(row.message_id) ?? []) : []
                    }
                    membersById={membersById}
                    projects={projects}
                    isMainConversation={isMainConversation}
                    isThread={false}
                    isArchived={isArchived}
                    hasZeroEnabledProviders={hasZeroEnabledProviders}
                    hasCaughtUpToBoundary={session.hasCaughtUpToBoundary}
                    hasSyncError={session.syncError !== null}
                    frozenNowMs={session.lastFetchedAtMs}
                    highlighted={highlightedId === row.message_id}
                    focusStatusBar={focusStatusBarId === row.message_id}
                    threadInfo={threadInfo}
                    isThreadExpanded={expandedThread !== null}
                    onToggleThread={(rootId) => void handleToggleThread(rootId)}
                    onSyncNow={session.syncNow}
                    onRerunWithProject={isMainConversation ? handleRerunWithProject : undefined}
                    onOpenThreadForOrigin={handleToggleThread}
                    threadSlot={
                      row.kind === "confirmed" && expandedThread ? (
                        <InlineThread
                          threadConversationId={expandedThread.threadConversationId}
                          title={expandedThread.title}
                          threadIsArchived={expandedThread.isArchived}
                          parentIsArchived={isArchived}
                          isMainConversation={isMainConversation}
                          rootMessage={row.message}
                          membersById={membersById}
                          candidateMembers={candidateMembers}
                          projects={projects}
                          hasZeroEnabledProviders={hasZeroEnabledProviders}
                          landingMessageId={
                            threadLandingTarget?.threadConversationId ===
                            expandedThread.threadConversationId
                              ? threadLandingTarget.messageId
                              : null
                          }
                          onLandingHandled={() => {
                            setThreadLandingTarget(null);
                            onLandingHandled?.();
                          }}
                          onClose={() =>
                            conversationSessionStore.collapseThread(conversationId, row.message_id)
                          }
                          onReplyCountSync={() => void session.syncNow()}
                        />
                      ) : null
                    }
                  />
                );
              })
            )}
          </div>
        )}
      </div>

      {/* 新着案内（メッセージ列の下端、コンポーザの直上・骨格 §3） */}
      {hasUnreadNew ? (
        <div className="flex shrink-0 justify-center border-t border-border bg-background py-1.5">
          <Button
            variant="outline"
            size="sm"
            data-testid={`jump-to-latest-${conversationId}`}
            onClick={scrollToBottom}
          >
            新着へ移動
          </Button>
        </div>
      ) : null}

      {/* コンポーザ */}
      <ConversationComposer
        conversationId={conversationId}
        targetLabel={displayTitle}
        candidateMembers={candidateMembers}
        membersLoading={membersLoading}
        membersError={membersError}
        onRetryMembers={() => void loadMembers()}
        isArchived={isArchived}
        hasZeroEnabledProviders={hasZeroEnabledProviders}
        onEnqueued={() => {
          void session.syncNow();
          if (viewState.followTail) {
            scrollToBottom();
          }
        }}
      />
    </section>
  );
}
