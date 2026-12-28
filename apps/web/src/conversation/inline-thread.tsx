import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { FetchErrorView } from "../components/anomaly";
import { Markdown, type MarkdownProps } from "../components/markdown";
import { MemberIcon } from "../components/member/member-icon";
import { Button } from "../components/ui/button";
import type { ProjectSummary } from "../frame";
import type { ConfirmedMessage } from "../lib/outbox";
import { fetchConversationDetail } from "./api";
import { ConversationComposer, type PendingThreadCreateResult } from "./composer";
import { matchesThread } from "./landing";
import { MessageRow } from "./message-row";
import { captureScrollPosition, restoreScrollPosition } from "./scroll-position";
import { CompletionPills, LimitNotice, StageTime } from "./stage-one";
import { conversationSessionStore } from "./store";
import { useConversationSyncSession } from "./sync-session";
import { SyncTools, useNoticeJump } from "./sync-tools";
import type { ConversationDetail, ConversationMember, SyncJobSnapshot } from "./types";

export interface InlineThreadProps {
  readonly threadConversationId: string | null;
  readonly title: string;
  readonly threadIsArchived: boolean;
  readonly parentIsArchived: boolean;
  readonly isMainConversation: boolean;
  /** 表示中の会話のプロジェクト（null はメイン会話を表示中）。 */
  readonly viewProjectId: string | null;
  readonly rootMessage: ConfirmedMessage;
  readonly rootNoteView?: MarkdownProps["noteView"];
  readonly onNoteOpen?: MarkdownProps["onNoteOpen"];
  readonly membersById: ReadonlyMap<string, ConversationMember>;
  readonly candidateMembers: readonly ConversationMember[];
  readonly membersLoading?: boolean;
  readonly membersError?: string | null;
  readonly projects: readonly ProjectSummary[];
  readonly hasZeroEnabledProviders: boolean;
  readonly stageOne?: boolean;
  readonly limitState?: "near" | "reached";
  readonly visible?: boolean;
  readonly verifiedParent?: boolean;
  readonly landingChild?: RefObject<string | null>;
  readonly onClose: () => void;
  readonly onCreateThread?: () => Promise<PendingThreadCreateResult>;
  readonly onReplyCountSync?: () => void;
  readonly onKnownJobs?: (threadId: string, jobs: readonly SyncJobSnapshot[] | null) => void;
  readonly composerRequest?: object | null;
  readonly onComposerRequestHandled?: (request: object) => void;
}

/**
 * S10 インラインスレッド（判断6）。
 * - 分岐元直下にインライン展開し、独立した同期セッションとコンポーザを持つ
 * - 先頭に分岐元を出典付きで表示する（分岐元本文は Markdown 描画）
 */
