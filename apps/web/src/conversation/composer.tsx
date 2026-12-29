import { Mic, Paperclip, SendHorizontal, Users } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Button } from "../components/ui/button";
import type { NoteIndex } from "../documents/note-index";
import type { NoteScope } from "../documents/note-reference";
import { useOutboxEngine, useOutboxSnapshot } from "../frame";
import {
  type ComposerController,
  clearCapturedQuote,
  explicitRecipients,
  storageBlocked,
  useConversationComposerController,
} from "./composer-controller";
import {
  displaysAllRecipients,
  type EveryoneSelection,
  isExplicitEveryone,
} from "./recipient-selection-display";
import { ReferenceTextArea } from "./reference-textarea";
import { conversationSessionStore, selectedRecipientIds } from "./store";
import type { ComposerDraftState, ConversationMember } from "./types";

export { explicitRecipients, storageBlocked } from "./composer-controller";

export type PendingThreadCreateResult =
  | {
      readonly ok: true;
      readonly threadConversationId: string;
      readonly title: string;
      readonly isArchived: boolean;
    }
  | { readonly ok: false; readonly message: string; readonly outcome?: "refused" | "unknown" };

export interface PendingThreadTarget {
  readonly parentConversationId: string;
  readonly rootMessageId: string;
  readonly onCreateThread: () => Promise<PendingThreadCreateResult>;
}

export interface ConversationComposerProps {
  readonly conversationId: string;
  readonly targetLabel: string;
  readonly noteScope?: NoteScope;
  readonly onNoteIndex?: (value: NoteIndex) => void;
  readonly candidateMembers: readonly ConversationMember[];
  readonly membersLoading?: boolean;
  readonly membersError?: string | null;
  readonly onRetryMembers?: () => void;
  readonly isArchived: boolean;
  readonly hasZeroEnabledProviders: boolean;
  readonly compact?: boolean;
  readonly stageOne?: boolean;
  readonly thread?: boolean;
  readonly onEnqueued?: () => void;
}

/**
 * S8・S9・S10 共通コンポーザ（判断5）。
 * - 送信開始時に投稿先・本文・指名先を固定し、二重実行を防ぐ
 * - 成功時は保存した入力のみをクリアし、保存完了待ちに書き足された入力は残す
 * - 保存失敗は元会話のコンポーザに本文・宛先を残し直下に理由＋再試行を表示する
 * - 有効接続 0 件時は送信無効化、アーカイブ済みは閲覧専用表示
 */
// The ordinary composer controller still accepts a real conversation ID only.
type LegacyPendingComposerProps = Omit<ConversationComposerProps, "conversationId"> & {
  readonly conversationId: null;
  readonly pendingThread?: PendingThreadTarget;
};

export function ConversationComposer(
  props: ConversationComposerProps | LegacyPendingComposerProps,
) {
  if (props.conversationId === null) {
    const pendingThread = props.pendingThread;
    return pendingThread?.parentConversationId && pendingThread.rootMessageId ? (
      <LegacyPendingComposer {...props} pendingThread={pendingThread} />
    ) : (
      <p role="status">スレッドの回復先を確認できません。</p>
    );
  }
  return <BoundConversationComposer {...props} />;
}

function BoundConversationComposer(props: ConversationComposerProps) {
  const composing = useRef(false);
  const controller = useConversationComposerController(props, composing);
  return (
    <ComposerSurface
      {...props}
      surfaceId={props.conversationId}
      controller={controller}
      compositionRef={composing}
    />
  );
}

// The presentation consumes only these controller operations. The pending-slot and
// confirmed controllers retain their own authoritative submit implementations.
type SurfaceController = Pick<
  ComposerController,
  "subscribe" | "getDraft" | "isSubmitting" | "isReadOnly" | "setDraft" | "replaceDraftText"
> & {
  submit: () => unknown;
};

export type ComposerSurfaceProps = Omit<
  ConversationComposerProps,
  "conversationId" | "onEnqueued"
