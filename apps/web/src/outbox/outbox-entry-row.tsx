import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { FullDateTime, OngoingElapsed, TimeWithSeconds } from "../components/time";
import { Button } from "../components/ui/button";
import type {
  CancelResult,
  OutboxEntry,
  OutboxReplaceInput,
  OutboxSnapshot,
  ReplaceResult,
} from "../lib/outbox";
import { isFingerprintConflict } from "../lib/outbox/fingerprint-conflict";
import { MAX_RECIPIENTS } from "../lib/outbox/recipients";
import { cn } from "../lib/utils";
import { APP_NAME } from "../settings/app-name";
import type { OutboxMemberSummary } from "./api";
import { localDiscardAction, outboxStateChip } from "./g8-presentation";
import {
  canCancelOutboxEntry,
  canMutateOutbox,
  canReplaceOutboxEntry,
  type EntryStateTone,
  entryRecipientIds,
  formatAttemptCountText,
  getEntryStatusDisplay,
  isEntryCancelable,
  isEntryReplaceable,
  isUntriedQueued,
  type OutboxEditDraft,
  type OutboxEntryOperation,
  type OutboxEntryOperationKind,
  type OutboxGlobalPauseState,
  type ResolvedConversationInfo,
  type ResolvedMemberInfo,
} from "./model";
import { OutboxConfirmDialog } from "./outbox-confirm-dialog";
import { outboxMessageLink } from "./outbox-message-link";
import type { OutboxLookupStatus } from "./use-outbox-lookups";

export type ConflictCheckState = "idle" | "checking" | "found" | "sync_failed" | "not_confirmed";

interface CancelDialogContext {
  readonly messageId: string;
  readonly openedAcceptanceUnknown: boolean;
  readonly openedUntriedQueued: boolean;
}

interface ReplaceConfirmContext {
  readonly messageId: string;
}

const ACCEPTANCE_UNKNOWN_NOTICE = "過去の試行がすでにサーバーで受付済みである可能性があります";

const CANCEL_UNTIED_MESSAGE = "この未送信メッセージを取り消しますか？";
const CANCEL_FAILED_MESSAGE = "この送信失敗の端末側メッセージを破棄しますか？";
const CANCEL_ACCEPTANCE_UNKNOWN_EXTRA = `過去の試行がすでにサーバーで受付済みである可能性があります。取り消す（破棄する）のは端末の再送待ち行のみです。受付済みのジョブを止める場合は、会話または${APP_NAME}のボードから手動停止を行ってください`;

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

function getCancelInvalidReason(
  ctx: CancelDialogContext,
  latestEntry: OutboxEntry | undefined,
  latestCanMutate: boolean,
  isReplacingNow: boolean,
): string | null {
  if (!latestEntry || latestEntry.message_id !== ctx.messageId) {
    return "対象メッセージが見つからないため、取り消し確認を終了しました";
  }
  if (!latestCanMutate) {
    return "現在の状態では書き込みできないため、取り消しを実行できません";
  }
  if (!isEntryCancelable(latestEntry)) {
    return "メッセージの状態が変わったため、取り消しできなくなりました";
  }
  if (latestEntry.acceptance_unknown !== ctx.openedAcceptanceUnknown) {
    return "メッセージの確認前提が変わったため、取り消し確認をやり直してください";
  }
  if (isUntriedQueued(latestEntry) !== ctx.openedUntriedQueued) {
    return "メッセージの状態が変わったため、取り消し確認をやり直してください";
  }
  if (isReplacingNow) {
    return "修正して再送の処理中のため、取り消しを実行できません";
  }
  return null;
}

