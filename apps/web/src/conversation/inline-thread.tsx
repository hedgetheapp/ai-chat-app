import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FetchErrorView } from "../components/anomaly";
import { Markdown } from "../components/markdown";
import { MemberIcon } from "../components/member/member-icon";
import { ContextualDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import type { ProjectSummary } from "../frame";
import type { ConfirmedMessage } from "../lib/outbox";
import { ConversationComposer } from "./composer";
import { MessageRow } from "./message-row";
import { useConversationSyncSession } from "./sync-session";
import type { ConversationMember, SyncJobSnapshot } from "./types";

export interface InlineThreadProps {
  readonly threadConversationId: string;
  readonly title: string;
  readonly threadIsArchived: boolean;
  readonly parentIsArchived: boolean;
  readonly isMainConversation: boolean;
  readonly rootMessage: ConfirmedMessage;
  readonly membersById: ReadonlyMap<string, ConversationMember>;
  readonly candidateMembers: readonly ConversationMember[];
  readonly projects: readonly ProjectSummary[];
  readonly hasZeroEnabledProviders: boolean;
  readonly landingMessageId?: string | null;
  readonly onLandingHandled?: () => void;
  readonly onClose: () => void;
  readonly onReplyCountSync?: () => void;
}

/**
 * S10 インラインスレッド（判断6）。
 * - 分岐元直下にインライン展開し、独立した同期セッションとコンポーザを持つ
 * - 先頭に分岐元を出典付きで表示する（分岐元本文は Markdown 描画）
 */
export function InlineThread({
  threadConversationId,
  title,
  threadIsArchived,
  parentIsArchived,
  isMainConversation,
  rootMessage,
  membersById,
  candidateMembers,
  projects,
  hasZeroEnabledProviders,
  landingMessageId = null,
  onLandingHandled,
  onClose,
  onReplyCountSync,
}: InlineThreadProps) {
  const session = useConversationSyncSession(threadConversationId, { enabled: true });
  const listRef = useRef<HTMLDivElement | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [focusStatusBarId, setFocusStatusBarId] = useState<string | null>(null);

  const isArchived = threadIsArchived || parentIsArchived;

  // スレッド展開時・同期完了時に親会話の返信件数再取得を促す（B5 §3）
  useEffect(() => {
    if (session.hasLoadedOnce) {
      onReplyCountSync?.();
    }
  }, [session.hasLoadedOnce, onReplyCountSync]);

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

  const scrollToMessage = useCallback((messageId: string, focusJobBar = false) => {
    setHighlightedId(messageId);
    setFocusStatusBarId(focusJobBar ? messageId : null);
    window.requestAnimationFrame(() => {
      const container = listRef.current;
      if (!container) return;
      const selector = focusJobBar
        ? `[data-testid="job-status-bar-${CSS.escape(messageId)}"]`
        : `[data-message-id="${CSS.escape(messageId)}"]`;
      const el =
        container.querySelector<HTMLElement>(selector) ??
        container.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
      if (el) {
        el.scrollIntoView({ block: "center", behavior: "auto" });
        el.focus?.();
      }
    });
  }, []);

  // 着地処理（判断9）
  useEffect(() => {
    if (!landingMessageId || !session.hasLoadedOnce) return;
    const found = session.displayState.rows.some((r) => r.message_id === landingMessageId);
    if (found) {
      const hasJobs = (jobsByOrigin.get(landingMessageId)?.length ?? 0) > 0;
      scrollToMessage(landingMessageId, hasJobs);
      onLandingHandled?.();
    }
  }, [
    landingMessageId,
    session.hasLoadedOnce,
    session.displayState.rows,
    jobsByOrigin,
    scrollToMessage,
    onLandingHandled,
  ]);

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
      aria-label={`スレッド：${title || "スレッド"}`}
      data-testid={`inline-thread-${threadConversationId}`}
      className="mt-3 rounded-[var(--radius-md)] border border-border-strong bg-background"
    >
      {/* スレッドヘッダ */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h4 className="truncate text-sm font-semibold text-foreground">
            {title.trim() || "スレッド"}
          </h4>
          {threadIsArchived ? (
            <span className="text-xs text-muted-foreground">アーカイブ済みスレッド</span>
          ) : null}
        </div>
        <Button variant="ghost" size="sm" onClick={onClose}>
          スレッドを閉じる
        </Button>
      </div>

      {/* 分岐元の出典付き表示（B5 §8：本文は Markdown 描画） */}
      <div
        data-testid={`thread-origin-${rootMessage.id}`}
        className="border-b border-border bg-surface px-3 py-2.5 text-xs"
      >
        <div className="flex flex-wrap items-center gap-[var(--member-icon-gap)] text-muted-foreground">
          <span>分岐元：</span>
          {rootIsAi ? (
            <MemberIcon
              iconPresetId={rootMember?.icon_preset_id ?? null}
              name={rootSenderName}
              size="sm"
            />
          ) : null}
          <span className="font-medium text-foreground">{rootSenderName}</span>
          <ContextualDateTime value={rootMessage.created_at} />
        </div>
        <div className="mt-1.5">
          <Markdown content={rootMessage.content_md} />
        </div>
      </div>

      {/* 完了通知領域（判断4） */}
      <div aria-live="polite" className="px-3 pt-2 empty:hidden">
        {session.completedNotices.map((notice) => (
          <div
            key={notice.jobId}
            className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-border-strong bg-surface px-3 py-1.5 text-xs"
          >
            <span>スレッド内の返答が完了しました</span>
            <div className="flex items-center gap-1.5">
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
            </div>
          </div>
        ))}
      </div>

      {/* 異常状態表示 */}
      {session.syncError && !session.hasLoadedOnce ? (
        <div className="p-3">
          <FetchErrorView
            variant="initial"
            target="スレッド"
            detail={session.syncError}
            retrying={session.isSyncing}
            onRetry={() => void session.syncNow()}
          />
        </div>
      ) : (
        <div ref={listRef} className="space-y-3 p-3">
          {session.syncError && session.hasLoadedOnce ? (
            <FetchErrorView
              variant="update"
              target="スレッド"
              lastFetchedAt={session.lastFetchedAt}
              detail={session.syncError}
              retrying={session.isSyncing}
              onRetry={() => void session.syncNow()}
            />
          ) : null}

          {session.displayState.rows.length === 0 ? (
            <p className="py-2 text-xs text-muted-foreground">
              {session.hasLoadedOnce ? "返信はまだありません。" : "読み込み中…"}
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              {session.displayState.rows.map((row) => (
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
                  isThread={true}
                  isArchived={isArchived}
                  hasZeroEnabledProviders={hasZeroEnabledProviders}
                  hasCaughtUpToBoundary={session.hasCaughtUpToBoundary}
                  hasSyncError={session.syncError !== null}
                  frozenNowMs={session.lastFetchedAtMs}
                  highlighted={highlightedId === row.message_id}
                  focusStatusBar={focusStatusBarId === row.message_id}
                  onSyncNow={session.syncNow}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* スレッド用コンポーザ */}
      <ConversationComposer
        conversationId={threadConversationId}
        targetLabel={title.trim() || "スレッド"}
        candidateMembers={candidateMembers}
        isArchived={isArchived}
        hasZeroEnabledProviders={hasZeroEnabledProviders}
        compact={true}
        onEnqueued={() => {
          void session.syncNow();
          onReplyCountSync?.();
        }}
      />
    </section>
  );
}
