import { Link } from "@tanstack/react-router";
import { Copy, MessageSquareText, Reply, TextSelect } from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { useOpenJobDetail } from "../board";
import { bindRow } from "../board/pane";
import { Markdown, type MarkdownProps, useBoundNoteTitle } from "../components/markdown";
import { MemberIcon } from "../components/member/member-icon";
import { memberThemePaintFor } from "../components/member/member-theme-color";
import { ContextualDateTime, FullDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import type { NoteIndex } from "../documents/note-index";
import type { NoteScope } from "../documents/note-reference";
import type { ProjectSummary } from "../frame";
import { prepareVisibleNoteText } from "../lib/markdown/pipeline";
import type { ConversationDisplayRow } from "../lib/outbox";
import { cn } from "../lib/utils";
import { JobStatusBar } from "./job-status-bar";
import {
  evaluateReplyBodySyncState,
  getJobStatusPresentation,
  getLocalOutboxRowLabel,
  isMessageBranchable,
  parseSystemStatusNotice,
  publicJobReason,
} from "./labels";
import { MessageActionBubble } from "./message-action-bubble";
import { proposalFromResponse } from "./proposal";
import { ProposalCard } from "./proposal-card";
import {
  BatonTargets,
  CompletedCard,
  memberColor,
  type previousOrigin,
  StageTime,
  scopedThreadInfo,
  ThreadEntrance,
  usePreview,
} from "./stage-one";
import { ThinkingBar } from "./thinking-bar";
import type {
  ComposerDraftState,
  ConversationMember,
  SyncJobSnapshot,
  ThreadReplyCountEntry,
} from "./types";

const mobileQuery = "(max-width: 959px)";

function readMobile(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(mobileQuery).matches
  );
}

function subscribeMobile(notify: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const media = window.matchMedia(mobileQuery);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

const desktopSnapshot = () => false;

const ROW_MENU_IGNORE_SELECTOR =
  'a, button, summary, label, select, input, textarea, [role="button"], [contenteditable]:not([contenteditable="false"]), .cv-actions, [data-message-menu-sheet], [data-cv-unitb-preview], [data-cv-proposal]';

/**
 * インライン展開スレッド（`[data-cv-thread]`）の内側か。
 * スレッドは親と同じ `<article>` の中に描画されるため、この判定をしないと
 * スレッド内のタップ・長押しが親行のメニュー開閉へ吸われてしまう。
 */
function insideInlineThread(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-cv-thread]") !== null;
}

// Selection-only view: show precisely the already displayed row's source as text, never as HTML.
export function SelectionTextAction({ text }: { readonly text: string | (() => string) }) {
  // Existing callers without a binding remain fail-closed; a bound row passes a live reader.
  const read = useMemo(
    () => (typeof text === "function" ? text : prepareVisibleNoteText(text)),
    [text],
  );
  const shown = read();
  const [, refresh] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  return (
    <>
      <button
        className="cv-selection-trigger"
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          const dialog = dialogRef.current;
          if (!dialog || typeof dialog.showModal !== "function") {
            setUnavailable(true);
            return;
          }
          if (read() !== shown) {
            refresh((n) => n + 1);
            return;
          }
          if (!dialog.open) dialog.showModal();
        }}
      >
        <TextSelect size={16} strokeWidth={1.75} aria-hidden="true" />
        <span>テキストを選択</span>
      </button>
      {unavailable && <span role="status">このブラウザーでは選択画面を開けません。</span>}
      <dialog
        ref={dialogRef}
        className="cv-selection-dialog"
        aria-label="本文のテキストを選択"
        onCopyCapture={(event) => {
          if (read() !== shown) {
            event.preventDefault();
            refresh((n) => n + 1);
          }
        }}
        onContextMenu={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          // Let native Escape dismiss the top dialog, not the underlying action menu.
          if (event.key === "Escape") event.stopPropagation();
        }}
      >
        <header>
          <strong>テキストを選択</strong>
        </header>
        <p className="cv-selectable-source" dir="auto">
          {shown}
        </p>
        <button type="button" onClick={() => dialogRef.current?.close()}>
          閉じる
        </button>
      </dialog>
    </>
  );
}

type DraftQuote = NonNullable<ComposerDraftState["quote"]>;
type MenuPoint = { x: number; y: number };
type BubbleGesture = {
  id: number;
  x: number;
  y: number;
  pressed: boolean;
  cancelled: boolean;
  timer: number;
};

