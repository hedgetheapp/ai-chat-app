import { Mic, Paperclip, SendHorizontal } from "lucide-react";
import { type FormEvent, useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "../components/ui/button";
import type { NoteIndex } from "../documents/note-index";
import type { NoteScope } from "../documents/note-reference";
import { useOutboxEngine, useOutboxSnapshot } from "../frame";
import {
  type ComposerController,
  explicitRecipients,
  storageBlocked,
  useConversationComposerController,
} from "./composer-controller";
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
  | { readonly ok: false; readonly message: string };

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
};

export function ComposerSurface({
  controller,
  surfaceId,
  compositionRef,
  knownPendingThread,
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
  const selectedMember =
    ids.length === 1 ? (activeCandidates.find((m) => m.id === ids[0]) ?? null) : null;
  // Presentation only: a stale or empty selection is never labelled "all".
  const allSelected =
    stageOne &&
    !membersLoading &&
    !membersError &&
    activeCandidates.length > 0 &&
    ids.length === activeCandidates.length &&
    activeCandidates.every((m) => ids.includes(m.id)) &&
    ids.every((id) => activeCandidates.some((m) => m.id === id));
  const multiPicker = stageOne || ids.length > 1;
  const validIds = explicitRecipients(ids, activeCandidates);
  const changeIds = (next: readonly string[]) =>
    controller.setDraft({
      recipientMemberIds: next,
    });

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
      data-testid={`conversation-composer-${surfaceId}`}
      className={
        compact
          ? "shrink-0 space-y-2 border-t border-border bg-surface p-3"
          : "shrink-0 space-y-2 border-t border-border bg-surface px-4 py-3"
      }
    >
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
            <details className="cv-picker">
              <summary aria-label="宛先の選択">
                {stageOne ? (
                  allSelected || ids.length === 0 ? (
                    <span className="cv-recipient">
                      {allSelected ? "宛先：全員" : "宛先を選択"}{" "}
                      <span className="cv-caret" aria-hidden="true">
                        ▾
                      </span>
                    </span>
                  ) : (
                    <>
                      {ids.slice(0, 4).map((id, i) => {
                        const member = activeCandidates.find((m) => m.id === id);
                        const name = member?.name ?? "選択不可";
                        return (
                          <span
                            className="cv-recipient cv-name-chip"
                            data-wide={i >= 2 || undefined}
                            key={id}
                          >
                            <span className="cv-initial" aria-hidden="true">
                              {member ? Array.from(name)[0] : "?"}
                            </span>
                            <span className="cv-chip-text">{name}</span>
                          </span>
                        );
                      })}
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
                  )
                ) : ids.length === 0 ? (
                  <span className="cv-recipient">宛先：全員 ▾</span>
                ) : (
                  ids.map((id) => (
                    <span key={id} className="cv-recipient">
                      宛先：{activeCandidates.find((m) => m.id === id)?.name ?? "選択不可"} ▾
                    </span>
                  ))
                )}
              </summary>
              <fieldset disabled={readOnly || membersLoading || submitting || !!membersError}>
                <legend>送信する相手を選択</legend>
                <button type="button" onClick={() => changeIds(activeCandidates.map((m) => m.id))}>
                  宛先：全員 ▾
                </button>
                <button type="button" onClick={() => changeIds([])}>
                  選択解除
                </button>
                {activeCandidates.map((m) => (
                  <label key={m.id}>
                    <input
                      type="checkbox"
                      checked={ids.includes(m.id)}
                      onChange={(event) =>
                        changeIds(
                          event.target.checked ? [...ids, m.id] : ids.filter((id) => id !== m.id),
                        )
                      }
                    />
                    {m.name}
                  </label>
                ))}
              </fieldset>
            </details>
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
    draft.content.trim().length > 0 &&
    validIds !== null;

  const submitDraft = async () => {
    // Re-check the committed current view and latest engine state, not a cached button.
    const current = gate.current;
    const latest = conversationSessionStore.getPendingThreadDraft(pendingParentId, pendingRootId);
    if (
      !canSubmit ||
      !latest ||
      latest !== draft ||
      !current ||
      current.conversationId !== null ||
      current.pendingKey !== pendingKey ||
      current.blocked ||
      latest.saveOutcomeUnknown ||
      storageBlocked(engine.getSnapshot()) ||
      composing.current ||
      !latest.content.trim()
    )
      return;
    const selection = explicitRecipients(selectedRecipientIds(latest), current.candidateMembers);
    if (selection === null) return;
    const [memberId] = selection;
    const capturedRecipients: readonly [{ readonly member_id: string }] = [{ member_id: memberId }];
    const submittingGeneration = generation.current;
    const capturedContent = latest.content;

    let releasePending: (() => void) | null = null;
    let releaseReal: (() => void) | null = null;
    let targetConversationId: string;
    try {
      releasePending = conversationSessionStore.beginPendingThreadSend(
        pendingParentId,
        pendingRootId,
      );
      if (!releasePending) return;
      // beginPendingThreadSend can synchronously notify a writer. Check the current gate again.
      const initialEntry =
        conversationSessionStore.getViewState(pendingParentId).expandedThreads[pendingRootId];
      const acquired = gate.current;
      const recordRecovery = (
        threadInfo: {
          readonly threadConversationId: string;
          readonly title: string;
          readonly isArchived: boolean;
        } | null,
        reason: string,
        sessionId: string,
        preservedThreadDraft = false,
      ) =>
        conversationSessionStore.recordPendingSendRecovery(
          {
            generation: submittingGeneration,
            parentConversationId: pendingParentId,
            rootMessageId: pendingRootId,
            pendingSessionId: sessionId,
            threadConversationId: threadInfo?.threadConversationId ?? null,
            threadTitle: threadInfo?.title ?? null,
            threadIsArchived: threadInfo?.isArchived ?? false,
            content: capturedContent,
            recipientMemberIds: [memberId],
            reason,
          },
          preservedThreadDraft ? { preservedThreadDraft: true } : undefined,
        );
      if (
        generation.current !== submittingGeneration ||
        initialEntry?.threadConversationId !== null
      ) {
        recordRecovery(
          null,
          "送信前に編集状態が変わったため内容を保持しました。",
          initialEntry?.threadConversationId === null ? (initialEntry.pendingSessionId ?? "") : "",
        );
        return;
      }
      const submittingPendingSessionId = initialEntry.pendingSessionId ?? "";
      const stillPending = () => {
        const entry =
          conversationSessionStore.getViewState(pendingParentId).expandedThreads[pendingRootId];
        return (
          generation.current === submittingGeneration &&
          entry?.threadConversationId === null &&
          entry.pendingSessionId === submittingPendingSessionId
        );
      };
      if (
        !acquired ||
        acquired.blocked ||
        acquired.conversationId !== null ||
        acquired.pendingKey !== pendingKey ||
        composing.current ||
        conversationSessionStore.getPendingThreadDraft(pendingParentId, pendingRootId) !== latest ||
        storageBlocked(engine.getSnapshot()) ||
        explicitRecipients(selectedRecipientIds(latest), acquired.candidateMembers)?.[0] !==
          memberId
      ) {
        if (!stillPending()) {
          recordRecovery(
            null,
            "送信前に編集状態が変わったため内容を保持しました。",
            submittingPendingSessionId,
          );
        }
        return;
      }
      const knownThread = conversationSessionStore.getKnownThreadForPendingSession(
        pendingParentId,
        pendingRootId,
        submittingPendingSessionId,
      );
      let created: PendingThreadCreateResult;
      if (knownThread) {
        created = {
          ok: true,
          threadConversationId: knownThread.threadConversationId,
          title: knownThread.title,
          isArchived: knownThread.isArchived,
        };
      } else {
        try {
          created = await pendingThread.onCreateThread();
        } catch {
          if (stillPending()) {
            conversationSessionStore.setPendingThreadDraft(pendingParentId, pendingRootId, {
              saveError: "スレッドを開けませんでした",
            });
          } else {
            recordRecovery(
              null,
              "スレッド作成に失敗し、編集状態も変わったため内容を保持しました。",
              submittingPendingSessionId,
            );
          }
          return;
        }
      }
      if (!created.ok) {
        const msg = created.message || "スレッドを開けませんでした";
        if (stillPending()) {
          conversationSessionStore.setPendingThreadDraft(pendingParentId, pendingRootId, {
            saveError: msg,
          });
        } else {
          recordRecovery(
            null,
            `${msg}（編集状態が変わったため内容を保持しました）`,
            submittingPendingSessionId,
          );
        }
        return;
      }
      targetConversationId = created.threadConversationId;
      conversationSessionStore.bindConfirmedThreadToPendingSession(
        pendingParentId,
        pendingRootId,
        submittingPendingSessionId,
        {
          threadConversationId: created.threadConversationId,
          title: created.title,
          isArchived: created.isArchived,
        },
      );
      if (!stillPending()) {
        // 作成待ち中に編集面が閉じられた／開き直された場合、新しい編集面は昇格させない。
        // 実スレッドが空・未ロックなら従来どおり退避しつつ、操作単位の回復レコードへ必ず保持する。
        const staleMsg =
          "送信前に編集状態が変わったため自動送信を停止しました。内容を確認して再送してください。";
        const preserved = conversationSessionStore.preservePendingDraftForRecovery(
          targetConversationId,
          capturedContent,
          [memberId],
          staleMsg,
        );
        recordRecovery(created, staleMsg, submittingPendingSessionId, preserved);
        return;
      }
      const latestPendingDraft = conversationSessionStore.getPendingThreadDraft(
        pendingParentId,
        pendingRootId,
      );
      const prePromoteGate = gate.current;
      if (
        !prePromoteGate ||
        prePromoteGate.blocked ||
        prePromoteGate.conversationId !== null ||
        prePromoteGate.pendingKey !== pendingKey ||
        composing.current ||
        latestPendingDraft !== latest ||
        latestPendingDraft.saveOutcomeUnknown ||
        storageBlocked(engine.getSnapshot()) ||
        explicitRecipients(
          selectedRecipientIds(latestPendingDraft),
          prePromoteGate.candidateMembers,
        )?.[0] !== memberId
      ) {
        const msg = "送信条件を満たさないため送信を停止しています";
        const rec = recordRecovery(created, msg, submittingPendingSessionId);
        if (stillPending() && !latestPendingDraft.saveOutcomeUnknown) {
          conversationSessionStore.bindRecoveryPendingDraft(rec.id, latest);
        }
        return;
      }
      releaseReal = conversationSessionStore.beginSend(targetConversationId);
      if (!releaseReal) {
        const msg = "このスレッドは別の表示で送信中です。完了後に確認して再送してください。";
        const rec = recordRecovery(created, msg, submittingPendingSessionId);
        if (stillPending()) {
          conversationSessionStore.bindRecoveryPendingDraft(rec.id, latest);
        }
        return;
      }
      const promoteResult = conversationSessionStore.promotePendingThreadDraft(
        pendingParentId,
        pendingRootId,
        targetConversationId,
        submittingPendingSessionId,
      );
      if (!promoteResult.ok) {
        if (promoteResult.reason === "stale_session") {
          releaseReal();
          releaseReal = null;
          const staleMsg =
            "送信前に編集状態が変わったため自動送信を停止しました。内容を確認して再送してください。";
          const preserved = conversationSessionStore.preservePendingDraftForRecovery(
            targetConversationId,
            capturedContent,
            [memberId],
            staleMsg,
          );
          recordRecovery(created, staleMsg, submittingPendingSessionId, preserved);
          return;
        }
        const msg =
          promoteResult.reason === "save_outcome_unknown"
            ? "既存スレッドの送信結果が未確認のため自動統合を停止しました。既存スレッドを確認してください。"
            : "既存スレッドに未送信の下書きがあるため自動統合を停止しました。既存スレッドを確認して再送してください。";
        const rec = recordRecovery(created, msg, submittingPendingSessionId);
        if (stillPending()) {
          conversationSessionStore.bindRecoveryPendingDraft(rec.id, latest);
        }
        return;
      }
      conversationSessionStore.expandThread(pendingParentId, {
        verifiedParent: true,
        threadConversationId: targetConversationId,
        rootMessageId: pendingRootId,
        title: created.title,
        isArchived: created.isArchived,
      });
      if (created.isArchived) {
        conversationSessionStore.setComposerDraft(targetConversationId, {
          saveError: "アーカイブ済みのため送信できません",
        });
        return;
      }
      const postCreateGate = gate.current;
      const promotedDraft =
        conversationSessionStore.getViewState(targetConversationId).composerDraft;
      if (
        composing.current ||
        promotedDraft.saveOutcomeUnknown ||
        storageBlocked(engine.getSnapshot()) ||
        (postCreateGate &&
          (postCreateGate.blocked ||
            explicitRecipients(
              selectedRecipientIds(promotedDraft),
              postCreateGate.candidateMembers,
            )?.[0] !== memberId))
      ) {
        if (!promotedDraft.saveOutcomeUnknown) {
          conversationSessionStore.setComposerDraft(targetConversationId, {
            saveError: "送信条件を満たさないため送信を停止しています",
          });
        }
        return;
      }

      try {
        const result = await engine.enqueue({
          conversation_id: targetConversationId,
          content_md: capturedContent,
          recipients: capturedRecipients,
        });

        if (result.ok) {
          // 保存した入力だけをクリアし、保存後に書き足された入力は消さない（判断5）
          conversationSessionStore.setComposerDraft(targetConversationId, (prev) => {
            const previousIds = selectedRecipientIds(prev);
            if (previousIds.length !== 1 || previousIds[0] !== memberId) return prev;
            let remaining = "";
            if (prev.content === capturedContent) {
              remaining = "";
            } else if (prev.content.startsWith(capturedContent)) {
              remaining = prev.content.slice(capturedContent.length);
            } else {
              remaining = prev.content;
            }
            return {
              ...prev,
              content: remaining,
              saveError: null,
            };
          });
          if (submittingGeneration === generation.current) onEnqueued?.();
        } else {
          // 保存失敗：元の会話のコンポーザに本文・宛先を残し直下に理由を表示（判断5）
          conversationSessionStore.setComposerDraft(targetConversationId, {
            saveError: result.message || "送信箱への保存に失敗しました",
          });
        }
      } catch {
        conversationSessionStore.setComposerDraft(targetConversationId, {
          saveError: "送信箱への保存結果が未確認です。既存の送信箱記録を確認するまで再送しません。",
          saveOutcomeUnknown: true,
        });
      }
    } finally {
      releaseReal?.();
      releasePending?.();
    }
  };

  // This is a compatibility surface for already-recorded main-side recovery sessions,
  // not the entry point for newly opened threads. Never treat domId as an API ID.
  const controller: SurfaceController = {
    subscribe: subscribeDraft,
    getDraft: () => conversationSessionStore.getPendingThreadDraft(pendingParentId, pendingRootId),
    isSubmitting: () =>
      conversationSessionStore.isPendingThreadSubmitting(pendingParentId, pendingRootId),
    isReadOnly: () => !hasPendingSession(),
    setDraft: updateDraft,
    // The recovery record does not by itself grant a new note scope.
    replaceDraftText: () => false,
    submit: submitDraft,
  };
  return (
    <ComposerSurface
      controller={controller}
      compositionRef={composing}
      surfaceId={domId}
      knownPendingThread={knownPendingThread}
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
