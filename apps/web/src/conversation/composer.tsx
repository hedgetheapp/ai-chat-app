import { Mic, Paperclip, SendHorizontal } from "lucide-react";
import { type FormEvent, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "../components/ui/button";
import { useOutboxEngine, useOutboxSnapshot } from "../frame";
import { conversationSessionStore, selectedRecipientIds } from "./store";
import type { NoteIndex } from "../documents/note-index";
import { ReferenceTextArea } from "./reference-textarea";
import type { NoteScope } from "../documents/note-reference";
import type { ConversationMember } from "./types";

/** The existing outbox supports exactly one explicit recipient, not a fan-out. */
export function explicitRecipients(
  ids: readonly string[],
  members: readonly ConversationMember[],
): readonly [string] | null {
  const memberId = ids.length === 1 ? ids[0] : undefined;
  if (!memberId || members.filter((m) => m.id === memberId && !m.is_archived).length !== 1) {
    return null;
  }
  return [memberId];
}

export function storageBlocked(snapshot: ReturnType<typeof useOutboxSnapshot>) {
  return (
    snapshot.readOnly ||
    snapshot.lockStatus === "unavailable" ||
    snapshot.storageStatus !== "ready" ||
    snapshot.meta?.auth_paused === true
  );
}

export interface ConversationComposerProps {
  readonly conversationId: string;
  readonly targetLabel: string;
  readonly noteScope?: NoteScope;
  readonly onNoteIndex?: (value:NoteIndex)=>void;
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
export function ConversationComposer({
  conversationId,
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
  onEnqueued,
}: ConversationComposerProps) {
  const engine = useOutboxEngine();
  const outboxSnapshot = useOutboxSnapshot();
  const submitting = useSyncExternalStore(
    (notify) => conversationSessionStore.subscribeView(conversationId, notify),
    () => conversationSessionStore.isSubmitting(conversationId),
  );
  const generation = useRef(0);
  useLayoutEffect(() => {
    void conversationId;
    generation.current++;
    return () => {
      generation.current++;
    };
  }, [conversationId]);

  const viewState = useSyncExternalStore(
    (onStoreChange) => conversationSessionStore.subscribeView(conversationId, onStoreChange),
    () => conversationSessionStore.getViewState(conversationId),
  );
  const draft = viewState.composerDraft;
  const gate = useRef<{
    conversationId: string;
    candidateMembers: readonly ConversationMember[];
    blocked: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    gate.current = {
      conversationId,
      candidateMembers,
      blocked: isArchived || membersLoading || !!membersError || hasZeroEnabledProviders,
    };
    return () => {
      gate.current = null;
    };
  }, [
    conversationId,
    candidateMembers,
    isArchived,
    membersLoading,
    membersError,
    hasZeroEnabledProviders,
  ]);
  const editor = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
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
  const ids = selectedRecipientIds(draft);
  const selectedMember =
    ids.length === 1 ? (activeCandidates.find((m) => m.id === ids[0]) ?? null) : null;
  // Presentation only: a stale or empty selection is never labelled "all".
  const allSelected =
    stageOne && !membersLoading && !membersError &&
    activeCandidates.length > 0 && ids.length === activeCandidates.length &&
    activeCandidates.every((m) => ids.includes(m.id)) &&
    ids.every((id) => activeCandidates.some((m) => m.id === id));
  const multiPicker = stageOne || ids.length > 1;
  const validIds = explicitRecipients(ids, activeCandidates);
  const changeIds = (next: readonly string[]) =>
    conversationSessionStore.setComposerDraft(conversationId, {
      recipientMemberIds: next,
    });

  if (isArchived) {
    return (
      <div
        data-testid={`conversation-readonly-${conversationId}`}
        className="shrink-0 border-t border-border bg-background px-4 py-3 text-sm text-muted-foreground"
      >
        閲覧専用。新規投稿とスレッド分岐はできません
      </div>
    );
  }

  const isStorageBlocked = storageBlocked(outboxSnapshot);
  const authBlocked = outboxSnapshot.meta?.auth_paused === true;

  const canSubmit =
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
    const latest = conversationSessionStore.getViewState(conversationId).composerDraft;
    if (
      !canSubmit ||
      latest !== draft ||
      !current ||
      current.conversationId !== conversationId ||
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
    const capturedConversationId = conversationId;
    const capturedContent = latest.content;

    const release = conversationSessionStore.beginSend(capturedConversationId);
    if (!release) return;
    try {
      // beginSend can synchronously notify a writer. Check the current gate again.
      const acquired = gate.current;
      if (
        generation.current !== submittingGeneration ||
        !acquired ||
        acquired.blocked ||
        acquired.conversationId !== capturedConversationId ||
        composing.current ||
        conversationSessionStore.getViewState(capturedConversationId).composerDraft !== latest ||
        storageBlocked(engine.getSnapshot()) ||
        explicitRecipients(selectedRecipientIds(latest), acquired.candidateMembers)?.[0] !==
          memberId
      )
        return;
      const result = await engine.enqueue({
        conversation_id: capturedConversationId,
        content_md: capturedContent,
        recipients: capturedRecipients,
      });

      if (result.ok) {
        // 保存した入力だけをクリアし、保存後に書き足された入力は消さない（判断5）
        conversationSessionStore.setComposerDraft(capturedConversationId, (prev) => {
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
        conversationSessionStore.setComposerDraft(capturedConversationId, {
          saveError: result.message || "送信箱への保存に失敗しました",
        });
      }
    } catch {
      conversationSessionStore.setComposerDraft(capturedConversationId, {
        saveError: "送信箱への保存結果が未確認です。既存の送信箱記録を確認するまで再送しません。",
        saveOutcomeUnknown: true,
      });
    } finally {
      release();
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
      data-testid={`conversation-composer-${conversationId}`}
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
                      {allSelected ? "宛先：全員" : "宛先を選択"} <span className="cv-caret" aria-hidden="true">▾</span>
                    </span>
                  ) : (
                    <>
                      {ids.slice(0, 4).map((id, i) => {
                        const member = activeCandidates.find((m) => m.id === id);
                        const name = member?.name ?? "選択不可";
                        return (
                          <span className="cv-recipient cv-name-chip" data-wide={i >= 2 || undefined} key={id}>
                            <span className="cv-initial" aria-hidden="true">{member ? Array.from(name)[0] : "?"}</span>
                            <span className="cv-chip-text">{name}</span>
                          </span>
                        );
                      })}
                      {ids.length > 2 && <span className="cv-recipient cv-more-small">+{ids.length - 2}</span>}
                      {ids.length > 4 && <span className="cv-recipient cv-more-wide">+{ids.length - 4}</span>}
                      <span className="cv-caret" aria-hidden="true">▾</span>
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
              <fieldset disabled={membersLoading || submitting || !!membersError}>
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
                data-testid={`composer-recipient-${conversationId}`}
                value={selectedMember ? selectedMember.id : ""}
                disabled={membersLoading || submitting || !!membersError}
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
            {([{ label: "添付", Icon: Paperclip }, { label: "音声入力", Icon: Mic }] as const).map(({ label, Icon }) => (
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
      {isStorageBlocked && !authBlocked ? (
        <p role="alert" className="text-xs font-medium text-state-failed-foreground">
          端末の送信箱が利用できないため送信を停止しています（入力内容は保持されます）。
        </p>
      ) : null}

      <div className="cv-note-anchor flex items-end gap-2">
        <ReferenceTextArea
          key={JSON.stringify([conversationId,noteScope?.projectId,noteScope?.revision])}
          conversation={conversationId}
          onIndex={onNoteIndex}
          scope={authBlocked || submitting || draft.saveOutcomeUnknown ? undefined : noteScope}
          replaceDraft={(before,after)=>{
            if (engine.getSnapshot().meta?.auth_paused || conversationSessionStore.isSubmitting(conversationId)) return false;
            const latest=conversationSessionStore.getViewState(conversationId).composerDraft;
            if (latest.content!==before || latest.saveOutcomeUnknown || !gate.current || gate.current.conversationId!==conversationId) return false;
            conversationSessionStore.setComposerDraft(conversationId,{content:after});
            return true;
          }}
          aria-label={`${targetLabel}へのメッセージ`}
          data-testid={`composer-input-${conversationId}`}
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
            conversationSessionStore.setComposerDraft(conversationId, {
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
          data-testid={`composer-submit-${conversationId}`}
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
          data-testid={`composer-save-error-${conversationId}`}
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