function getReplaceInvalidReason(params: {
  readonly targetMessageId: string;
  readonly latestEntry: OutboxEntry | undefined;
  readonly latestCanMutate: boolean;
  readonly isCancellingNow: boolean;
  readonly membersStatus: OutboxLookupStatus;
  readonly activeMembers: readonly OutboxMemberSummary[];
  readonly draftRecipientIds: readonly string[];
  readonly draftContent: string;
  readonly requireAcceptanceUnknown: boolean;
}): string | null {
  const {
    targetMessageId,
    latestEntry,
    latestCanMutate,
    isCancellingNow,
    membersStatus,
    activeMembers,
    draftRecipientIds,
    draftContent,
    requireAcceptanceUnknown,
  } = params;

  if (!latestEntry || latestEntry.message_id !== targetMessageId) {
    return "対象メッセージが見つからないため、修正して再送を実行できません";
  }
  if (!latestCanMutate) {
    return "現在の状態では書き込みできないため、修正して再送を実行できません";
  }
  if (!isEntryReplaceable(latestEntry)) {
    return "メッセージの状態が変わったため、修正して再送できなくなりました";
  }
  if (isCancellingNow) {
    return "取り消し処理中のため、修正して再送を実行できません";
  }
  if (requireAcceptanceUnknown && !latestEntry.acceptance_unknown) {
    return "メッセージの確認前提が変わったため、修正して再送の確認をやり直してください";
  }
  if (membersStatus === "loading") {
    return "メンバー一覧の取得完了まで送信先を確定できません";
  }
  if (membersStatus === "error") {
    return "メンバー一覧を取得できないため、送信先を確認できません";
  }
  if (draftRecipientIds.length === 0 || draftRecipientIds.length > MAX_RECIPIENTS) {
    return "宛先は1人以上32人以下で選択してください";
  }
  const recipientsValid = draftRecipientIds.every((id) =>
    activeMembers.some((member) => member.id === id && !member.is_archived),
  );
  if (!recipientsValid) {
    return "選択中の指名先メンバーは現在選択できません。有効なメンバーを選択してください";
  }
  if (!draftContent.trim()) {
    return "本文と指名先メンバーを入力してください";
  }
  return null;
}

export interface OutboxEntryRowProps {
  readonly entry: OutboxEntry;
  readonly conversationInfo: ResolvedConversationInfo;
  readonly memberInfos: readonly ResolvedMemberInfo[];
  readonly activeMembers: readonly OutboxMemberSummary[];
  readonly membersStatus: OutboxLookupStatus;
  /**
   * U-23 R5 必須19: membersStatus が表す取得の実体。所属未確認 (unknown) の
   * 会話では membersStatus は会話一覧の取得状態を映すため、再取得操作も
   * 会話一覧に向けなければならない。それ以外はメンバー名鑑／配属が実体。
   * 未指定時は従来どおり "members" として扱う。
   */
  readonly recipientLookupSource?: "conversations" | "members";
  readonly conversationsStatus: OutboxLookupStatus;
  readonly globalPause: OutboxGlobalPauseState;
  readonly precedingHint: string | null;
  readonly canMutate: boolean;
  readonly nowMs: number;
  readonly isResumingProlonged: boolean;
  readonly conflictCheckState: ConflictCheckState;
  readonly editDraft: OutboxEditDraft | null;
  readonly operation: OutboxEntryOperation | null;
  readonly getLatestSnapshot: () => OutboxSnapshot;
  readonly getEntryOperation: (messageId: string) => OutboxEntryOperation | null;
  readonly onBeginEntryOperation: (
    messageId: string,
    kind: OutboxEntryOperationKind,
    draftGeneration: number | null,
  ) => number | null;
  readonly onEndEntryOperation: (messageId: string, token: number) => void;
  readonly onOpenEditDraft: (entry: OutboxEntry, initialRecipientIds: readonly string[]) => void;
  readonly onUpdateEditDraft: (
    messageId: string,
    patch: {
      readonly draftContent?: string;
      readonly draftRecipientIds?: readonly string[];
      readonly feedback?: string | null;
    },
    expectedGeneration?: number,
  ) => void;
  readonly onCloseEditDraft: (messageId: string, expectedGeneration?: number) => void;
  readonly onCancelEntry: (messageId: string) => Promise<CancelResult>;
  readonly onReplaceEntry: (messageId: string, input: OutboxReplaceInput) => Promise<ReplaceResult>;
  readonly onCheckConflict: (entry: OutboxEntry) => Promise<void>;
  readonly onRefetchConversations: () => Promise<unknown>;
  readonly onRefetchMembers: () => Promise<unknown>;
  readonly onRelogin: () => void;
  readonly onResumeProlongedFailure: () => void;
}

