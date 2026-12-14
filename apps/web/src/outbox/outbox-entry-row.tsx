import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { FullDateTime, OngoingElapsed, TimeWithSeconds } from "../components/time";
import { Button } from "../components/ui/button";
import type { CancelResult, OutboxEntry, OutboxReplaceInput, ReplaceResult } from "../lib/outbox";
import { cn } from "../lib/utils";
import type { OutboxMemberSummary } from "./api";
import {
  type EntryStateTone,
  getEntryStatusDisplay,
  isUntriedQueued,
  type OutboxGlobalPauseState,
  type ResolvedConversationInfo,
  type ResolvedMemberInfo,
} from "./model";
import { OutboxConfirmDialog } from "./outbox-confirm-dialog";

export type ConflictCheckState = "idle" | "checking" | "found" | "not_found";

const ACCEPTANCE_UNKNOWN_NOTICE = "過去の試行がすでにサーバーで受付済みである可能性があります";

const CANCEL_UNTIED_MESSAGE = "この未送信メッセージを取り消しますか？";
const CANCEL_FAILED_MESSAGE = "この送信失敗メッセージを取り消しますか？";
const CANCEL_ACCEPTANCE_UNKNOWN_EXTRA =
  "過去の試行がすでにサーバーで受付済みである可能性があります。取り消すのは端末の再送待ち行のみです。受付済みのジョブを止める場合は、会話または議場ボードから手動停止を行ってください";

const REPLACE_ACCEPTANCE_UNKNOWN_MESSAGE =
  "過去の試行がすでにサーバーで受付済みである可能性があります。修正して再送すると新しい送信操作として処理され、元の受付やジョブは取り消されません。続けますか？";

const TONE_TEXT_CLASSES: Readonly<Record<EntryStateTone, string>> = {
  default: "text-foreground",
  working: "text-state-working-foreground",
  awaiting: "text-state-awaiting-foreground",
  failed: "text-state-failed-foreground",
};

function isLongBody(content: string): boolean {
  if (content.length > 140) return true;
  let newlines = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === "\n") {
      newlines += 1;
      if (newlines >= 3) return true;
    }
  }
  return false;
}

export interface OutboxEntryRowProps {
  readonly entry: OutboxEntry;
  readonly conversationInfo: ResolvedConversationInfo;
  readonly memberInfo: ResolvedMemberInfo;
  readonly activeMembers: readonly OutboxMemberSummary[];
  readonly membersLoaded: boolean;
  readonly globalPause: OutboxGlobalPauseState;
  readonly precedingHint: string | null;
  readonly canMutate: boolean;
  readonly nowMs: number;
  readonly isResumingProlonged: boolean;
  readonly conflictCheckState: ConflictCheckState;
  readonly onCancelEntry: (messageId: string) => Promise<CancelResult>;
  readonly onReplaceEntry: (messageId: string, input: OutboxReplaceInput) => Promise<ReplaceResult>;
  readonly onCheckConflict: (entry: OutboxEntry) => Promise<void>;
  readonly onRelogin: () => void;
  readonly onResumeProlongedFailure: () => void;
}

function ConversationLink({
  info,
  label,
  className,
}: {
  readonly info: ResolvedConversationInfo;
  readonly label?: string;
  readonly className?: string;
}) {
  const text = label ?? info.label;
  if (!info.target) {
    return <span className={className}>{text}</span>;
  }
  if (info.target.to === "/") {
    return (
      <Link to="/" className={cn("underline underline-offset-2 hover:text-accent", className)}>
        {text}
      </Link>
    );
  }
  return (
    <Link
      to="/projects/$projectId"
      params={info.target.params}
      className={cn("underline underline-offset-2 hover:text-accent", className)}
    >
      {text}
    </Link>
  );
}

/**
 * S21 未達メッセージ行（仕上げ §1「行の表示項目」「状態別の表示と操作」）。
 */
