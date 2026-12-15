import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { Markdown } from "../components/markdown";
import { MemberIcon } from "../components/member/member-icon";
import { ContextualDateTime, FullDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import type { ProjectSummary } from "../frame";
import type { ConversationDisplayRow } from "../lib/outbox";
import { cn } from "../lib/utils";
import { DemoJobContent, useWindows } from "../windows";
import { JobStatusBar } from "./job-status-bar";
import {
  getJobStatusPresentation,
  getLocalOutboxRowLabel,
  isMessageBranchable,
  parseSystemStatusNotice,
} from "./labels";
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
  const { open: openWindow } = useWindows();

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
          "rounded-[var(--radius-md)] border border-dashed border-border-strong bg-background px-4 py-3",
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

        <div className="mt-2">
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
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-border bg-surface px-3 py-2 text-xs">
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

  // 確定行：到達通知行（sender_type === "system"）
  if (row.display_category === "system_status_notice") {
    const payload = parseSystemStatusNotice(row.message.structured_actions_json);
    const pres = payload ? getJobStatusPresentation(payload.status) : null;
    const reason = payload?.error_message?.trim()
      ? payload.error_message
      : payload?.error_code
        ? `エラーコード：${payload.error_code}`
        : null;

    return (
      <div
        data-conversation={row.message.conversation_id}
        data-row-kind={row.kind}
        data-turn={row.message.turn_seq}
        data-message-id={row.message_id}
        data-testid={`message-row-system-${row.message_id}`}
        tabIndex={highlighted ? -1 : undefined}
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border bg-background px-3 py-2 text-xs text-muted-foreground",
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
        {payload ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={(event) =>
              openWindow({
                target: { kind: "job", id: payload.job_id },
                title: `ジョブ詳細（${pres?.label ?? payload.status}）`,
                triggerElement: event.currentTarget,
                renderContent: (props) => (
                  <DemoJobContent
                    contentProps={props}
                    jobLabel={`ジョブ ${payload.job_id.slice(0, 8)}（${pres?.label ?? payload.status}）`}
                  />
                ),
              })
            }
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
  const branchable = !isThread && isMessageBranchable(row);
  const hasExistingThread = threadInfo !== null;

  return (
    <article
      data-conversation={row.message.conversation_id}
      data-row-kind={row.kind}
      data-turn={row.message.turn_seq}
      data-message-id={row.message_id}
      data-testid={`message-row-${row.message_id}`}
      tabIndex={highlighted && !focusStatusBar ? -1 : undefined}
      className={cn(
        "rounded-[var(--radius-md)] border border-border bg-surface px-4 py-3",
        highlighted && "ring-2 ring-accent",
      )}
    >
      <div data-scroll-content="">
        {/* 行ヘッダ：AI は 24px アイコン＋8px 間隔＋現在名、本人はアイコンなし */}
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-[var(--member-icon-gap)]">
            {isAi ? (
              <MemberIcon
                iconPresetId={senderMember?.icon_preset_id ?? null}
                name={senderName}
                size="sm"
              />
            ) : null}
            <span className="text-sm font-semibold text-foreground">{senderName}</span>
            {isPartialCancelled ? <StateBadge state="idle" label="中断済み（途中まで）" /> : null}
          </div>
          <MessageTimestamp value={row.message.created_at} />
        </header>

        {/* 本文（content_md のみサニタイズ済み Markdown で描画） */}
        <div className="mt-2">
          <Markdown content={row.message.content_md} />
        </div>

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
          <footer className="mt-2 flex flex-wrap items-center gap-2 border-t border-border pt-2">
            <Button
              variant="ghost"
              size="sm"
              data-testid={`thread-toggle-${row.message_id}`}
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
