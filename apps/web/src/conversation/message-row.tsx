import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useOpenJobDetail } from "../board";
import { bindRow } from "../board/pane";
import { Markdown } from "../components/markdown";
import { MemberIcon } from "../components/member/member-icon";
import { ContextualDateTime, FullDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import type { ProjectSummary } from "../frame";
import type { ConversationDisplayRow } from "../lib/outbox";
import { cn } from "../lib/utils";
import { JobStatusBar } from "./job-status-bar";
import {
  getJobStatusPresentation,
  getLocalOutboxRowLabel,
  isMessageBranchable,
  parseSystemStatusNotice,
  publicJobReason,
} from "./labels";
import { proposalFromResponse } from "./proposal";
import { ProposalCard } from "./proposal-card";
import type { ConversationMember, SyncJobSnapshot, ThreadReplyCountEntry } from "./types";

function MessageTimestamp({ value }: { readonly value: string | number }) {
  const [showFull, setShowFull] = useState(false);
  return (
    <button
      type="button"
      onClick={() => setShowFull((prev) => !prev)}
      aria-expanded={showFull}
      className="inline-flex items-center rounded-[var(--radius-sm)] text-xs text-muted-foreground hover:text-foreground"
    >
      {showFull ? <FullDateTime value={value} /> : <ContextualDateTime value={value} />}
    </button>
  );
}

export interface MessageRowProps {
  readonly row: ConversationDisplayRow;
  readonly allRows: readonly ConversationDisplayRow[];
  readonly jobsForOrigin: readonly SyncJobSnapshot[];
  readonly membersById: ReadonlyMap<string, ConversationMember>;
  readonly projects: readonly ProjectSummary[];
  readonly isMainConversation: boolean;
  readonly isThread: boolean;
  readonly isArchived: boolean;
  readonly hasZeroEnabledProviders: boolean;
  readonly hasCaughtUpToBoundary: boolean;
  readonly hasSyncError: boolean;
  readonly frozenNowMs: number | null;
  readonly highlighted?: boolean;
  readonly focusStatusBar?: boolean;
  readonly threadInfo?: ThreadReplyCountEntry | null;
  readonly isThreadExpanded?: boolean;
  readonly onToggleThread?: (rootMessageId: string) => void;
  readonly onSyncNow: (options?: { readonly targetTurn?: number }) => Promise<boolean>;
  readonly onRerunWithProject?: (params: {
    readonly originId: string;
    readonly contentMd: string;
    readonly recipientMemberId: string;
    readonly projectId: string;
  }) => Promise<string | null>;
  readonly onOpenThreadForOrigin?: (rootMessageId: string) => Promise<string | null>;
  readonly threadSlot?: ReactNode;
}

/**
 * 会話メッセージ 1 行の共通描画部品（確定発言・到達通知・送信箱行）。
 */
export function MessageRow({
  row,
  allRows,
  jobsForOrigin,
  membersById,
  projects,
  isMainConversation,
  isThread,
  isArchived,
  hasZeroEnabledProviders,
  hasCaughtUpToBoundary,
  hasSyncError,
  frozenNowMs,
  highlighted = false,
  focusStatusBar = false,
  threadInfo = null,
  isThreadExpanded = false,
  onToggleThread,
  onSyncNow,
  onRerunWithProject,
  onOpenThreadForOrigin,
  threadSlot,
}: MessageRowProps) {
  const openJob = useOpenJobDetail();

  if (row.kind === "local") {
    const status = getLocalOutboxRowLabel(row.entry, row.syncing_after_remote_delete);
    const isFailed = row.entry.state === "failed_permanent";
    const isPausedAuth = row.entry.state === "paused_auth";
    const recipientId = row.entry.request.recipients[0]?.member_id ?? "";
    const recipientMember = recipientId ? membersById.get(recipientId) : undefined;

    return (
      <article
        data-conversation={row.entry.conversation_id}
        data-row-kind={row.kind}
        data-message-id={row.message_id}
        data-testid={`message-row-local-${row.message_id}`}
        tabIndex={highlighted ? -1 : undefined}
        className={cn(
          "border-b border-border pt-[var(--conversation-message-row-start)] pb-[var(--conversation-message-row-end)]",
          highlighted && "ring-2 ring-accent",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground">清志</span>
            {recipientMember ? (
              <span className="text-xs text-muted-foreground">→ {recipientMember.name}</span>
            ) : null}
            <StateBadge state={status.tone} label={status.label} />
            {row.is_conflict_separate ? (
              <span className="text-xs font-medium text-state-failed-foreground">
                重複競合（別枠保持）
              </span>
            ) : null}
          </div>
          <MessageTimestamp value={row.entry.enqueued_at} />
        </div>

        <div
          data-conversation-message-body=""
          className="mt-2 w-full min-w-0 [overflow-wrap:anywhere]"
        >
          <Markdown content={row.entry.request.content_md} />
        </div>

        {isPausedAuth ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>セッションの有効期限が切れています。再ログイン後に送信が再開されます。</span>
            <Button variant="outline" size="sm" asChild>
              <Link to="/login">再ログイン</Link>
            </Button>
          </div>
        ) : null}

        {isFailed ? (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-state-failed-foreground">
              {row.is_conflict_separate
                ? "同じメッセージ ID で別の内容がサーバーで受付済みです。"
                : `送信できませんでした：${
                    row.entry.last_error_message ?? row.entry.last_error_code ?? "要対応"
                  }`}
            </span>
            <Button variant="outline" size="sm" asChild>
              <Link to="/outbox">送信箱で対応する</Link>
            </Button>
          </div>
        ) : null}
      </article>
    );
  }

  const proof = {
    ref: (node: HTMLElement | null) =>
      bindRow(node, () => onSyncNow({ targetTurn: row.message.turn_seq })),
    "data-row-job": row.message.job_id ?? "",
    "data-row-seq": row.message.server_seq,
    "data-ready": hasCaughtUpToBoundary && !hasSyncError,
    "data-sync-error": hasSyncError,
  };

  // 確定行：到達通知行（sender_type === "system"）
  if (row.display_category === "system_status_notice") {
    const payload = parseSystemStatusNotice(row.message.structured_actions_json);
    const pres = payload ? getJobStatusPresentation(payload.status) : null;
    const reason = publicJobReason(payload);

    return (
      <div
        {...proof}
        data-board-kind="notice"
        data-conversation={row.message.conversation_id}
        data-row-kind={row.kind}
        data-turn={row.message.turn_seq}
        data-message-id={row.message_id}
        data-testid={`message-row-system-${row.message_id}`}
        tabIndex={highlighted ? -1 : undefined}
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 border-b border-border pt-[var(--conversation-message-row-start)] pb-[var(--conversation-message-row-end)] text-xs text-muted-foreground",
          highlighted && "ring-2 ring-accent",
        )}
      >
        <div className="flex flex-wrap items-center gap-2">
          {pres ? (
            <StateBadge state={pres.badgeState} label={pres.label} />
          ) : (
            <span className="font-medium text-foreground">状態通知</span>
          )}
          {reason ? <span className="text-foreground">{reason}</span> : null}
          <MessageTimestamp value={row.message.created_at} />
        </div>
        {payload && payload.job_id === row.message.job_id ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={(event) => openJob(payload.job_id, "", event.currentTarget)}
          >
            ジョブ詳細
          </Button>
        ) : null}
      </div>
    );
  }

  // 確定行：通常発言・中断途中本文
  const isAi = row.message.sender_type === "ai_member";
  const senderMember =
    isAi && row.message.sender_member_id
      ? (membersById.get(row.message.sender_member_id) ?? null)
      : null;
  const senderName = isAi
    ? (senderMember?.name ?? row.message.sender_member_id?.slice(0, 8) ?? "AI メンバー")
    : "清志";
  const isPartialCancelled = row.display_category === "partial_cancelled";
  const proposal = isPartialCancelled ? null : proposalFromResponse(row.message);
  const branchable = !isThread && isMessageBranchable(row);
  const hasExistingThread = threadInfo !== null;

  return (
    <article
      {...proof}
      data-board-kind={isAi ? "result" : "message"}
      onFocus={
        proposal
          ? (e) => {
              if (e.target !== e.currentTarget || focusStatusBar) return;
              const own = e.currentTarget.querySelector<HTMLElement>("[data-proposal-heading]");
              if (own?.dataset.proposalHeading === row.message_id)
                own.focus({ preventScroll: true });
            }
          : undefined
      }
      data-conversation={row.message.conversation_id}
      data-row-kind={row.kind}
      data-turn={row.message.turn_seq}
      data-message-id={row.message_id}
      data-testid={`message-row-${row.message_id}`}
      tabIndex={highlighted && !focusStatusBar ? -1 : undefined}
      className={cn(
        "border-b border-border pt-[var(--conversation-message-row-start)] pb-[var(--conversation-message-row-end)]",
        highlighted && "ring-2 ring-accent",
      )}
    >
      <div data-scroll-content="">
        {/* 行ヘッダ：AI は 24px アイコン＋8px 間隔＋現在名、本人はアイコンなし */}
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-[var(--member-icon-gap)]">
            {isAi ? (
              <MemberIcon
                iconPresetId={senderMember?.icon_preset_id ?? null}
                name={senderName}
                size="sm"
              />
            ) : null}
            <span className="min-w-0 text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
              {senderName}
            </span>
            {isPartialCancelled ? <StateBadge state="idle" label="中断済み（途中まで）" /> : null}
          </div>
          <MessageTimestamp value={row.message.created_at} />
        </header>

        {/* 本文（content_md のみサニタイズ済み Markdown で描画） */}
        <div
          data-conversation-message-body=""
          className="mt-2 w-full min-w-0 [overflow-wrap:anywhere]"
        >
          <Markdown content={row.message.content_md} />
        </div>

        {proposal ? (
          <ProposalCard
            key={row.message_id}
            id={row.message_id}
            proposal={proposal}
            conversation={row.message.conversation_id}
            project={row.message.project_id}
            projects={projects}
            members={membersById}
            blocked={isArchived || !hasCaughtUpToBoundary || hasSyncError}
            sync={onSyncNow}
            openJob={(id, trigger) => openJob(id, "", trigger)}
          />
        ) : null}

        {/* 起点投稿直下のジョブ現状態欄 */}
        {jobsForOrigin.length > 0 ? (
          <JobStatusBar
            originMessage={row.message}
            jobs={jobsForOrigin}
            confirmedRows={allRows}
            membersById={membersById}
            projects={projects}
            isMainConversation={isMainConversation}
            isArchived={isArchived}
            hasZeroEnabledProviders={hasZeroEnabledProviders}
            hasCaughtUpToBoundary={hasCaughtUpToBoundary}
            hasSyncError={hasSyncError}
            frozenNowMs={frozenNowMs}
            focused={highlighted && focusStatusBar}
            onSyncNow={onSyncNow}
            onRerunWithProject={onRerunWithProject}
            onOpenThreadForOrigin={onOpenThreadForOrigin}
          />
        ) : null}

        {/* 分岐フッタ（親会話の分岐可能な確定発言のみ） */}
        {branchable && (hasExistingThread || !isArchived) && onToggleThread ? (
          <footer className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              data-testid={`thread-toggle-${row.message_id}`}
              aria-expanded={hasExistingThread ? isThreadExpanded : undefined}
              onClick={() => onToggleThread(row.message_id)}
            >
              {hasExistingThread
                ? `返信 ${threadInfo.reply_count}件${isThreadExpanded ? "（閉じる）" : ""}`
                : "スレッドを作成"}
            </Button>
          </footer>
        ) : null}
      </div>

      {/* インライン展開スレッド */}
      {threadSlot}
    </article>
  );
}