function ConfirmedBubble({
  children,
  rowId,
  text,
  quote,
  jumpToQuote,
  reply,
  thread,
  threadLabel,
  threadTestId,
  copy,
}: {
  children: ReactNode;
  rowId: string;
  text: () => string;
  quote?: DraftQuote;
  jumpToQuote?: (id: string) => void;
  reply?: () => void;
  thread?: () => void;
  threadLabel: string;
  threadTestId?: string;
  copy: () => void;
}) {
  const mobile = useSyncExternalStore(subscribeMobile, readMobile, desktopSnapshot);
  const [point, setPoint] = useState<MenuPoint | null>(null);
  const [closing, setClosing] = useState(false);
  const bubble = useRef<HTMLFieldSetElement>(null);
  const menuOwner = useId();
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const gesture = useRef<BubbleGesture | null>(null);
  const closeTimer = useRef<number | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const cancelGesture = useCallback(() => {
    if (gesture.current) window.clearTimeout(gesture.current.timer);
    gesture.current = null;
  }, []);
  useEffect(
    () => () => {
      cancelGesture();
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    },
    [cancelGesture],
  );
  const close = useCallback((restore = true) => {
    if (closeTimer.current !== null) return;
    setClosing(true);
    if (restore && panel.current?.contains(document.activeElement))
      (returnFocus.current?.isConnected ? returnFocus.current : bubble.current)?.focus({
        preventScroll: true,
      });
    closeTimer.current = window.setTimeout(() => {
      setPoint(null);
      setClosing(false);
      closeTimer.current = null;
    }, 100);
  }, []);
  const open = (x: number, y: number) => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
    setClosing(false);
    returnFocus.current =
      document.activeElement instanceof HTMLElement &&
      bubble.current?.contains(document.activeElement)
        ? document.activeElement
        : bubble.current;
    // A keyboard-origin trigger is saved when focused; pointer/context-menu
    // openings outside the group fall back to the group, not the hidden button.
    setPoint({ x, y });
  };
  useEffect(() => {
    if (!point) return;
    const node = panel.current;
    node?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !node?.contains(event.target)) close(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || node?.querySelector("dialog[open]")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
      if (event.key === "Tab" && node) {
        const buttons = Array.from(
          node.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
        ).filter((button) => !button.closest("dialog:not([open])"));
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (
          buttons.length &&
          ((event.shiftKey && i <= 0) || (!event.shiftKey && i === buttons.length - 1))
        ) {
          event.preventDefault();
          buttons[event.shiftKey ? buttons.length - 1 : 0]?.focus();
        }
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [point, close]);
  const plain = (target: EventTarget | null) =>
    target instanceof Element &&
    bubble.current?.contains(target) &&
    !target.closest(ROW_MENU_IGNORE_SELECTOR) &&
    !insideInlineThread(target) &&
    !window.getSelection()?.toString();
  const choose = (action: (() => void) | undefined) => {
    if (!action || closing || closeTimer.current !== null) return;
    close();
    action();
  };
  const android =
    mobile && typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
  const menu = point && (
    <div
      role="presentation"
      data-cv-b2-menu-owner={menuOwner}
      className={mobile ? "cv-b2-backdrop" : "cv-b2-portal"}
    >
      <div
        ref={panel}
        data-testid={mobile ? `message-menu-sheet-${rowId}` : `message-context-${rowId}`}
        role="dialog"
        aria-label="メッセージの操作"
        aria-modal={mobile || undefined}
        className={mobile ? "cv-b2-panel cv-b2-sheet" : "cv-b2-panel"}
        data-closing={closing || undefined}
        inert={closing || undefined}
        aria-hidden={closing || undefined}
        style={
          mobile
            ? undefined
            : {
                left: Math.max(4, Math.min(point.x, window.innerWidth - 180)),
                top: Math.max(4, Math.min(point.y, window.innerHeight - 112)),
              }
        }
      >
        <button type="button" disabled={!reply} onClick={() => choose(reply)}>
          <Reply aria-hidden="true" size={16} />
          <span>引用して返信</span>
        </button>
        <button
          type="button"
          disabled={!thread}
          aria-description={threadLabel}
          data-testid={threadTestId}
          onClick={() => choose(thread)}
        >
          <MessageSquareText aria-hidden="true" size={16} />
          <span>スレッドで話す</span>
        </button>
        <button type="button" data-testid={`message-copy-${rowId}`} onClick={() => choose(copy)}>
          <Copy aria-hidden="true" size={16} />
          <span>全文をコピー</span>
        </button>
        {android && <SelectionTextAction text={text} />}
        {mobile && (
          <button type="button" onClick={() => close()}>
            閉じる
          </button>
        )}
      </div>
    </div>
  );
  return (
    <fieldset
      className={cn("cv-bubble cv-b2-bubble", android && "cv-b2-android-select")}
      data-cv-bubble=""
      ref={bubble}
      aria-label="メッセージ"
      tabIndex={-1}
      onClick={(event) => {
        // Portal clicks bubble through the React tree after the menu action.
        // Stop only clicks whose original DOM path traversed this instance's
        // menu frame, even if the action synchronously removed that frame.
        if (
          event.nativeEvent
            .composedPath()
            .some((node) => node instanceof HTMLElement && node.dataset.cvB2MenuOwner === menuOwner)
        )
          event.stopPropagation();
      }}
      onContextMenu={(e) => {
        if (!plain(e.target)) return;
        e.preventDefault();
        if (android && gesture.current && !gesture.current.pressed) return;
        if (!point || closeTimer.current !== null) open(e.clientX, e.clientY);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10") || e.key === "Enter") {
          e.preventDefault();
          const box = e.currentTarget.getBoundingClientRect();
          open(box.left + 6, box.top + 6);
        }
      }}
      onPointerDown={(e) => {
        if (!android || e.pointerType !== "touch" || !e.isPrimary || !plain(e.target)) return;
        cancelGesture();
        const g = {
          id: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          pressed: false,
          cancelled: false,
          timer: 0,
        };
        gesture.current = g;
        // ポインタ捕捉は移動追跡のための補助。捕捉できなくても長押し判定は続ける。
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
          // 捕捉失敗は無視する（未登録ポインタ等）。
        }
        g.timer = window.setTimeout(() => {
          if (gesture.current !== g || g.cancelled) return;
          g.pressed = true;
          navigator.vibrate?.(10);
          open(g.x, g.y);
        }, 300);
      }}
      onPointerMove={(e) => {
        const g = gesture.current;
        if (!g || g.id !== e.pointerId) return;
        const dx = e.clientX - g.x,
          dy = Math.abs(e.clientY - g.y);
        if (Math.abs(dx) > 8 || dy > 8) window.clearTimeout(g.timer);
        if (dy > 16 || dx < -8) g.cancelled = true;
      }}
      onPointerUp={(e) => {
        const g = gesture.current;
        if (!g || g.id !== e.pointerId) return;
        cancelGesture();
        if (
          !g.pressed &&
          !g.cancelled &&
          !point &&
          e.clientX - g.x >= 48 &&
          Math.abs(e.clientY - g.y) <= 16 &&
          !window.getSelection()?.toString()
        )
          reply?.();
      }}
      onPointerCancel={cancelGesture}
      onLostPointerCapture={cancelGesture}
    >
      <button
        ref={trigger}
        type="button"
        className="sr-only focus:not-sr-only focus:absolute focus:z-10 focus:rounded focus:bg-background"
        aria-label="メッセージの操作を開く"
        aria-haspopup="dialog"
        aria-expanded={Boolean(point && !closing)}
        onClick={(event) => {
          event.stopPropagation();
          const box = bubble.current?.getBoundingClientRect();
          if (box) open(box.left + 6, box.top + 6);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
          event.preventDefault();
          const box = bubble.current?.getBoundingClientRect();
          if (box) open(box.left + 6, box.top + 6);
        }}
      >
        メッセージの操作
      </button>
      {quote && jumpToQuote && (
        <button
          type="button"
          className="cv-b2-quote"
          style={{ borderInlineStartColor: quote.memberColor ?? "currentColor" }}
          onClick={() => jumpToQuote(quote.messageId)}
        >
          <strong>↩ {quote.authorName} を引用</strong>
          <span>{quote.excerpt}</span>
        </button>
      )}
      {children}
      {menu && createPortal(menu, document.body)}
    </fieldset>
  );
}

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