export function InlineThread({
  threadConversationId,
  title: savedTitle,
  threadIsArchived: archivedHint,
  parentIsArchived,
  isMainConversation,
  viewProjectId,
  rootMessage,
  rootNoteView,
  onNoteOpen,
  membersById,
  candidateMembers,
  membersLoading,
  membersError,
  projects,
  hasZeroEnabledProviders,
  stageOne = false,
  limitState,
  visible = true,
  verifiedParent = false,
  landingChild,
  onClose,
  onCreateThread,
  onReplyCountSync,
  onKnownJobs,
  composerRequest,
  onComposerRequestHandled,
}: InlineThreadProps) {
  const isPending = threadConversationId === null;
  const [retry, setRetry] = useState(0);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const { conversation_id: parentId, project_id: projectId, id: rootId } = rootMessage;
  const isPendingSubmitting = useSyncExternalStore(
    (notify) =>
      isPending
        ? conversationSessionStore.subscribePendingThreadDraft(parentId, rootId, notify)
        : () => {},
    () =>
      isPending ? conversationSessionStore.isPendingThreadSubmitting(parentId, rootId) : false,
  );
  useLayoutEffect(() => {
    void retry;
    setDetail(null);
    setFailed(false);
    if (threadConversationId === null) return;
    const owner = new AbortController();
    void fetchConversationDetail(threadConversationId, owner.signal).then(
      (next) => {
        if (owner.signal.aborted) return;
        if (next.id !== threadConversationId || !matchesThread(next, parentId, projectId, rootId)) {
          setFailed(true);
          return;
        }
        setDetail(next);
      },
      () => {
        if (!owner.signal.aborted) setFailed(true);
      },
    );
    return () => owner.abort();
  }, [threadConversationId, parentId, projectId, rootId, retry]);
  const title = detail?.title.trim() || savedTitle;
  const threadIsArchived =
    !isPending &&
    (archivedHint ||
      detail?.is_archived === 1 ||
      detail?.project_is_archived === true ||
      detail?.project_status === "archived");
  const isArchived = isPending ? parentIsArchived : !detail || threadIsArchived || parentIsArchived;
  const listRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const resolved = !isPending && (verifiedParent || !!detail);
  const session = useConversationSyncSession(resolved ? threadConversationId : null, {
    visible,
    list: listRef,
  });
  const jump = useNoticeJump(session, listRef);

  useLayoutEffect(() => {
    if (!threadConversationId || !detail || !session.hasLoadedOnce || !onKnownJobs) return;
    onKnownJobs(threadConversationId, session.jobSnapshots);
  }, [detail, onKnownJobs, session.hasLoadedOnce, session.jobSnapshots, threadConversationId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 詳細の切替時にも cleanup で既知ジョブを解除する必要があるため、依存に意図的に含める
  useLayoutEffect(() => {
    if (!threadConversationId) return;
    return () => onKnownJobs?.(threadConversationId, null);
  }, [detail, onKnownJobs, threadConversationId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 行・同期状態の変化でも位置復元を再実行する起動条件として依存に意図的に含める
  useLayoutEffect(() => {
    const viewport = listRef.current;
    const content = contentRef.current;
    if (!threadConversationId || !visible || !viewport || !content) return;
    const restore = () => {
      if (landingChild?.current === threadConversationId) return;
      const saved = conversationSessionStore.getThreadPosition(threadConversationId);
      if (saved) restoreScrollPosition(viewport, saved);
    };
    restore();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(restore);
    observer.observe(viewport);
    observer.observe(content);
    for (const row of content.querySelectorAll("[data-row-kind]")) observer.observe(row);
    return () => observer.disconnect();
  }, [session.displayState.rows, session.syncError, threadConversationId, visible, landingChild]);

  useLayoutEffect(() => {
    if (!composerRequest || !visible || (!isPending && !detail && !failed)) return;
    const section = sectionRef.current;
    if (!section) return;
    const input = section.querySelector<HTMLTextAreaElement>("form textarea");
    const target = input ?? section;
    target.scrollIntoView({ block: "nearest" });
    target.focus({ preventScroll: true });
    if (document.activeElement === target) onComposerRequestHandled?.(composerRequest);
  }, [composerRequest, detail, failed, isPending, onComposerRequestHandled, visible]);
  const count = session.displayState.rows.filter((r) => r.kind === "confirmed").length;
  const previous = useRef<number | null>(null);
  const notify = useRef(onReplyCountSync);
  useLayoutEffect(() => {
    notify.current = onReplyCountSync;
  }, [onReplyCountSync]);
  useEffect(() => {
    if (!resolved || !session.hasLoadedOnce) return;
    const changed = previous.current === null || previous.current !== count;
    previous.current = count;
    if (changed) notify.current?.();
  }, [resolved, session.hasLoadedOnce, count]);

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

  const rootIsAi = rootMessage.sender_type === "ai_member";
  const rootMember =
    rootIsAi && rootMessage.sender_member_id
      ? (membersById.get(rootMessage.sender_member_id) ?? null)
      : null;
  const rootSenderName = rootIsAi
    ? (rootMember?.name ?? rootMessage.sender_member_id?.slice(0, 8) ?? "AI メンバー")
    : "清志";

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      data-cv-thread={stageOne || undefined}
      data-thread-ready={
        (!isPending && detail?.id === threadConversationId && !failed) || undefined
      }
      data-thread-scroll-anchor={rootId}
      aria-label={`スレッド：${title || "スレッド"}`}
      data-testid={
        isPending ? `inline-thread-pending-${rootId}` : `inline-thread-${threadConversationId}`
      }
      className="mt-3 rounded-[var(--radius-md)] border border-border-strong bg-background"
    >
      {/* スレッドヘッダ */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h4 className="truncate text-sm font-semibold text-foreground">
            {title.trim() || "スレッド"}
          </h4>
          {!isPending && !detail ? (
            <span>{failed ? "スレッド情報を確認できません" : "スレッドを確認中"}</span>
          ) : null}
          {!isPending && failed ? (
            <Button variant="outline" size="sm" onClick={() => setRetry((n) => n + 1)}>
              スレッド情報を再取得
            </Button>
          ) : null}
          {isPendingSubmitting ? (
            <span role="status" className="text-xs text-muted-foreground">
              スレッド作成中…
            </span>
          ) : null}
          {threadIsArchived ? (
            <span className="text-xs text-muted-foreground">アーカイブ済みスレッド</span>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={isPendingSubmitting}
          title={isPendingSubmitting ? "スレッド作成中は閉じられません" : undefined}
          onClick={onClose}
        >
          スレッドを閉じる
        </Button>
      </div>

      {/* 分岐元の出典付き表示（B5 §8：本文は Markdown 描画） */}
      <div
        data-testid={`thread-origin-${rootMessage.id}`}
        className="border-b border-border bg-surface px-3 py-2.5 text-xs"
      >
        <div className="flex flex-wrap items-center gap-[var(--member-icon-gap)] text-muted-foreground">
          <StageTime value={rootMessage.created_at} />
          <span>分岐元：</span>
          {rootIsAi ? (
            <MemberIcon
              memberId={rootMessage.sender_member_id}
              themeColor={rootMember?.theme_color}
              iconPresetId={rootMember?.icon_preset_id ?? null}
              name={rootSenderName}
              size="sm"
            />
          ) : null}
          <span className="font-medium text-foreground">{rootSenderName}</span>
          {rootMember?.role_title && <small>{rootMember.role_title}</small>}
        </div>
        <div className="mt-1.5">
          <Markdown
            content={rootMessage.content_md}
            noteView={
              rootNoteView &&
              rootNoteView.conversationId === parentId &&
              rootNoteView.scope.projectId === projectId &&
              projectId === viewProjectId
                ? rootNoteView
                : undefined
            }
            onNoteOpen={onNoteOpen}
          />
        </div>
      </div>

      {!isPending && threadConversationId !== null ? (
        <>
          <LimitNotice
            state={
              detail && !session.syncError && session.hasCaughtUpToBoundary ? limitState : undefined
            }
          />
          <SyncTools session={session} />
          <div
            ref={listRef}
            data-sync-viewport=""
            data-testid={`thread-message-list-${threadConversationId}`}
            className="max-h-[min(20rem,45dvh)] overflow-y-auto [overflow-anchor:none]"
            onScroll={(event) => {
              session.onViewportScroll();
              const position = captureScrollPosition(event.currentTarget);
              if (position)
                conversationSessionStore.setThreadPosition(threadConversationId, position);
            }}
          >
            <div ref={contentRef} className="space-y-3 p-3">
              {session.syncError ? (
                <FetchErrorView
                  variant={session.hasLoadedOnce ? "update" : "initial"}
                  target="スレッド"
                  lastFetchedAt={session.lastFetchedAt}
                  detail={session.syncError}
                  retrying={session.isSyncing}
                  onRetry={() => void session.syncNow()}
                />
              ) : null}
              {!session.syncError && session.displayState.rows.length === 0 ? (
                <p className="py-2 text-xs text-muted-foreground">
                  {session.hasLoadedOnce ? "返信はまだありません。" : "読み込み中…"}
                </p>
              ) : (
                <div className="flex flex-col gap-3">
                  {session.displayState.rows.map((row) => (
                    <MessageRow
                      key={`${row.kind}:${row.message_id}`}
                      stageOne={stageOne}
                      row={row}
                      allRows={session.displayState.rows}
                      jobsForOrigin={
                        row.kind === "confirmed" ? (jobsByOrigin.get(row.message_id) ?? []) : []
                      }
                      membersById={membersById}
                      projects={projects}
                      isMainConversation={isMainConversation}
                      viewProjectId={viewProjectId}
                      isThread={true}
                      isArchived={isArchived}
                      hasZeroEnabledProviders={hasZeroEnabledProviders}
                      hasCaughtUpToBoundary={session.hasCaughtUpToBoundary}
                      hasSyncError={session.syncError !== null}
                      frozenNowMs={session.lastFetchedAtMs}
                      onSyncNow={session.syncNow}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>

          <CompletionPills
            notices={session.completedNotices}
            ownerConversationId={threadConversationId}
            jobs={session.jobSnapshots}
            members={membersById}
            jump={(notice) => void jump(notice)}
            dismiss={(id) => session.dismissCompletedNotice(id)}
          />
        </>
      ) : null}
      {/* スレッド用コンポーザ */}
      <ConversationComposer
        stageOne={stageOne}
        conversationId={threadConversationId}
        pendingThread={
          isPending && onCreateThread
            ? {
                parentConversationId: parentId,
                rootMessageId: rootId,
                onCreateThread,
              }
            : undefined
        }
        targetLabel={title.trim() || "スレッド"}
        candidateMembers={candidateMembers}
        membersLoading={membersLoading}
        membersError={membersError}
        isArchived={isArchived}
        hasZeroEnabledProviders={hasZeroEnabledProviders}
        thread
        compact={true}
      />
    </section>
  );
}