function ConversationLink({
  info,
  className,
}: {
  readonly info: ResolvedConversationInfo;
  readonly className?: string;
}) {
  if (!info.target) return <span className={className}>{info.label}</span>;
  const style = cn("underline underline-offset-2 hover:text-accent", className);
  return info.target.to === "/" ? (
    <Link to="/" className={style}>
      {info.label}
    </Link>
  ) : (
    <Link to="/projects/$projectId" params={info.target.params} className={style}>
      {info.label}
    </Link>
  );
}

/**
 * S21 未達メッセージ行（仕上げ §1「行の表示項目」「状態別の表示と操作」）。
 */
export function OutboxEntryRow({
  entry,
  conversationInfo,
  memberInfos,
  activeMembers,
  membersStatus,
  recipientLookupSource = "members",
  conversationsStatus,
  globalPause,
  precedingHint,
  canMutate,
  nowMs,
  isResumingProlonged,
  conflictCheckState,
  editDraft,
  operation,
  getLatestSnapshot,
  getEntryOperation,
  onBeginEntryOperation,
  onEndEntryOperation,
  onOpenEditDraft,
  onUpdateEditDraft,
  onCloseEditDraft,
  onCancelEntry,
  onReplaceEntry,
  onCheckConflict,
  onRefetchConversations,
  onRefetchMembers,
  onRelogin,
  onResumeProlongedFailure,
}: OutboxEntryRowProps) {
  const statusDisplay = getEntryStatusDisplay(entry, globalPause);
  const originalRecipientIds = entryRecipientIds(entry);
  const isConflict409 = isFingerprintConflict(entry);
  const isForbidden403 =
    entry.state === "failed_permanent" && entry.last_error_class === "http_403";
  const isEditableFailed = entry.state === "failed_permanent" && !isForbidden403 && !isConflict409;
  const untriedQueued = isUntriedQueued(entry);
  const isProlongedQueuedRow =
    entry.state === "queued" && !untriedQueued && globalPause.isProlongedPaused;

  const canCancel = canCancelOutboxEntry(entry, canMutate);
  const canReplace = canReplaceOutboxEntry(entry, canMutate);

  const [bodyExpanded, setBodyExpanded] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [cancelDialog, setCancelDialog] = useState<CancelDialogContext | null>(null);
  const [replaceConfirm, setReplaceConfirm] = useState<ReplaceConfirmContext | null>(null);

  const isCancelling = operation?.kind === "cancel";
  const isReplacing = operation?.kind === "replace";

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // 最新 lookup / draft を非同期・同期直前チェックで参照するための ref
  const latestLookupRef = useRef({ membersStatus, activeMembers, editDraft });
  latestLookupRef.current = { membersStatus, activeMembers, editDraft };

  const editOpen = editDraft !== null && (isEditableFailed || isConflict409);
  const draftContent = editDraft?.draftContent ?? entry.request.content_md;
  const draftRecipientIds = editDraft?.draftRecipientIds ?? [];

  // 宛先の選択肢はメンバー取得成功時の非アーカイブメンバーのみ（判断変更1・I-2）
  const areSelectedRecipientsValid =
    membersStatus === "success" &&
    draftRecipientIds.length > 0 &&
    draftRecipientIds.length <= MAX_RECIPIENTS &&
    draftRecipientIds.every((id) =>
      activeMembers.some((member) => member.id === id && !member.is_archived),
    );

  const archivedOriginal = memberInfos.find((info) => info.isArchived);
  const notFoundOriginal = memberInfos.find((info) => !info.found);

  const cancelInvalidReason = cancelDialog
    ? getCancelInvalidReason(cancelDialog, entry, canMutate, isReplacing)
    : null;

  const replaceConfirmInvalidReason = replaceConfirm
    ? getReplaceInvalidReason({
        targetMessageId: replaceConfirm.messageId,
        latestEntry: entry,
        latestCanMutate: canMutate,
        isCancellingNow: isCancelling,
        membersStatus,
        activeMembers,
        draftRecipientIds,
        draftContent,
        requireAcceptanceUnknown: true,
      })
    : null;

  // 表示中の確認ダイアログの前提が崩れたら即座に失効させる（I-1・I-2）
  useEffect(() => {
    if (cancelDialog && !isCancelling && cancelInvalidReason !== null) {
      setCancelDialog(null);
      setActionFeedback(cancelInvalidReason);
    }
  }, [cancelDialog, isCancelling, cancelInvalidReason]);

  useEffect(() => {
    if (replaceConfirm && !isReplacing && replaceConfirmInvalidReason !== null) {
      setReplaceConfirm(null);
      setActionFeedback(replaceConfirmInvalidReason);
      if (editDraft) {
        onUpdateEditDraft(
          entry.message_id,
          { feedback: replaceConfirmInvalidReason },
          editDraft.generation,
        );
      }
    }
  }, [
    replaceConfirm,
    isReplacing,
    replaceConfirmInvalidReason,
    editDraft,
    entry.message_id,
    onUpdateEditDraft,
  ]);

  const longBody = isLongBody(entry.request.content_md);

  const readLatestEntryAndMutate = (): {
    readonly latestEntry: OutboxEntry | undefined;
    readonly latestCanMutate: boolean;
  } => {
    const latestSnapshot = getLatestSnapshot();
    const latestEntry = latestSnapshot.entries.find((item) => item.message_id === entry.message_id);
    const latestCanMutate = canMutateOutbox(latestSnapshot);
    return { latestEntry, latestCanMutate };
  };

  const openCancelDialog = () => {
    if (!canCancel || isCancelling || isReplacing || getEntryOperation(entry.message_id) !== null) {
      return;
    }
    setActionFeedback(null);
    setCancelDialog({
      messageId: entry.message_id,
      openedAcceptanceUnknown: entry.acceptance_unknown,
      openedUntriedQueued: untriedQueued,
    });
  };

  const openEditForm = () => {
    if (
      !canReplace ||
      isReplacing ||
      isCancelling ||
      getEntryOperation(entry.message_id) !== null
    ) {
      return;
    }
    if (editOpen) {
      // 編集中に再押下しても下書きを初期化せず、フォームへフォーカスを移す（I-7）
      textareaRef.current?.focus();
      return;
    }
    setActionFeedback(null);
    // U-23 R2: 元の宛先配列をそのまま初期値にする。無効になった宛先も落とさず、
    // 本人が明示的に外す（無効宛先の解除用チェックボックス）まで確定を止める。
    onOpenEditDraft(entry, originalRecipientIds);
  };

  const handleConfirmCancel = async () => {
    if (!cancelDialog) {
      return;
    }
    const activeOperation = getEntryOperation(cancelDialog.messageId);
    if (activeOperation !== null) {
      return;
    }
    const { latestEntry, latestCanMutate } = readLatestEntryAndMutate();
    const invalidReason = getCancelInvalidReason(cancelDialog, latestEntry, latestCanMutate, false);
    if (invalidReason !== null) {
      setCancelDialog(null);
      setActionFeedback(invalidReason);
      return;
    }

    const opToken = onBeginEntryOperation(cancelDialog.messageId, "cancel", null);
    if (opToken === null) {
      return;
    }
    setActionFeedback(null);
    try {
      const result = await onCancelEntry(cancelDialog.messageId);
      setCancelDialog(null);
      if (!result.ok) {
        if (result.error === "already_started") {
          setActionFeedback("送信が開始されたため取り消せませんでした");
        } else {
          setActionFeedback("変更は反映されていません");
        }
      }
    } finally {
      onEndEntryOperation(cancelDialog.messageId, opToken);
    }
  };

  const executeReplace = async (requireAcceptanceUnknown: boolean) => {
    if (getEntryOperation(entry.message_id) !== null) {
      return;
    }
    const { latestEntry, latestCanMutate } = readLatestEntryAndMutate();
    const {
      membersStatus: latestMembersStatus,
      activeMembers: latestActiveMembers,
      editDraft: latestDraft,
    } = latestLookupRef.current;

    const currentContent = latestDraft?.draftContent ?? "";
    const currentRecipientIds = latestDraft?.draftRecipientIds ?? [];
    const capturedGeneration = latestDraft?.generation ?? null;

    const invalidReason = getReplaceInvalidReason({
      targetMessageId: entry.message_id,
      latestEntry,
      latestCanMutate,
      isCancellingNow: getEntryOperation(entry.message_id)?.kind === "cancel",
      membersStatus: latestMembersStatus,
      activeMembers: latestActiveMembers,
      draftRecipientIds: currentRecipientIds,
      draftContent: currentContent,
      requireAcceptanceUnknown,
    });
    if (invalidReason !== null) {
      setReplaceConfirm(null);
      setActionFeedback(invalidReason);
      if (capturedGeneration !== null) {
        onUpdateEditDraft(entry.message_id, { feedback: invalidReason }, capturedGeneration);
      }
      return;
    }

    if (!latestEntry) return;

    if (!requireAcceptanceUnknown && latestEntry.acceptance_unknown) {
      setReplaceConfirm({ messageId: latestEntry.message_id });
      return;
    }

    const opToken = onBeginEntryOperation(latestEntry.message_id, "replace", capturedGeneration);
    if (opToken === null) {
      return;
    }
    setActionFeedback(null);
    if (capturedGeneration !== null) {
      onUpdateEditDraft(latestEntry.message_id, { feedback: null }, capturedGeneration);
    }
    try {
      const result = await onReplaceEntry(latestEntry.message_id, {
        content_md: currentContent,
        // U-23: 順序付き宛先配列をそのまま置換要求へ渡す（先頭1人へ切り捨てない）
        recipients: currentRecipientIds.map((id) => ({ member_id: id })),
        ...(latestEntry.request.job_type !== undefined
          ? { job_type: latestEntry.request.job_type }
          : {}),
        ...(latestEntry.request.target_date !== undefined
          ? { target_date: latestEntry.request.target_date }
          : {}),
        ...(latestEntry.request.cross_reference_project_id !== undefined
          ? { cross_reference_project_id: latestEntry.request.cross_reference_project_id }
          : {}),
      });
      setReplaceConfirm(null);
      if (result.ok) {
        if (capturedGeneration !== null) {
          onCloseEditDraft(latestEntry.message_id, capturedGeneration);
        }
      } else {
        const msg = "変更は反映されていません";
        if (
          capturedGeneration === null ||
          latestLookupRef.current.editDraft?.generation === capturedGeneration
        ) {
          setActionFeedback(msg);
        }
        if (capturedGeneration !== null) {
          onUpdateEditDraft(latestEntry.message_id, { feedback: msg }, capturedGeneration);
        }
      }
    } finally {
      onEndEntryOperation(latestEntry.message_id, opToken);
    }
  };

  const handleSubmitEditForm = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isReplacing || isCancelling || getEntryOperation(entry.message_id) !== null) return;

    const { latestEntry, latestCanMutate } = readLatestEntryAndMutate();
    const invalidReason = getReplaceInvalidReason({
      targetMessageId: entry.message_id,
      latestEntry,
      latestCanMutate,
      isCancellingNow: getEntryOperation(entry.message_id)?.kind === "cancel",
      membersStatus,
      activeMembers,
      draftRecipientIds,
      draftContent,
      requireAcceptanceUnknown: false,
    });
    if (invalidReason !== null) {
      setActionFeedback(invalidReason);
      if (editDraft) {
        onUpdateEditDraft(entry.message_id, { feedback: invalidReason }, editDraft.generation);
      }
      return;
    }

    if (latestEntry?.acceptance_unknown) {
      setReplaceConfirm({ messageId: latestEntry.message_id });
      return;
    }
    void executeReplace(false);
  };

  const visibleFeedback = actionFeedback ?? editDraft?.feedback ?? null;

  return (
    <li
      data-testid={`outbox-row-${entry.message_id}`}
      className="flex flex-col gap-[var(--outbox-row-gap)] rounded-[12px] border border-border bg-surface px-[var(--outbox-row-padding-inline)] py-[var(--outbox-row-padding-block)]"
    >
      {/* 会話名はカード見出しとして優先。状態・理由は省略しない。 */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 text-sm font-semibold">
          <ConversationLink info={conversationInfo} className="text-foreground" />
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <span
            data-testid={`outbox-row-state-${entry.message_id}`}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-xs font-semibold",
              entry.state === "paused_auth"
                ? "bg-[var(--color-member-amber-soft)] text-foreground"
                : entry.state === "failed_permanent"
                  ? "bg-[var(--color-state-failed-background)]"
                  : "bg-background",
              entry.state !== "paused_auth" && TONE_TEXT_CLASSES[statusDisplay.tone],
            )}
          >
            {entry.state === "sending" ? (
              <span
                aria-hidden="true"
                className="inline-block size-2 animate-pulse rounded-full bg-state-working-foreground"
              />
            ) : null}
            {outboxStateChip(entry.state, statusDisplay.label)}
          </span>
          {(entry.state === "paused_auth" || entry.state === "failed_permanent") && (
            <span className="text-xs text-muted-foreground">{statusDisplay.label}</span>
          )}
          {entry.replaces_message_id ? (
            <span className="text-xs text-muted-foreground">
              修正後の再送（元の順序を引き継ぎ）
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span>
            宛先：
            <span className="text-foreground">
              {memberInfos
                .map((info) => `${info.label}${info.isArchived ? "（アーカイブ済み）" : ""}`)
                .join("、")}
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
        <span data-testid={`outbox-row-attempt-count-${entry.message_id}`}>
          {formatAttemptCountText(entry)}
        </span>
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

      {/* 指紋競合の既存受付確認の結果表示（判断5・判断変更2・I-3） */}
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
              <span>
                サーバーで受付済みのメッセージがあります
                {!conversationInfo.target
                  ? "（対象会話を解決できないためリンクを表示できません）"
                  : ""}
              </span>
              {conversationInfo.target ? (
                outboxMessageLink(
                  conversationInfo.target,
                  entry,
                  "409",
                  "inline-flex min-h-[var(--size-touch-target-min)] items-center font-medium text-accent underline underline-offset-2 hover:text-accent",
                )
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid={`outbox-row-conflict-refetch-conv-${entry.message_id}`}
                  className="min-h-[var(--size-touch-target-min)]"
                  disabled={conversationsStatus === "loading"}
                  onClick={() => void onRefetchConversations()}
                >
                  会話情報を再取得
                </Button>
              )}
            </>
          ) : conflictCheckState === "sync_failed" ? (
            <>
              <span>確定一覧の同期に失敗しました</span>
              <Button
                variant="outline"
                size="sm"
                className="min-h-[var(--size-touch-target-min)]"
                onClick={() => void onCheckConflict(entry)}
              >
                再取得
              </Button>
            </>
          ) : (
            <>
              <span>同じメッセージ ID の受付済み行は確認できませんでした</span>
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

      {/* 指紋競合の後続停止の補足（仕上げ §1） */}
      {isConflict409 ? (
        <p className="text-xs text-muted-foreground">
          このローカル行の取り消しまたは別送信を選ばない場合、ローカル行は残り同一会話の後続メッセージは停止したままになります。
        </p>
      ) : null}

      {/* 操作結果のエラー通知 */}
      {visibleFeedback ? (
        <p
          role="alert"
          data-testid={`outbox-row-feedback-${entry.message_id}`}
          className="text-xs font-medium text-state-failed-foreground"
        >
          {visibleFeedback}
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
            disabled={!canCancel || isCancelling || isReplacing}
            onClick={openCancelDialog}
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

        {/* paused_auth：再ログイン（認証停止の解除のみを行う旨を明記・I-6） */}
        {entry.state === "paused_auth" ? (
          <>
            <Button
              variant="default"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              onClick={onRelogin}
            >
              再ログイン
            </Button>
            <span className="text-xs text-muted-foreground">
              この操作で解除できるのは認証停止のみです。認証停止中の修正再送・取消はできません。
            </span>
          </>
        ) : null}

        {/* failed_permanent (403・指紋競合以外)：修正して再送・取り消し */}
        {isEditableFailed ? (
          <>
            <Button
              variant="default"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canReplace || isReplacing || isCancelling}
              onClick={openEditForm}
            >
              修正して再送
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canCancel || isCancelling || isReplacing}
              onClick={openCancelDialog}
            >
              破棄
            </Button>
          </>
        ) : null}

        {/* failed_permanent (403)：原因を確認（対象会話へ）・取り消し（再ログインは案内しない・I-3） */}
        {isForbidden403 ? (
          <>
            {conversationInfo.target ? (
              <Button
                variant="outline"
                size="sm"
                className="min-h-[var(--size-touch-target-min)]"
                asChild
              >
                {outboxMessageLink(conversationInfo.target, entry, "403")}
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid={`outbox-403-refetch-conv-${entry.message_id}`}
                  className="min-h-[var(--size-touch-target-min)]"
                  disabled={conversationsStatus === "loading"}
                  onClick={() => void onRefetchConversations()}
                >
                  会話情報を再取得
                </Button>
                <span className="text-xs text-muted-foreground">対象会話を解決できません</span>
              </>
            )}
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canCancel || isCancelling || isReplacing}
              onClick={openCancelDialog}
            >
              破棄
            </Button>
          </>
        ) : null}

        {/* failed_permanent (指紋競合)：仕様順の 3 操作 */}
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
              disabled={!canCancel || isCancelling || isReplacing}
              onClick={openCancelDialog}
            >
              このローカル行を破棄する
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canReplace || isReplacing || isCancelling}
              onClick={openEditForm}
            >
              新しいメッセージとして別に送信する
            </Button>
          </>
        ) : null}
      </div>

      {/* 修正して再送／409 別送信の行内展開フォーム */}
      {editOpen ? (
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

          <fieldset className="flex flex-col gap-1">
            <legend className="text-xs font-medium text-foreground">指名先メンバー</legend>

            {membersStatus === "loading" ? (
              <p
                data-testid={`outbox-recipient-loading-${entry.message_id}`}
                className="text-xs text-muted-foreground"
              >
                {recipientLookupSource === "conversations"
                  ? "会話一覧を取得中です。取得完了まで送信先の所属を確定できません。"
                  : "メンバー一覧を取得中です。取得完了まで送信先を確定できません。"}
              </p>
            ) : null}

            {membersStatus === "error" ? (
              <div
                data-testid={`outbox-recipient-error-${entry.message_id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-border-strong bg-surface px-2.5 py-2 text-xs text-state-failed-foreground"
                role="alert"
              >
                {recipientLookupSource === "conversations" ? (
                  <>
                    <span>会話一覧を取得できないため、送信先の所属を確認できません。</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={`outbox-recipient-refetch-conversations-${entry.message_id}`}
                      className="min-h-[var(--size-touch-target-min)]"
                      onClick={() => void onRefetchConversations()}
                    >
                      会話一覧を再取得
                    </Button>
                  </>
                ) : (
                  <>
                    <span>メンバー一覧を取得できないため、送信先を確認できません。</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={`outbox-recipient-refetch-${entry.message_id}`}
                      className="min-h-[var(--size-touch-target-min)]"
                      onClick={() => void onRefetchMembers()}
                    >
                      メンバー一覧を再取得
                    </Button>
                  </>
                )}
              </div>
            ) : null}

            {membersStatus === "success" && archivedOriginal && !areSelectedRecipientsValid ? (
              <p className="text-xs text-state-failed-foreground" role="alert">
                元の指名先「{archivedOriginal.label}
                」はアーカイブ済みのため選択できません。別のメンバーを選択してください。
              </p>
            ) : null}

            {membersStatus === "success" && notFoundOriginal && !areSelectedRecipientsValid ? (
              <p
                data-testid={`outbox-recipient-not-found-${entry.message_id}`}
                className="text-xs text-state-failed-foreground"
                role="alert"
              >
                元の指名先（{notFoundOriginal.label}
                ）がメンバー一覧に見つかりません。別の有効なメンバーを選択してください。
              </p>
            ) : null}

            {/* U-23: 宛先は複数選択可。元の順序を保ち、チェックした順に末尾へ追加する */}
            <div id={`outbox-recipient-${entry.message_id}`} className="flex flex-col gap-1">
              {membersStatus === "success"
                ? activeMembers.map((member) => (
                    <label
                      key={member.id}
                      className="flex min-h-[var(--size-touch-target-min)] items-center gap-2 text-sm text-foreground"
                    >
                      <input
                        type="checkbox"
                        checked={draftRecipientIds.includes(member.id)}
                        disabled={!canReplace || isReplacing || isCancelling}
                        onChange={(event) =>
                          onUpdateEditDraft(entry.message_id, {
                            draftRecipientIds: event.target.checked
                              ? [...draftRecipientIds, member.id]
                              : draftRecipientIds.filter((id) => id !== member.id),
                            feedback: null,
                          })
                        }
                      />
                      {member.name}
                    </label>
                  ))
                : null}
              {/* 現在の有効一覧にない宛先（アーカイブ済み等）は外すためだけに表示する */}
              {membersStatus === "success"
                ? draftRecipientIds
                    .filter(
                      (id) =>
                        !activeMembers.some((member) => member.id === id && !member.is_archived),
                    )
                    .map((id) => {
                      const originalIndex = originalRecipientIds.indexOf(id);
                      const label =
                        originalIndex >= 0 ? (memberInfos[originalIndex]?.label ?? id) : id;
                      return (
                        <label
                          key={id}
                          className="flex min-h-[var(--size-touch-target-min)] items-center gap-2 text-sm text-muted-foreground"
                        >
                          <input
                            type="checkbox"
                            checked={true}
                            disabled={!canReplace || isReplacing || isCancelling}
                            onChange={() =>
                              onUpdateEditDraft(entry.message_id, {
                                draftRecipientIds: draftRecipientIds.filter(
                                  (draftId) => draftId !== id,
                                ),
                                feedback: null,
                              })
                            }
                          />
                          {label}（現在は選択できません）
                        </label>
                      );
                    })
                : null}
            </div>

            {membersStatus === "success" && activeMembers.length === 0 ? (
              <p className="text-xs text-state-failed-foreground">
                選択可能な有効メンバーがありません。
              </p>
            ) : null}
          </fieldset>

          <div className="flex flex-col gap-1">
            <label
              htmlFor={`outbox-content-${entry.message_id}`}
              className="text-xs font-medium text-foreground"
            >
              本文
            </label>
            <textarea
              ref={textareaRef}
              id={`outbox-content-${entry.message_id}`}
              rows={4}
              value={draftContent}
              onChange={(event) =>
                onUpdateEditDraft(entry.message_id, {
                  draftContent: event.target.value,
                  feedback: null,
                })
              }
              disabled={!canReplace || isReplacing || isCancelling}
              className="w-full rounded-[var(--radius-md)] border border-input bg-surface px-3 py-2 text-sm text-foreground"
            />
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={isReplacing}
              onClick={() => {
                setReplaceConfirm(null);
                onCloseEditDraft(entry.message_id);
              }}
            >
              閉じる
            </Button>
            <Button
              type="submit"
              variant="default"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={
                !canReplace ||
                isReplacing ||
                isCancelling ||
                draftContent.trim().length === 0 ||
                !areSelectedRecipientsValid
              }
            >
              {isConflict409 ? "新しいメッセージとして送信" : "修正して再送を確定"}
            </Button>
          </div>
        </form>
      ) : null}

      {/* 取り消し確認ダイアログ */}
      <OutboxConfirmDialog
        open={cancelDialog !== null}
        title={
          cancelDialog?.openedUntriedQueued ? "メッセージの取り消し" : "端末側メッセージの破棄"
        }
        message={cancelDialog?.openedUntriedQueued ? CANCEL_UNTIED_MESSAGE : CANCEL_FAILED_MESSAGE}
        extraNotice={
          entry.state === "failed_permanent" && cancelDialog?.openedAcceptanceUnknown
            ? CANCEL_ACCEPTANCE_UNKNOWN_EXTRA
            : null
        }
        confirmLabel={localDiscardAction(cancelDialog?.openedUntriedQueued === true)}
        busy={isCancelling}
        confirmDisabled={cancelInvalidReason !== null}
        onConfirm={() => void handleConfirmCancel()}
        onCancel={() => setCancelDialog(null)}
        testId={`outbox-cancel-dialog-${entry.message_id}`}
      />

      {/* acceptance_unknown 時の修正再送確認ダイアログ */}
      <OutboxConfirmDialog
        open={replaceConfirm !== null}
        title="修正して再送の確認"
        message={REPLACE_ACCEPTANCE_UNKNOWN_MESSAGE}
        confirmLabel="続ける"
        busy={isReplacing}
        confirmDisabled={replaceConfirmInvalidReason !== null}
        onConfirm={() => void executeReplace(true)}
        onCancel={() => setReplaceConfirm(null)}
        testId={`outbox-replace-confirm-dialog-${entry.message_id}`}
      />
    </li>
  );
}