> & {
  /** DOM/editor identity only. Never used as a store or outbox address. */
  readonly surfaceId: string;
  readonly controller: SurfaceController;
  readonly knownPendingThread?: {
    readonly title: string;
    readonly threadConversationId: string;
  } | null;
  readonly compositionRef?: { current: boolean };
  readonly preferExplicitSingleRecipient?: boolean;
  /** Display intent must not leak across store-issued pending sessions. */
  readonly recipientIntentScope?: string;
  /** A pending slot projects its canonical quote without owning a new draft. */
  readonly pendingQuoteProjection?: {
    readonly quote: ComposerDraftState["quote"];
    readonly clear: () => void;
  };
};

export function ComposerSurface({
  controller,
  surfaceId,
  compositionRef,
  knownPendingThread,
  preferExplicitSingleRecipient = false,
  recipientIntentScope = surfaceId,
  pendingQuoteProjection,
  targetLabel,
  noteScope,
  onNoteIndex,
  candidateMembers,
  membersLoading = false,
  membersError = null,
  onRetryMembers,
  isArchived,
  hasZeroEnabledProviders,
  compact = false,
  stageOne = false,
}: ComposerSurfaceProps) {
  const outboxSnapshot = useOutboxSnapshot();
  const subscribe = useCallback((notify: () => void) => controller.subscribe(notify), [controller]);
  const draft = useSyncExternalStore(subscribe, () => controller.getDraft());
  const submitting = useSyncExternalStore(subscribe, () => controller.isSubmitting());
  const readOnly = useSyncExternalStore(subscribe, () => controller.isReadOnly());
  const localComposition = useRef(false);
  const composing = compositionRef ?? localComposition;
  const editor = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const node = editor.current;
    if (!node || !stageOne || isArchived) return;
    const content = draft.content;
    const resize = () => {
      if (node.value !== content) return;
      node.style.height = "auto";
      node.style.height = `${Math.max(28, Math.min(node.scrollHeight, 120))}px`;
    };
    resize();
    let previousWidth = node.clientWidth;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === previousWidth) return;
      previousWidth = node.clientWidth;
      resize();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [stageOne, isArchived, draft.content]);

  // 保存失敗後の再試行用に直近の失敗ペイロードを会話単位で保持しないよう、draft を直接使う
  const activeCandidates = candidateMembers.filter((m) => !m.is_archived);
  const ids = draft.recipientMemberIds;
  const [everyone, setEveryone] = useState<EveryoneSelection | null>(null);
  useLayoutEffect(() => {
    if (everyone && !isExplicitEveryone(everyone, recipientIntentScope, ids)) setEveryone(null);
  }, [everyone, recipientIntentScope, ids]);
  const selectedMember =
    ids.length === 1 ? (activeCandidates.find((m) => m.id === ids[0]) ?? null) : null;
  // Empty is the default display, not a send target. Keep the pending explicit-one exception.
  const allSelected = displaysAllRecipients({
    stageOne,
    preferExplicitSingleRecipient,
    membersReady: !membersLoading && !membersError,
    activeIds: activeCandidates.map((m) => m.id),
    selectedIds: ids,
    everyone,
    scope: recipientIntentScope,
  });
  const multiPicker = stageOne || ids.length > 1;
  const validIds = explicitRecipients(ids, activeCandidates);
  const changeIds = (next: readonly string[], explicitlyAll = false) => {
    setEveryone(
      preferExplicitSingleRecipient && explicitlyAll
        ? { scope: recipientIntentScope, ids: [...next] }
        : null,
    );
    controller.setDraft({ recipientMemberIds: next });
  };

  if (isArchived) {
    return (
      <div
        data-testid={`conversation-readonly-${surfaceId}`}
        className="shrink-0 border-t border-border bg-background px-4 py-3 text-sm text-muted-foreground"
      >
        閲覧専用。新規投稿とスレッド分岐はできません
      </div>
    );
  }

  const isStorageBlocked = storageBlocked(outboxSnapshot);
  const authBlocked = outboxSnapshot.meta?.auth_paused === true;

  const quote = pendingQuoteProjection ? pendingQuoteProjection.quote : draft.quote;
  const quoteLocked = readOnly || submitting || authBlocked || !!draft.saveOutcomeUnknown;
  const clearQuote = () => {
    if (!quoteLocked && quote && controller.getDraft() === draft) {
      if (pendingQuoteProjection) pendingQuoteProjection.clear();
      else controller.setDraft((prev) => clearCapturedQuote(prev, draft));
    }
  };

  const canSubmit =
    !readOnly &&
    !submitting &&
    !membersLoading &&
    !membersError &&
    !hasZeroEnabledProviders &&
    !isStorageBlocked &&
    !draft.saveOutcomeUnknown &&
    draft.content.trim().length > 0 &&
    validIds !== null;

  const submitDraft = () => {
    // Do not send newer data than the draft displayed by this event handler.
    if (canSubmit && !composing.current && controller.getDraft() === draft) {
      return controller.submit();
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!composing.current) void submitDraft();
  };

  return (
    <form
      data-cv-composer={stageOne || undefined}
      onSubmit={handleSubmit}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          composing.current ||
          event.nativeEvent.isComposing ||
          quoteLocked ||
          !quote
        )
          return;
        event.preventDefault();
        clearQuote();
      }}
      data-testid={`conversation-composer-${surfaceId}`}
      className={
        compact
          ? "shrink-0 space-y-2 border-t border-border bg-surface p-3"
          : "shrink-0 space-y-2 border-t border-border bg-surface px-4 py-3"
      }
    >
      <QuotePreview key={surfaceId} quote={quote} clear={clearQuote} locked={quoteLocked} />
      <div className="cv-address-row flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div
          className={
            stageOne
              ? "flex min-w-40 flex-1 flex-wrap items-center gap-2"
              : "flex flex-wrap items-center gap-2"
          }
        >
          {!stageOne && (
            <span>
              投稿先：<strong className="font-medium text-foreground">{targetLabel}</strong>
            </span>
          )}
          {multiPicker && (
            <RecipientPicker
              key={surfaceId}
              stageOne={stageOne}
              active={activeCandidates}
              ids={ids}
              allSelected={allSelected}
              preferExplicitSingleRecipient={preferExplicitSingleRecipient}
              disabled={readOnly || membersLoading || submitting || !!membersError}
              change={changeIds}
            />
          )}
          {/* 通常面は上のピッカーだけで選択する。旧形の指名先セレクトは維持する。 */}
          {!stageOne && (
            <label className="inline-flex min-w-40 max-w-full items-center gap-1.5">
              <span className="shrink-0 whitespace-nowrap">指名先：</span>
              <select
                aria-label="指名先メンバー"
                data-testid={`composer-recipient-${surfaceId}`}
                value={selectedMember ? selectedMember.id : ""}
                disabled={readOnly || membersLoading || submitting || !!membersError}
                onChange={(event) => changeIds(event.target.value ? [event.target.value] : [])}
                className="min-h-8 min-w-0 rounded-[var(--radius-md)] border border-input bg-surface px-2 py-1 text-xs text-foreground"
              >
                <option value="">{membersLoading ? "読み込み中…" : "指名先を選択"}</option>
                {activeCandidates.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {!stageOne && validIds === null && (
          <p className="text-xs text-muted-foreground">
            {ids.length > 1
              ? "複数宛先への送信は未対応です。送信する1名を選択してください。"
              : ids.length === 0
                ? "宛先が未確定です。送信する1名を選択してください。"
                : "宛先が現在の許可された一覧にありません。選択し直してください。"}
          </p>
        )}
        {membersError && onRetryMembers ? (
          <Button variant="ghost" type="button" size="sm" onClick={onRetryMembers}>
            メンバーを再取得
          </Button>
        ) : null}
        {stageOne ? (
          <div className="cv-tools">
            {(
              [
                { label: "添付", Icon: Paperclip },
                { label: "音声入力", Icon: Mic },
              ] as const
            ).map(({ label, Icon }) => (
              <span key={label} title={`${label}：今後対応予定`}>
                <button type="button" disabled aria-label={`${label}：今後対応予定`}>
                  <Icon aria-hidden="true" size={18} strokeWidth={1.75} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </div>

      {stageOne && ids.length > 1 && (
        <p className="text-xs text-muted-foreground">
          複数宛先への送信は未対応です。送信する1名を選択してください。
        </p>
      )}

      {hasZeroEnabledProviders ? (
        <p className="text-xs text-muted-foreground">有効な AI 接続先がないため送信できません。</p>
      ) : null}

      {authBlocked && (
        <p role="alert" className="text-xs">
          認証が停止中のため送信できません。
        </p>
      )}
      {knownPendingThread ? (
        <p
          role="status"
          data-testid={`composer-known-thread-${surfaceId}`}
          className="text-xs text-muted-foreground"
        >
          確定済みスレッド（
          {knownPendingThread.title.trim() || knownPendingThread.threadConversationId}
          ）へ回復・投稿します（新規作成は行いません）。
        </p>
      ) : null}
      {isStorageBlocked && !authBlocked ? (
        <p role="alert" className="text-xs font-medium text-state-failed-foreground">
          端末の送信箱が利用できないため送信を停止しています（入力内容は保持されます）。
        </p>
      ) : null}

      <div className="cv-note-anchor flex items-end gap-2">
        <ReferenceTextArea
          key={JSON.stringify([surfaceId, noteScope?.projectId, noteScope?.revision])}
          conversation={surfaceId}
          onIndex={onNoteIndex}
          readOnly={readOnly}
          scope={
            readOnly || authBlocked || submitting || draft.saveOutcomeUnknown
              ? undefined
              : noteScope
          }
          replaceDraft={(before, after) => controller.replaceDraftText(before, after)}
          aria-label={`${targetLabel}へのメッセージ`}
          data-testid={`composer-input-${surfaceId}`}
          editor={editor}
          rows={stageOne ? 1 : compact ? 2 : 3}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          value={draft.content}
          onChange={(event) =>
            controller.setDraft({
              content: event.target.value,
            })
          }
          placeholder="メッセージを入力"
          className="min-h-[44px] w-full flex-1 resize-y rounded-[var(--radius-md)] border border-input bg-surface px-3 py-2 text-sm leading-[var(--density-message-leading)] text-foreground placeholder:text-muted-foreground"
        />
        <Button
          aria-label={stageOne ? "送信" : undefined}
          type="submit"
          variant="default"
          size="default"
          data-testid={`composer-submit-${surfaceId}`}
          disabled={!canSubmit}
          className="min-h-[var(--size-touch-target-min)] shrink-0"
        >
          {stageOne ? (
            <SendHorizontal aria-hidden="true" size={18} strokeWidth={1.75} />
          ) : submitting ? (
            "保存中…"
          ) : (
            "送信"
          )}
        </Button>
      </div>

      {draft.saveError ? (
        <div
          role="alert"
          data-testid={`composer-save-error-${surfaceId}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-border-strong bg-background px-3 py-2 text-xs text-foreground"
        >
          <span className="font-medium text-state-failed-foreground">
            保存できませんでした：{draft.saveError}
          </span>
          <Button
            variant="outline"
            size="sm"
            type="button"
            disabled={!canSubmit}
            onClick={() => void submitDraft()}
          >
            再試行
          </Button>
        </div>
      ) : null}
    </form>
  );
}

type DraftQuote = NonNullable<ComposerDraftState["quote"]>;

/** Keep only this surface's former preview for the 100ms exit. It is never send input. */
function QuotePreview({
  quote,
  clear,
  locked,
}: {
  quote: ComposerDraftState["quote"] | undefined;
  clear: () => void;
  locked: boolean;
}) {
  const [previous, setPrevious] = useState<DraftQuote | null>(quote ?? null);
  useLayoutEffect(() => {
    if (quote) {
      setPrevious(quote);
      return;
    }
    if (!previous) return;
    const timer = window.setTimeout(() => setPrevious(null), 100);
    return () => window.clearTimeout(timer);
  }, [quote, previous]);
  const visible = quote ?? previous;
  if (!visible) return null;
  return (
    <div
      className="cv-quote-motion"
      data-closing={!quote || undefined}
      aria-hidden={!quote || undefined}
    >
      <div className="cv-quote-clip">
        <div className="cv-quote-preview">
          <span
            className="cv-quote-line"
            style={{ backgroundColor: visible.memberColor ?? "#80868b" }}
          />
          <div className="cv-quote-copy">
            <strong className="cv-quote-heading">↩ {visible.authorName} の発言を引用</strong>
            <span className="cv-quote-excerpt">{visible.excerpt}</span>
          </div>
          <button
            className="cv-quote-clear"
            type="button"
            aria-label="引用を解除"
            disabled={locked || !quote}
            onClick={clear}
          >
            ×
          </button>
        </div>
      </div>
    </div>
  );
}

function RecipientPicker({
  stageOne,
  active,
  ids,
  allSelected,
  preferExplicitSingleRecipient,
  disabled,
  change,
}: {
  stageOne: boolean;
  active: readonly ConversationMember[];
  ids: readonly string[];
  allSelected: boolean;
  preferExplicitSingleRecipient: boolean;
  disabled: boolean;
  change: (next: readonly string[], explicitlyAll?: boolean) => void;
}) {
  const root = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const description = useId();
  useLayoutEffect(() => () => window.clearTimeout(timer.current), []);
  const cancelClose = () => {
    window.clearTimeout(timer.current);
    if (root.current) delete root.current.dataset.closing;
  };
  const open = () => {
    if (!root.current) return;
    cancelClose();
    root.current.open = true;
  };
  const close = (restoreFocus: boolean) => {
    const d = root.current;
    if (!d?.open) return;
    cancelClose();
    d.dataset.closing = "true";
    if (restoreFocus) trigger.current?.focus();
    timer.current = window.setTimeout(() => {
      d.open = false;
      delete d.dataset.closing;
    }, 100);
  };
  const partial = stageOne && ids.length > 0 && !allSelected;
  // The seeded pending recipient is the visible summary, not a separate trigger.
  // Keep its remove button outside summary to avoid nested interactive controls.
  const inlineSingle = preferExplicitSingleRecipient && partial && ids.length === 1;
  const singleMember = active.find((m) => m.id === ids[0]);
  const singleName = singleMember?.name ?? "選択不可";
  return (
    <div className="cv-recipient-picker">
      {partial && !inlineSingle && (
        <div className="cv-recipient-chips">
          {ids.slice(0, 4).map((id, i) => {
            const member = active.find((m) => m.id === id);
            const name = member?.name ?? "選択不可";
            return (
              <span
                className="cv-recipient cv-name-chip cv-chip-item"
                data-wide={i >= 2 || undefined}
                data-cv-chip-wide={i >= 2 || undefined}
                key={id}
              >
                <button
                  className="cv-chip-action"
                  type="button"
                  aria-label={`${name}の宛先選択を開く`}
                  onClick={() => {
                    open();
                    trigger.current?.focus();
                  }}
                >
                  <span className="cv-initial" aria-hidden="true">
                    {member ? Array.from(name)[0] : "?"}
                  </span>
                  <span className="cv-chip-text">{name}</span>
                </button>
                <button
                  className="cv-chip-action"
                  type="button"
                  aria-label={`${name}を宛先から外す`}
                  disabled={disabled}
                  onClick={() => {
                    trigger.current?.focus();
                    change(ids.filter((v) => v !== id));
                  }}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}
      <details
        ref={root}
        className="cv-picker"
        onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
            close(false);
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented || event.nativeEvent.isComposing) return;
          const d = event.currentTarget;
          if (event.key === "Tab" && d.dataset.closing) {
            // Skip controls disappearing during the exit; retain native tab order.
            cancelClose();
            d.open = false;
            return;
          }
          if (event.key === "Escape" && d.open) {
            event.preventDefault();
            event.stopPropagation();
            close(true);
            return;
          }
          if (
            event.key === "Enter" &&
            event.target instanceof HTMLInputElement &&
            event.target.type === "checkbox"
          ) {
            event.preventDefault();
            event.target.click();
            return;
          }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          open();
          const options = Array.from(
            d.querySelectorAll<HTMLElement>("fieldset button:enabled, fieldset input:enabled"),
          );
          if (!options.length) return;
          const at = options.indexOf(document.activeElement as HTMLElement);
          const next = event.key === "ArrowDown" ? at + 1 : at < 0 ? options.length - 1 : at - 1;
          options[(next + options.length) % options.length]?.focus();
        }}
      >
        {/* biome-ignore lint/a11y/noStaticElementInteractions: summary は details の開閉トリガーで仕様上の対話的要素。開閉を制御都合で onClick で横取りしているが、キーボードの開閉は summary 本来の挙動が担い、Escape・矢印は親 details 側で処理するため */}
        <summary
          ref={trigger}
          aria-label="宛先の選択"
          onClick={(event) => {
            event.preventDefault();
            if (root.current?.open && !root.current.dataset.closing) close(true);
            else open();
          }}
        >
          {inlineSingle ? (
            <span className="cv-recipient cv-name-chip">
              <span className="cv-initial" aria-hidden="true">
                {singleMember ? Array.from(singleName)[0] : "?"}
              </span>
              <span className="cv-chip-text">{singleName}</span>
              <span className="cv-caret" aria-hidden="true">
                ▾
              </span>
            </span>
          ) : partial ? (
            <>
              {ids.length > 2 && (
                <span className="cv-recipient cv-more-small">+{ids.length - 2}</span>
              )}
              {ids.length > 4 && (
                <span className="cv-recipient cv-more-wide">+{ids.length - 4}</span>
              )}
              <span className="cv-caret" aria-hidden="true">
                ▾
              </span>
            </>
          ) : stageOne || ids.length === 0 ? (
            <span className="cv-recipient">
              宛先：全員{" "}
              <span className="cv-caret" aria-hidden="true">
                ▾
              </span>
            </span>
          ) : (
            ids.map((id) => (
              <span key={id} className="cv-recipient">
                宛先：{active.find((m) => m.id === id)?.name ?? "選択不可"} ▾
              </span>
            ))
          )}
        </summary>
        <fieldset className="cv-picker-panel" disabled={disabled}>
          <legend>送信する相手を選択</legend>
          <button
            type="button"
            className="cv-everyone"
            aria-label="宛先：全員 ▾"
            aria-describedby={description}
            onClick={() => {
              change(
                active.map((m) => m.id),
                true,
              );
              close(true);
            }}
          >
            <Users size={16} aria-hidden="true" />
            <span>
              全員
              <small className="cv-everyone-description" id={description}>
                メンバー全員へ送信
              </small>
            </span>
          </button>
          <button type="button" onClick={() => change([])}>
            選択解除
          </button>
          {active.map((m) => (
            <label key={m.id}>
              <input
                type="checkbox"
                checked={ids.includes(m.id)}
                onChange={(event) =>
                  change(event.target.checked ? [...ids, m.id] : ids.filter((id) => id !== m.id))
                }
              />
              {m.name}
            </label>
          ))}
        </fieldset>
      </details>
      {inlineSingle && (
        <button
          className="cv-chip-action cv-single-chip-remove"
          type="button"
          aria-label={`${singleName}を宛先から外す`}
          disabled={disabled}
          onClick={() => {
            trigger.current?.focus();
            change(ids.filter((v) => v !== ids[0]));
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

/** Main's recovery transaction is retained for existing pending sessions only. */
function LegacyPendingComposer({
  pendingThread,
  targetLabel,
  candidateMembers,
  membersLoading = false,
  membersError = null,
  onRetryMembers,
  isArchived,
  hasZeroEnabledProviders,
  compact = false,
  stageOne = false,
  thread = false,
  onEnqueued,
}: LegacyPendingComposerProps & { pendingThread: PendingThreadTarget }) {
  const engine = useOutboxEngine();
  const outboxSnapshot = useOutboxSnapshot();
  const pendingParentId = pendingThread.parentConversationId;
  const pendingRootId = pendingThread.rootMessageId;
  const pendingKey = JSON.stringify([pendingParentId, pendingRootId]);
  const domId = `pending-${pendingRootId}`;
  const subscribeDraft = (notify: () => void) => {
    const draft = conversationSessionStore.subscribePendingThreadDraft(
      pendingParentId,
      pendingRootId,
      notify,
    );
    const view = conversationSessionStore.subscribeView(pendingParentId, notify);
    return () => {
      draft();
      view();
    };
  };
  const submitting = useSyncExternalStore(subscribeDraft, () =>
    conversationSessionStore.isPendingThreadSubmitting(pendingParentId, pendingRootId),
  );
  const generation = useRef(0);
  const boundKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    boundKey.current = pendingKey;
    generation.current++;
    return () => {
      if (boundKey.current === pendingKey) {
        boundKey.current = null;
        generation.current++;
      }
    };
  }, [pendingKey]);

  const draft = useSyncExternalStore(subscribeDraft, () =>
    conversationSessionStore.getPendingThreadDraft(pendingParentId, pendingRootId),
  );
  const knownPendingThread = useSyncExternalStore(
    (notify) =>
      pendingParentId !== null && pendingRootId !== null
        ? (() => {
            const unsubDraft = conversationSessionStore.subscribePendingThreadDraft(
              pendingParentId,
              pendingRootId,
              notify,
            );
            const unsubView = conversationSessionStore.subscribeView(pendingParentId, notify);
            return () => {
              unsubDraft();
              unsubView();
            };
          })()
        : () => {},
    () => {
      if (pendingParentId === null || pendingRootId === null) {
        return null;
      }
      const entry =
        conversationSessionStore.getViewState(pendingParentId).expandedThreads[pendingRootId];
      if (entry?.threadConversationId !== null) return null;
      return conversationSessionStore.getKnownThreadForPendingSession(
        pendingParentId,
        pendingRootId,
        entry.pendingSessionId,
      );
    },
  );
  const updateDraft = (
    patch: Partial<ComposerDraftState> | ((prev: ComposerDraftState) => ComposerDraftState),
  ) => {
    conversationSessionStore.setPendingThreadDraft(pendingParentId, pendingRootId, patch);
  };
  const gate = useRef<{
    conversationId: string | null;
    pendingKey: string | null;
    candidateMembers: readonly ConversationMember[];
    blocked: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    gate.current = {
      conversationId: null,
      pendingKey,
      candidateMembers,
      blocked: isArchived || membersLoading || !!membersError || hasZeroEnabledProviders,
    };
    return () => {
      gate.current = null;
    };
  }, [
    pendingKey,
    candidateMembers,
    isArchived,
    membersLoading,
    membersError,
    hasZeroEnabledProviders,
  ]);
  const composing = useRef(false);

  const activeCandidates = candidateMembers.filter((m) => !m.is_archived);
  const ids = selectedRecipientIds(draft);
  const validIds = explicitRecipients(ids, activeCandidates);
  const isStorageBlocked = storageBlocked(outboxSnapshot);
  const hasPendingSession = () =>
    pendingParentId !== null &&
    pendingRootId !== null &&
    conversationSessionStore.getViewState(pendingParentId).expandedThreads[pendingRootId]
      ?.threadConversationId === null;
  const canSubmit =
    hasPendingSession() &&
    !isArchived &&
    !submitting &&
    !membersLoading &&
    !membersError &&
    !hasZeroEnabledProviders &&
    !isStorageBlocked &&
    !draft.saveOutcomeUnknown &&
    !conversationSessionStore.pendingCreateUnknown(pendingParentId, pendingRootId) &&
    draft.content.trim().length > 0 &&
    validIds !== null;

  const submitDraft = async () => {
    const latest = conversationSessionStore.getPendingThreadDraft(pendingParentId, pendingRootId);
    const entry =
      conversationSessionStore.getViewState(pendingParentId).expandedThreads[pendingRootId];
    if (
      !canSubmit ||
      latest !== draft ||
      entry?.threadConversationId !== null ||
      !entry.pendingSessionId
    )
      return;
    const g = generation.current;
    const auth = engine.getSnapshot().meta?.auth_generation;
    const canSave = () => {
      const snap = engine.getSnapshot();
      return (
        !composing.current &&
        !storageBlocked(snap) &&
        snap.meta?.logged_out !== true &&
        snap.meta?.auth_generation === auth
      );
    };
    const current = () => generation.current === g && boundKey.current === pendingKey;
    await conversationSessionStore.submitPending(
      pendingParentId,
      pendingRootId,
      entry.pendingSessionId,
      {
        current,
        eligible: (real) => {
          const active = gate.current;
          return (
            current() &&
            !!active &&
            !active.blocked &&
            active.pendingKey === pendingKey &&
            canSave() &&
            !real?.isArchived &&
            explicitRecipients(selectedRecipientIds(latest), active.candidateMembers) !== null
          );
        },
        canSave,
        create: async () => {
          const result = await pendingThread.onCreateThread();
          if (!result.ok)
            throw Object.assign(new Error(result.message), { outcome: result.outcome });
          return result;
        },
        refused: (error) => {
          if (
            typeof error === "object" &&
            error !== null &&
            "outcome" in error &&
            error.outcome === "refused" &&
            "message" in error &&
            typeof error.message === "string"
          )
            return error.message;
          return null;
        },
        enqueue: (id, content, member, quoteMessageId) =>
          engine.enqueue({
            conversation_id: id,
            content_md: content,
            recipients: [{ member_id: member }],
            ...(quoteMessageId === undefined ? {} : { quote_message_id: quoteMessageId }),
          }),
        complete: () => {
          // submitPending clears only the acknowledged quote at the store.
          if (current()) onEnqueued?.();
        },
      },
    );
  };

  // This is a compatibility surface for already-recorded main-side recovery sessions,
  // not the entry point for newly opened threads. Never treat domId as an API ID.
  const controller: SurfaceController = {
    subscribe: subscribeDraft,
    getDraft: () => conversationSessionStore.getPendingThreadDraft(pendingParentId, pendingRootId),
    isSubmitting: () =>
      conversationSessionStore.isPendingThreadSubmitting(pendingParentId, pendingRootId),
    isReadOnly: () =>
      !hasPendingSession() ||
      conversationSessionStore.pendingCreateUnknown(pendingParentId, pendingRootId) ||
      conversationSessionStore.getPendingThreadDraft(pendingParentId, pendingRootId)
        .saveOutcomeUnknown === true,
    setDraft: updateDraft,
    // The recovery record does not by itself grant a new note scope.
    replaceDraftText: () => false,
    submit: submitDraft,
  };
  const pendingEntry =
    conversationSessionStore.getViewState(pendingParentId).expandedThreads[pendingRootId];
  return (
    <ComposerSurface
      controller={controller}
      compositionRef={composing}
      surfaceId={domId}
      knownPendingThread={knownPendingThread}
      preferExplicitSingleRecipient
      recipientIntentScope={JSON.stringify([
        pendingParentId,
        pendingRootId,
        pendingEntry?.threadConversationId === null ? pendingEntry.pendingSessionId : null,
      ])}
      targetLabel={targetLabel}
      candidateMembers={candidateMembers}
      membersLoading={membersLoading}
      membersError={membersError}
      onRetryMembers={onRetryMembers}
      isArchived={isArchived}
      hasZeroEnabledProviders={hasZeroEnabledProviders}
      compact={compact}
      stageOne={stageOne}
      thread={thread}
    />
  );
}