export function OutboxEntryRow({
  entry,
  conversationInfo,
  memberInfo,
  activeMembers,
  membersLoaded,
  globalPause,
  precedingHint,
  canMutate,
  nowMs,
  isResumingProlonged,
  conflictCheckState,
  onCancelEntry,
  onReplaceEntry,
  onCheckConflict,
  onRelogin,
  onResumeProlongedFailure,
}: OutboxEntryRowProps) {
  const statusDisplay = getEntryStatusDisplay(entry, globalPause);
  const originalMemberId = entry.request.recipients[0]?.member_id ?? "";
  const isConflict409 = entry.state === "failed_permanent" && entry.last_error_class === "http_409";
  const isForbidden403 =
    entry.state === "failed_permanent" && entry.last_error_class === "http_403";
  const isEditableFailed = entry.state === "failed_permanent" && !isForbidden403 && !isConflict409;
  const untriedQueued = isUntriedQueued(entry);
  const isProlongedQueuedRow =
    entry.state === "queued" && !untriedQueued && globalPause.isProlongedPaused;

  const [bodyExpanded, setBodyExpanded] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);

  // 修正して再送（または 409 別送信）の行内フォーム状態
  const [editOpen, setEditOpen] = useState(false);
  const [draftContent, setDraftContent] = useState(entry.request.content_md);
  const [draftRecipientId, setDraftRecipientId] = useState(() =>
    memberInfo.isArchived ? "" : originalMemberId,
  );
  const [replaceConfirmOpen, setReplaceConfirmOpen] = useState(false);
  const [isReplacing, setIsReplacing] = useState(false);

  const longBody = isLongBody(entry.request.content_md);

  const openEditForm = () => {
    setActionFeedback(null);
    setDraftContent(entry.request.content_md);
    setDraftRecipientId(memberInfo.isArchived ? "" : originalMemberId);
    setEditOpen(true);
  };

  const handleConfirmCancel = async () => {
    setIsCancelling(true);
    setActionFeedback(null);
    try {
      const result = await onCancelEntry(entry.message_id);
      setCancelDialogOpen(false);
      if (!result.ok) {
        if (result.error === "already_started") {
          setActionFeedback("送信が開始されたため取り消せませんでした");
        } else {
          setActionFeedback("変更は反映されていません");
        }
      }
    } finally {
      setIsCancelling(false);
    }
  };

  const executeReplace = async () => {
    const trimmedContent = draftContent.trim();
    if (!trimmedContent || !draftRecipientId) {
      setActionFeedback("本文と指名先メンバーを入力してください");
      return;
    }
    setIsReplacing(true);
    setActionFeedback(null);
    try {
      const result = await onReplaceEntry(entry.message_id, {
        content_md: draftContent,
        recipients: [{ member_id: draftRecipientId }],
        ...(entry.request.job_type !== undefined ? { job_type: entry.request.job_type } : {}),
        ...(entry.request.target_date !== undefined
          ? { target_date: entry.request.target_date }
          : {}),
        ...(entry.request.cross_reference_project_id !== undefined
          ? { cross_reference_project_id: entry.request.cross_reference_project_id }
          : {}),
      });
      setReplaceConfirmOpen(false);
      if (result.ok) {
        setEditOpen(false);
      } else {
        setActionFeedback("変更は反映されていません");
      }
    } finally {
      setIsReplacing(false);
    }
  };

  const handleSubmitEditForm = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canMutate || isReplacing) return;
    if (!draftContent.trim() || !draftRecipientId) {
      setActionFeedback("本文と指名先メンバーを入力してください");
      return;
    }
    if (entry.acceptance_unknown) {
      setReplaceConfirmOpen(true);
      return;
    }
    void executeReplace();
  };

  // 指名先セレクトの選択肢を構築（判断4）
  const recipientOptions: readonly { readonly id: string; readonly label: string }[] = (() => {
    if (activeMembers.length > 0) {
      return activeMembers.map((m) => ({ id: m.id, label: m.name }));
    }
    if (!membersLoaded && originalMemberId) {
      return [{ id: originalMemberId, label: `${memberInfo.label}（現在の宛先）` }];
    }
    return [];
  })();

  const isSelectedRecipientValid =
    draftRecipientId.length > 0 && recipientOptions.some((opt) => opt.id === draftRecipientId);

  return (
    <li
      data-testid={`outbox-row-${entry.message_id}`}
      className="flex flex-col gap-[var(--outbox-row-gap)] px-[var(--outbox-row-padding-inline)] py-[var(--outbox-row-padding-block)]"
    >
      {/* 上段：状態文言 + 会話名・宛先 */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <span
            data-testid={`outbox-row-state-${entry.message_id}`}
            className={cn(
              "inline-flex items-center gap-1.5 font-semibold",
              TONE_TEXT_CLASSES[statusDisplay.tone],
            )}
          >
            {entry.state === "sending" ? (
              <span
                aria-hidden="true"
                className="inline-block size-2 animate-pulse rounded-full bg-state-working-foreground"
              />
            ) : null}
            {statusDisplay.label}
          </span>
          {entry.replaces_message_id ? (
            <span className="text-xs text-muted-foreground">
              修正後の再送（元の順序を引き継ぎ）
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span>
            会話：
            <ConversationLink info={conversationInfo} className="text-foreground" />
          </span>
          <span>
            宛先：
            <span className="text-foreground">
              {memberInfo.label}
              {memberInfo.isArchived ? "（アーカイブ済み）" : ""}
            </span>
          </span>
        </div>
      </div>

      {/* 先行待ちの補足 */}
      {precedingHint ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid={`outbox-row-preceding-${entry.message_id}`}
        >
          {precedingHint}
        </p>
      ) : null}

      {/* 本文抜粋（プレーンテキストのみ・Markdown 描画なし） */}
      <div className="text-sm text-foreground">
        <p
          data-testid={`outbox-row-body-${entry.message_id}`}
          className={cn(
            "whitespace-pre-wrap break-words leading-[var(--density-message-leading)]",
            longBody && !bodyExpanded && "line-clamp-3",
          )}
        >
          {entry.request.content_md}
        </p>
        {longBody ? (
          <button
            type="button"
            onClick={() => setBodyExpanded((prev) => !prev)}
            className="mt-1 inline-flex min-h-[var(--size-touch-target-min)] items-center text-xs font-medium text-accent underline underline-offset-2 hover:text-accent-hover"
          >
            {bodyExpanded ? "本文を折りたたむ" : "本文をすべて表示"}
          </button>
        ) : null}
      </div>

      {/* 滞留時間・試行回数・投入時刻・最終試行時刻 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>
          滞留 <OngoingElapsed startedAt={entry.enqueued_at} now={nowMs} />
        </span>
        <span>{entry.attempt_count === 0 ? "未試行" : `試行 ${entry.attempt_count}回`}</span>
        <span>
          投入 <FullDateTime value={entry.enqueued_at} />
        </span>
        {entry.last_attempt_at !== null ? (
          <span>
            最終試行 <FullDateTime value={entry.last_attempt_at} />
          </span>
        ) : null}
      </div>

      {/* 理由・次回試行時刻 */}
      {statusDisplay.reason || statusDisplay.nextAttemptAt !== null ? (
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-foreground">
          {statusDisplay.reason ? (
            <p data-testid={`outbox-row-reason-${entry.message_id}`}>
              理由：{statusDisplay.reason}
            </p>
          ) : null}
          {statusDisplay.nextAttemptAt !== null ? (
            <p
              data-testid={`outbox-row-next-attempt-${entry.message_id}`}
              className="text-xs text-muted-foreground"
            >
              次回試行可能 <TimeWithSeconds value={statusDisplay.nextAttemptAt} now={nowMs} />
            </p>
          ) : null}
        </div>
      ) : null}

      {/* acceptance_unknown 注意欄（常時併記・400/422・403・409 でも消さない） */}
      {entry.acceptance_unknown ? (
        <p
          role="note"
          data-testid={`outbox-row-acceptance-unknown-${entry.message_id}`}
          className="rounded-[var(--radius-sm)] border border-border-strong bg-background px-3 py-2 text-xs text-foreground"
        >
          {ACCEPTANCE_UNKNOWN_NOTICE}
        </p>
      ) : null}

      {/* 409 既存受付確認の結果表示（判断5） */}
      {isConflict409 && conflictCheckState !== "idle" ? (
        <div
          role="status"
          data-testid={`outbox-row-conflict-check-${entry.message_id}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-border-strong bg-background px-3 py-2 text-xs text-foreground"
        >
          {conflictCheckState === "checking" ? (
            <span>確認中</span>
          ) : conflictCheckState === "found" ? (
            <>
              <span>サーバーで受付済みのメッセージがあります</span>
              {conversationInfo.target ? (
                <ConversationLink
                  info={conversationInfo}
                  label="対象会話を開く"
                  className="inline-flex min-h-[var(--size-touch-target-min)] items-center font-medium text-accent"
                />
              ) : null}
            </>
          ) : (
            <>
              <span>既存の受付を確認できませんでした</span>
              <Button
                variant="outline"
                size="sm"
                className="min-h-[var(--size-touch-target-min)]"
                onClick={() => void onCheckConflict(entry)}
              >
                再取得
              </Button>
            </>
          )}
        </div>
      ) : null}

      {/* 409 後続停止の補足（仕上げ §1） */}
      {isConflict409 ? (
        <p className="text-xs text-muted-foreground">
          このローカル行の取り消しまたは別送信を選ばない場合、ローカル行は残り同一会話の後続メッセージは停止したままになります。
        </p>
      ) : null}

      {/* 操作結果のエラー通知 */}
      {actionFeedback ? (
        <p
          role="alert"
          data-testid={`outbox-row-feedback-${entry.message_id}`}
          className="text-xs font-medium text-state-failed-foreground"
        >
          {actionFeedback}
        </p>
      ) : null}

      {/* 操作ボタン群 */}
      <div className="flex flex-wrap items-center gap-2">
        {/* 未試行 queued：取り消し */}
        {untriedQueued ? (
          <Button
            variant="outline"
            size="sm"
            className="min-h-[var(--size-touch-target-min)]"
            disabled={!canMutate || isCancelling}
            onClick={() => {
              setActionFeedback(null);
              setCancelDialogOpen(true);
            }}
          >
            取り消し
          </Button>
        ) : null}

        {/* 長期障害一時停止中の queued 行：送信を再開する */}
        {isProlongedQueuedRow ? (
          <Button
            variant="default"
            size="sm"
            className="min-h-[var(--size-touch-target-min)]"
            disabled={!canMutate || isResumingProlonged}
            onClick={onResumeProlongedFailure}
          >
            送信を再開する
          </Button>
        ) : null}

        {/* paused_auth：再ログイン */}
        {entry.state === "paused_auth" ? (
          <Button
            variant="default"
            size="sm"
            className="min-h-[var(--size-touch-target-min)]"
            onClick={onRelogin}
          >
            再ログイン
          </Button>
        ) : null}

        {/* failed_permanent (400/422・未分類 4xx)：修正して再送・取り消し */}
        {isEditableFailed ? (
          <>
            <Button
              variant="default"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canMutate || isReplacing}
              onClick={openEditForm}
            >
              修正して再送
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canMutate || isCancelling}
              onClick={() => {
                setActionFeedback(null);
                setCancelDialogOpen(true);
              }}
            >
              取り消し
            </Button>
          </>
        ) : null}

        {/* failed_permanent (403)：原因を確認（対象会話へ）・取り消し（再ログインは案内しない） */}
        {isForbidden403 ? (
          <>
            {conversationInfo.target ? (
              <Button
                variant="outline"
                size="sm"
                className="min-h-[var(--size-touch-target-min)]"
                asChild
              >
                {conversationInfo.target.to === "/" ? (
                  <Link to="/">原因を確認（対象会話へ）</Link>
                ) : (
                  <Link to="/projects/$projectId" params={conversationInfo.target.params}>
                    原因を確認（対象会話へ）
                  </Link>
                )}
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                className="min-h-[var(--size-touch-target-min)]"
                disabled
              >
                原因を確認（対象会話へ）
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canMutate || isCancelling}
              onClick={() => {
                setActionFeedback(null);
                setCancelDialogOpen(true);
              }}
            >
              取り消し
            </Button>
          </>
        ) : null}

        {/* failed_permanent (409)：仕様順の 3 操作 */}
        {isConflict409 ? (
          <>
            <Button
              variant="default"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={conflictCheckState === "checking"}
              onClick={() => void onCheckConflict(entry)}
            >
              既存の受付メッセージを確認する
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canMutate || isCancelling}
              onClick={() => {
                setActionFeedback(null);
                setCancelDialogOpen(true);
              }}
            >
              このローカル行を取り消す
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canMutate || isReplacing}
              onClick={openEditForm}
            >
              新しいメッセージとして別に送信する
            </Button>
          </>
        ) : null}
      </div>

      {/* 修正して再送／409 別送信の行内展開フォーム */}
      {editOpen && (isEditableFailed || isConflict409) ? (
        <form
          onSubmit={handleSubmitEditForm}
          data-testid={`outbox-edit-form-${entry.message_id}`}
          className="mt-1 flex flex-col gap-3 rounded-[var(--radius-md)] border border-border-strong bg-background p-3"
        >
          <p className="text-xs font-medium text-foreground">
            {isConflict409
              ? "新しいメッセージとして別に送信する（元の送信順を引き継ぎます。サーバー側の既存受付には触れません）"
              : "修正して再送する（新しいメッセージ ID で元の送信順を引き継ぎます）"}
          </p>

          <div className="text-xs text-muted-foreground">
            投稿先の会話（固定）：<span className="text-foreground">{conversationInfo.label}</span>
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor={`outbox-recipient-${entry.message_id}`}
              className="text-xs font-medium text-foreground"
            >
              指名先メンバー
            </label>
            {memberInfo.isArchived ? (
              <p className="text-xs text-state-failed-foreground" role="alert">
                元の指名先「{memberInfo.label}
                」はアーカイブ済みのため選択できません。別のメンバーを選択してください。
              </p>
            ) : null}
            <select
              id={`outbox-recipient-${entry.message_id}`}
              value={draftRecipientId}
              onChange={(event) => setDraftRecipientId(event.target.value)}
              disabled={!canMutate || isReplacing || recipientOptions.length === 0}
              className="min-h-[var(--size-touch-target-min)] rounded-[var(--radius-md)] border border-input bg-surface px-3 py-2 text-sm text-foreground"
            >
              {memberInfo.isArchived || !isSelectedRecipientValid ? (
                <option value="">メンバーを選択してください</option>
              ) : null}
              {recipientOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
            {membersLoaded && activeMembers.length === 0 ? (
              <p className="text-xs text-state-failed-foreground">
                選択可能な有効メンバーがありません。
              </p>
            ) : null}
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor={`outbox-content-${entry.message_id}`}
              className="text-xs font-medium text-foreground"
            >
              本文
            </label>
            <textarea
              id={`outbox-content-${entry.message_id}`}
              rows={4}
              value={draftContent}
              onChange={(event) => setDraftContent(event.target.value)}
              disabled={!canMutate || isReplacing}
              className="w-full rounded-[var(--radius-md)] border border-input bg-surface px-3 py-2 text-sm text-foreground"
            />
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={isReplacing}
              onClick={() => setEditOpen(false)}
            >
              閉じる
            </Button>
            <Button
              type="submit"
              variant="default"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={
                !canMutate ||
                isReplacing ||
                draftContent.trim().length === 0 ||
                !isSelectedRecipientValid
              }
            >
              {isConflict409 ? "新しいメッセージとして送信" : "修正して再送を確定"}
            </Button>
          </div>
        </form>
      ) : null}

      {/* 取り消し確認ダイアログ */}
      <OutboxConfirmDialog
        open={cancelDialogOpen}
        title="メッセージの取り消し"
        message={untriedQueued ? CANCEL_UNTIED_MESSAGE : CANCEL_FAILED_MESSAGE}
        extraNotice={
          entry.state === "failed_permanent" && entry.acceptance_unknown
            ? CANCEL_ACCEPTANCE_UNKNOWN_EXTRA
            : null
        }
        confirmLabel="取り消す"
        busy={isCancelling}
        onConfirm={() => void handleConfirmCancel()}
        onCancel={() => setCancelDialogOpen(false)}
        testId={`outbox-cancel-dialog-${entry.message_id}`}
      />

      {/* acceptance_unknown 時の修正再送確認ダイアログ */}
      <OutboxConfirmDialog
        open={replaceConfirmOpen}
        title="修正して再送の確認"
        message={REPLACE_ACCEPTANCE_UNKNOWN_MESSAGE}
        confirmLabel="続ける"
        busy={isReplacing}
        onConfirm={() => void executeReplace()}
        onCancel={() => setReplaceConfirmOpen(false)}
        testId={`outbox-replace-confirm-dialog-${entry.message_id}`}
      />
    </li>
  );
}