type B2Stamp = {
  readonly day: string;
  readonly label: string;
  readonly speaker: string | null;
};

function b2Conversation(row: ConversationDisplayRow): string {
  return row.kind === "confirmed" ? row.message.conversation_id : row.entry.conversation_id;
}

/** 表示済みの日時と話者だけを利用し、不明な日付や担当を補完しない。 */
function b2Stamp(row: ConversationDisplayRow): B2Stamp | null {
  if (row.kind === "confirmed" && row.display_category === "system_status_notice") {
    return null;
  }
  const value = row.kind === "confirmed" ? row.message.created_at : row.entry.enqueued_at;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const day = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  const label = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日（${"日月火水木金土"[date.getDay()]}）`;
  let speaker: string | null = null;
  if (row.kind !== "confirmed" || row.message.sender_type === "user") {
    speaker = "self";
  } else if (row.message.sender_type === "ai_member" && row.message.sender_member_id) {
    speaker = `ai:${row.message.sender_member_id}`;
  }
  return { day, label, speaker };
}

function b2Adjacent(
  row: ConversationDisplayRow,
  orderedRows: readonly ConversationDisplayRow[],
): { readonly separator: string | null; readonly continuation: boolean } {
  const current = b2Stamp(row);
  if (!current) return { separator: null, continuation: false };
  // 暗黙のソートや ID だけの照合で、実際とは違う前後関係を作らない。
  const at = orderedRows.indexOf(row);
  if (at < 0 || orderedRows.lastIndexOf(row) !== at) {
    return { separator: null, continuation: false };
  }
  for (let index = at - 1; index >= 0; index--) {
    const previous = orderedRows[index];
    if (!previous || b2Conversation(previous) !== b2Conversation(row)) {
      break;
    }
    if (previous.kind === "confirmed" && previous.display_category === "system_status_notice") {
      continue;
    }
    const stamp = b2Stamp(previous);
    if (!stamp) return { separator: null, continuation: false };
    const sameDay = current.day === stamp.day;
    return {
      separator: sameDay ? null : current.label,
      continuation: sameDay && current.speaker !== null && current.speaker === stamp.speaker,
    };
  }
  return { separator: current.label, continuation: false };
}

function B2DateSeparator({ label }: { readonly label: string }) {
  return (
    <div className="cv-date-separator" data-cv-date-separator="">
      {label}
    </div>
  );
}

export type LocalDisplayRow = Extract<ConversationDisplayRow, { readonly kind: "local" }>;

export interface MessageRowProps {
  readonly stageOne?: boolean;
  readonly completion?: ReturnType<typeof previousOrigin>;
  readonly row: ConversationDisplayRow;
  readonly allRows: readonly ConversationDisplayRow[];
  readonly jobsForOrigin: readonly SyncJobSnapshot[];
  readonly membersById: ReadonlyMap<string, ConversationMember>;
  /** ノート参照チップのタイトル解決用（U-24）。無い場合はチップを有効化しない。 */
  readonly onNoteOpen?: MarkdownProps["onNoteOpen"];
  readonly noteView?: {
    readonly conversationId: string;
    readonly scope: NoteScope;
    readonly index: NoteIndex;
  };
  readonly projects: readonly ProjectSummary[];
  readonly isMainConversation: boolean;
  /** 表示中の会話のプロジェクト（null はメイン会話を表示中）。 */
  readonly viewProjectId: string | null;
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
  readonly onToggleThread?: (rootMessageId: string, openOnly?: boolean) => void;
  /** Optional adapter to the existing composer. */
  readonly onQuoteMessage?: (messageId: string) => void;
  readonly onResendLocal?: (row: LocalDisplayRow) => void;
  readonly onSyncNow: (options?: { readonly targetTurn?: number }) => Promise<boolean>;
  readonly onRerunWithProject?: (params: {
    readonly originId: string;
    readonly contentMd: string;
    readonly recipientMemberId: string;
    readonly projectId: string;
  }) => Promise<string | null>;
  readonly onOpenThreadForOrigin?: (rootMessageId: string) => Promise<string | null>;
  readonly replyToDisplayed?: (id: string) => void;
  readonly quotedSource?: DraftQuote;
  readonly jumpToQuote?: (id: string) => void;
  readonly threadSlot?: ReactNode;
}

/**
 * 会話メッセージ 1 行の共通描画部品（確定発言・到達通知・送信箱行）。
 */
export function MessageRow({
  row,
  stageOne = false,
  completion = null,
  allRows,
  jobsForOrigin,
  membersById,
  noteView,
  onNoteOpen,
  projects,
  isMainConversation,
  viewProjectId,
  isThread,
  isArchived,
  hasZeroEnabledProviders,
  hasCaughtUpToBoundary,
  hasSyncError,
  frozenNowMs,
  highlighted = false,
  focusStatusBar = false,
  threadInfo: rawThreadInfo = null,
  isThreadExpanded = false,
  onToggleThread,
  onQuoteMessage,
  onResendLocal,
  onSyncNow,
  onRerunWithProject,
  onOpenThreadForOrigin,
  replyToDisplayed,
  quotedSource,
  jumpToQuote,
  threadSlot,
}: MessageRowProps) {
  const openJob = useOpenJobDetail();
  const rowConversation =
    row.kind === "confirmed" ? row.message.conversation_id : row.entry.conversation_id;
  const rowNoteView = rowConversation === noteView?.conversationId ? noteView : undefined;
  const openShownNote = rowNoteView ? onNoteOpen : undefined;
  const titleLookup = useBoundNoteTitle(rowNoteView, rowConversation);
  const rawBody = row.kind === "confirmed" ? row.message.content_md : row.entry.request.content_md;
  const compiled = useMemo(() => prepareVisibleNoteText(rawBody), [rawBody]);
  const readVisible = useMemo(() => () => compiled(titleLookup), [compiled, titleLookup]);
  // Unit B accepts a string, not a live resolver. Never hand it a raw note locator
  // or a previously authorized title. Copy and the U-26 sheet use the live reader.
  const safeSelection = useMemo(() => compiled(), [compiled]);
  const isMobile = useSyncExternalStore(subscribeMobile, readMobile, desktopSnapshot);
  const readParent = stageOne && row.kind === "confirmed" ? row.message.conversation_id : null;
  const staleThread = hasSyncError || !hasCaughtUpToBoundary;
  const threadInfo =
    row.kind === "confirmed"
      ? scopedThreadInfo(
          rawThreadInfo,
          row.message.conversation_id,
          row.message_id,
          undefined,
          !staleThread,
        )
      : null;
  const originJobs = threadInfo
    ? jobsForOrigin.filter(
        (job) => job.message_id === row.message_id && job.baton_source_type === "ai_handoff",
      )
    : [];
  const previews = usePreview(
    readParent,
    row.message_id,
    threadInfo?.root_message_id === row.message_id ? threadInfo.conversation_id : undefined,
    threadInfo?.reply_count ?? 0,
    membersById,
  );
  // 分岐フッタの可否は行種別に依存しない純粋な判定なので、早期 return より前に確定する。
  const branchable = !isThread && isMessageBranchable(row);
  const hasExistingThread = threadInfo !== null;
  const isSystemNotice =
    row.kind === "confirmed" && row.display_category === "system_status_notice";
  const rowMenuEnabled = stageOne && !isThread && !isSystemNotice;
  const rowRef = useRef<HTMLElement | null>(null);

  const copyText = (text: string) => {
    try {
      const result = navigator.clipboard?.writeText(text);
      if (result && typeof result.catch === "function") {
        void result.catch(() => {});
      }
    } catch {
      // クリップボード API 非対応・拒否時も例外にしない
    }
  };

  const destination = (id: string | null) =>
    id ? (projects.find((p) => p.id === id)?.name ?? id) : "メイン会話";

  const adjacent = stageOne ? b2Adjacent(row, allRows) : { separator: null, continuation: false };
  const dateSeparator = adjacent.separator ? <B2DateSeparator label={adjacent.separator} /> : null;

  if (row.kind === "local") {
    const status = getLocalOutboxRowLabel(row.entry, row.syncing_after_remote_delete);
    const isFailed = row.entry.state === "failed_permanent";
    const canResend = isFailed && !row.is_conflict_separate && Boolean(onResendLocal);
    const isPausedAuth = row.entry.state === "paused_auth";
    const recipientId = row.entry.request.recipients[0]?.member_id ?? "";
    const recipientMember = recipientId ? membersById.get(recipientId) : undefined;
    const copyLocal = () => copyText(readVisible());

    const notices = (
      <>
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
      </>
    );

    return (
      <>
        {dateSeparator}
        <article
          ref={rowRef}
          data-cv-icon-thread={(stageOne && isThread) || undefined}
          data-cv-row={stageOne ? "self" : undefined}
          data-continuation={(stageOne && adjacent.continuation) || undefined}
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
          {stageOne ? (
            // 確定行と同じバブル構造（[data-scroll-content] > .cv-msg > .cv-msg-main > .cv-bubble-line > StageTime + .cv-bubble > .cv-body）で組む。
            <div data-scroll-content="">
              <div className="cv-msg">
                <div className="cv-msg-main">
                  <div className="cv-bubble-line" data-cv-bubble-line="">
                    <StageTime
                      value={row.entry.enqueued_at}
                      testId={`stage-time-${row.message_id}`}
                    />
                    <MessageActionBubble
                      key={row.message_id}
                      enabled={rowMenuEnabled}
                      id={row.message_id}
                      mobile={isMobile}
                      text={safeSelection}
                      copy={copyLocal}
                      retry={canResend && onResendLocal ? () => onResendLocal(row) : undefined}
                    >
                      <div className="cv-body">
                        <Markdown
                          content={row.entry.request.content_md}
                          noteView={rowNoteView}
                          onNoteOpen={openShownNote}
                        />
                      </div>
                    </MessageActionBubble>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    {recipientMember ? <small>→ {recipientMember.name}</small> : null}
                    <StateBadge state={status.tone} label={status.label} />
                    {row.is_conflict_separate ? (
                      <small className="text-state-failed-foreground">重複競合（別枠保持）</small>
                    ) : null}
                  </div>
                  {notices}
                </div>
              </div>
            </div>
          ) : (
            <>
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
                <Markdown
                  content={row.entry.request.content_md}
                  noteView={rowNoteView}
                  onNoteOpen={openShownNote}
                />
              </div>

              {notices}
            </>
          )}
        </article>
      </>
    );
  }

  if (row.kind === "provisional") {
    const copyProvisional = () => copyText(readVisible());
    // 見た目だけ確定発言に揃える。到達先種別は local とし、実確定の proof は付けない。
    return (
      <>
        {dateSeparator}
        <article
          ref={rowRef}
          data-cv-icon-thread={(stageOne && isThread) || undefined}
          data-cv-row={stageOne ? "self" : undefined}
          data-continuation={(stageOne && adjacent.continuation) || undefined}
          data-conversation={row.entry.conversation_id}
          data-row-kind="local"
          data-display-kind={row.kind}
          data-message-id={row.message_id}
          data-testid={`message-row-provisional-${row.message_id}`}
          tabIndex={highlighted ? -1 : undefined}
          className={cn(
            "rounded-[var(--radius-md)] border border-border bg-surface px-4 py-3",
            highlighted && "ring-2 ring-accent",
          )}
        >
          <div data-scroll-content="">
            {stageOne ? (
              <div className="cv-msg">
                <div className="cv-msg-main">
                  <div className="cv-bubble-line" data-cv-bubble-line="">
                    <StageTime
                      value={row.entry.enqueued_at}
                      testId={`stage-time-${row.message_id}`}
                    />
                    <MessageActionBubble
                      key={row.message_id}
                      enabled={rowMenuEnabled}
                      id={row.message_id}
                      mobile={isMobile}
                      text={safeSelection}
                      copy={copyProvisional}
                    >
                      <div className="cv-body">
                        <Markdown
                          content={row.entry.request.content_md}
                          noteView={rowNoteView}
                          onNoteOpen={openShownNote}
                        />
                      </div>
                    </MessageActionBubble>
                  </div>
                </div>
              </div>
            ) : (
              <>
                <header className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-[var(--member-icon-gap)]">
                    <span className="text-sm font-semibold text-foreground">清志</span>
                  </div>
                  <MessageTimestamp value={row.entry.enqueued_at} />
                </header>
                <div className="mt-2">
                  <Markdown
                    content={row.entry.request.content_md}
                    noteView={rowNoteView}
                    onNoteOpen={openShownNote}
                  />
                </div>
              </>
            )}
          </div>
        </article>
      </>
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
        data-cv-notice={stageOne || undefined}
        data-board-kind="notice"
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
  const senderPaint = memberThemePaintFor(
    senderMember?.theme_color,
    row.message.sender_member_id ?? "",
  );
  const senderName = isAi
    ? (senderMember?.name ?? row.message.sender_member_id?.slice(0, 8) ?? "AI メンバー")
    : "清志";
  const isPartialCancelled = row.display_category === "partial_cancelled";
  const proposal = isPartialCancelled ? null : proposalFromResponse(row.message);
  const body = completion ? (
    <CompletedCard
      origin={completion}
      text={readVisible()}
      full={
        <Markdown
          content={row.message.content_md}
          noteView={rowNoteView}
          onNoteOpen={openShownNote}
        />
      }
    />
  ) : (
    <Markdown content={row.message.content_md} noteView={rowNoteView} onNoteOpen={openShownNote} />
  );

  // 会話の返信待ち行だけ考え中表示へ置き換える（スレッド／ボード側は従来のまま）。
  // 要対応（承認待ち・要確認・再開不能）と終端済みは従来欄が担う。
  const useThinking = stageOne && !isThread;
  const isThinkingJob = (job: SyncJobSnapshot): boolean => {
    if (
      job.status === "waiting_approval" ||
      job.status === "manual_review" ||
      job.status === "unresumable" ||
      // AI 間連携は「連携確認」の操作を従来欄が担うため、今回は従来欄に残す。
      job.status === "handoff"
    ) {
      return false;
    }
    if (!getJobStatusPresentation(job.status).isTerminal) return true;
    if (job.status === "completed") {
      const bodySync = evaluateReplyBodySyncState({
        job,
        confirmedRows: allRows,
        hasCaughtUpToBoundary,
        hasSyncError,
      });
      return bodySync === "syncing_body" || bodySync === "waiting_reply";
    }
    return false;
  };
  const thinkingJobs = useThinking ? jobsForOrigin.filter(isThinkingJob) : [];
  const legacyJobs = useThinking
    ? jobsForOrigin.filter((job) => !isThinkingJob(job))
    : jobsForOrigin;

  // 待機表示の内容・操作・設定は従来のまま。確定バブルの外で表示する。
  const waitingDisplay =
    thinkingJobs.length > 0 ? (
      <ThinkingBar
        originMessage={row.message}
        jobs={thinkingJobs}
        membersById={membersById}
        hasCaughtUpToBoundary={hasCaughtUpToBoundary}
        hasSyncError={hasSyncError}
        onSyncNow={onSyncNow}
      />
    ) : null;

  const stageTimestamp = (
    <StageTime value={row.message.created_at} testId={`stage-time-${row.message_id}`} />
  );

  const copyContent = () => copyText(readVisible());

  const quotedReply = isArchived
    ? undefined
    : replyToDisplayed
      ? () => replyToDisplayed(row.message_id)
      : onQuoteMessage
        ? () => onQuoteMessage(row.message.id)
        : undefined;
  const ordinaryActions =
    rowMenuEnabled &&
    row.display_category === "normal" &&
    (row.message.sender_type === "user" || row.message.sender_type === "ai_member") &&
    row.message.delivery_status === "accepted";
  const canToggleThread =
    branchable && Boolean(onToggleThread) && (hasExistingThread || !isArchived);
  const hasThreadEntrance =
    canToggleThread &&
    Boolean(
      threadInfo &&
        (threadInfo.reply_count > 0 ||
          threadInfo.thread_kind === "orchestration" ||
          originJobs.length > 0),
    );

  const details = (
    <>
      {proposal ? (
        <ProposalCard
          stageOne={stageOne && !isThread}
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

      {/* 起点投稿直下のジョブ現状態欄（残りの状態は従来欄） */}
      {legacyJobs.length > 0 ? (
        <JobStatusBar
          stageOne={stageOne && !isThread}
          stageThread={stageOne && isThread}
          sharedStop={stageOne && !isThread}
          originMessage={row.message}
          jobs={legacyJobs}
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

      {/* 分岐フッタ・操作バー（親会話の確定発言） */}
      {stageOne ? (
        <>
          {hasThreadEntrance && threadInfo && onToggleThread ? (
            <div
              data-cv-unitb-preview=""
              data-selected={(isThreadExpanded && !isMobile) || undefined}
            >
              <ThreadEntrance
                info={threadInfo}
                selected={isThreadExpanded}
                previews={previews}
                members={membersById}
                originJobs={originJobs}
                stale={staleThread}
                frozenNowMs={frozenNowMs}
                title={readVisible().split(/\r?\n/, 1)[0] || "スレッド"}
                testId={`thread-toggle-${row.message_id}`}
                toggle={() => onToggleThread(row.message_id)}
              />
            </div>
          ) : null}
        </>
      ) : branchable && (hasExistingThread || !isArchived) && onToggleThread ? (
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
    </>
  );

  const ordinaryBody = (
    <>
      {isPartialCancelled && <StateBadge state="idle" label="中断済み（途中まで）" />}
      {row.message.project_id !== viewProjectId && (
        <small className="cv-destination">{destination(row.message.project_id)}</small>
      )}
      {isThread && isAi && senderMember && (
        <BatonTargets
          origin={row.message.id}
          sender={senderMember.id}
          jobs={jobsForOrigin}
          members={membersById}
        />
      )}
      <div className="cv-body">{body}</div>
      {details}
    </>
  );
  return (
    <>
      {dateSeparator}
      <article
        {...proof}
        ref={(node) => {
          rowRef.current = node;
          proof.ref(node);
        }}
        style={
          stageOne && isAi ? ({ "--cv-member-ink": senderPaint.color } as CSSProperties) : undefined
        }
        data-cv-icon-thread={(stageOne && isThread) || undefined}
        data-cv-row={stageOne ? (isAi ? "ai" : "self") : undefined}
        data-continuation={(stageOne && adjacent.continuation) || undefined}
        data-color={stageOne && isAi ? memberColor(senderMember ?? undefined) : undefined}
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
          "rounded-[var(--radius-md)] border border-border bg-surface px-4 py-3",
          highlighted && "ring-2 ring-accent",
        )}
      >
        <div data-scroll-content="">
          {stageOne ? (
            <div className="cv-msg">
              {isAi && !adjacent.continuation ? (
                <span className="cv-avatar" aria-hidden="true">
                  <MemberIcon
                    memberId={row.message.sender_member_id}
                    themeColor={senderMember?.theme_color}
                    iconPresetId={senderMember?.icon_preset_id ?? null}
                    name={senderName}
                    size={isThread ? "sm" : "md"}
                    fillContainer
                  />
                </span>
              ) : null}
              <div className="cv-msg-main">
                {isAi && !adjacent.continuation ? (
                  <header className="cv-speaker">
                    <strong className="cv-name" style={{ color: senderPaint.color }}>
                      {senderName}
                    </strong>
                    {senderMember?.role_title && <small>{senderMember.role_title}</small>}
                  </header>
                ) : null}
                <div className="cv-bubble-line" data-cv-bubble-line="">
                  {!isAi ? stageTimestamp : null}
                  {ordinaryActions ? (
                    <ConfirmedBubble
                      key={row.message_id}
                      rowId={row.message.id}
                      text={readVisible}
                      quote={quotedSource}
                      jumpToQuote={jumpToQuote}
                      reply={quotedReply}
                      thread={
                        canToggleThread && onToggleThread
                          ? () => onToggleThread(row.message_id, true)
                          : undefined
                      }
                      threadLabel={hasExistingThread ? "スレッドを開く" : "スレッドを作成"}
                      threadTestId={
                        hasThreadEntrance ? undefined : `thread-toggle-${row.message_id}`
                      }
                      copy={copyContent}
                    >
                      {ordinaryBody}
                    </ConfirmedBubble>
                  ) : (
                    <MessageActionBubble
                      key={row.message_id}
                      enabled={rowMenuEnabled}
                      id={row.message.id}
                      mobile={isMobile}
                      text={safeSelection}
                      copy={copyContent}
                      thread={
                        canToggleThread && onToggleThread
                          ? () => onToggleThread(row.message_id, true)
                          : undefined
                      }
                    >
                      {ordinaryBody}
                    </MessageActionBubble>
                  )}
                  {isAi ? stageTimestamp : null}
                </div>
                {waitingDisplay}
              </div>
            </div>
          ) : (
            <>
              {/* 行ヘッダ：AI は 24px アイコン＋8px 間隔＋現在名、本人はアイコンなし */}
              <header className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-[var(--member-icon-gap)]">
                  {isAi ? (
                    <MemberIcon
                      memberId={row.message.sender_member_id}
                      themeColor={senderMember?.theme_color}
                      iconPresetId={senderMember?.icon_preset_id ?? null}
                      name={senderName}
                      size={isThread ? "sm" : "md"}
                    />
                  ) : null}
                  <span
                    className="text-sm font-semibold text-foreground"
                    style={isAi ? { color: senderPaint.color } : undefined}
                  >
                    {senderName}
                  </span>
                  {isPartialCancelled ? (
                    <StateBadge state="idle" label="中断済み（途中まで）" />
                  ) : null}
                </div>
                <MessageTimestamp value={row.message.created_at} />
              </header>

              {/* 本文（content_md のみサニタイズ済み Markdown で描画） */}
              <div className="mt-2">{body}</div>

              {details}
            </>
          )}
        </div>

        {/* インライン展開スレッド */}
        {threadSlot}
      </article>
    </>
  );
}
