import { type FormEvent, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "../components/ui/button";
import { useOutboxEngine, useOutboxSnapshot } from "../frame";
import { conversationSessionStore } from "./store";
import type { ConversationMember } from "./types";

export interface ConversationComposerProps {
  readonly conversationId: string;
  readonly targetLabel: string;
  readonly candidateMembers: readonly ConversationMember[];
  readonly membersLoading?: boolean;
  readonly membersError?: string | null;
  readonly onRetryMembers?: () => void;
  readonly isArchived: boolean;
  readonly hasZeroEnabledProviders: boolean;
  readonly compact?: boolean;
  readonly stageOne?: boolean;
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
  const editor = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  useLayoutEffect(() => {
    const node = editor.current;
    if (!node || !stageOne || isArchived) return;
    const content = draft.content;
    const resize = () => {
      if (node.value !== content) return;
      node.style.height = "auto";
      node.style.height = `${Math.max(30, Math.min(node.scrollHeight, 120))}px`;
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
  const selectedMember = activeCandidates.find((m) => m.id === draft.recipientMemberId) ?? null;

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

  const isStorageBlocked =
    outboxSnapshot.readOnly ||
    outboxSnapshot.lockStatus === "unavailable" ||
    outboxSnapshot.storageStatus !== "ready";

  const canSubmit =
    !submitting &&
    !membersLoading &&
    !membersError &&
    !hasZeroEnabledProviders &&
    !isStorageBlocked &&
    draft.content.trim().length > 0 &&
    selectedMember !== null;

  const submitDraft = async () => {
    if (!canSubmit || conversationSessionStore.getViewState(conversationId).composerDraft !== draft)
      return;
    const submittingGeneration = generation.current;
    const capturedConversationId = conversationId;
    const capturedContent = draft.content;
    const capturedRecipientId = selectedMember?.id ?? "";

    if (
      !capturedContent.trim() ||
      !capturedRecipientId ||
      hasZeroEnabledProviders ||
      isStorageBlocked
    ) {
      return;
    }

    const release = conversationSessionStore.beginSend(capturedConversationId);
    if (!release) return;
    conversationSessionStore.setComposerDraft(capturedConversationId, { saveError: null });

    try {
      const result = await engine.enqueue({
        conversation_id: capturedConversationId,
        content_md: capturedContent,
        recipients: [{ member_id: capturedRecipientId }],
      });

      if (result.ok) {
        // 保存した入力だけをクリアし、保存後に書き足された入力は消さない（判断5）
        conversationSessionStore.setComposerDraft(capturedConversationId, (prev) => {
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
        saveError: "送信箱への保存に失敗しました",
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
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className={stageOne ? "min-w-0 flex-1" : "flex flex-wrap items-center gap-2"}>
          {!stageOne && (
            <span>
              投稿先：<strong className="font-medium text-foreground">{targetLabel}</strong>
            </span>
          )}
          <label className={stageOne ? "cv-recipient" : "inline-flex items-center gap-1.5"}>
            {!stageOne && <span>指名先：</span>}
            {stageOne && selectedMember && <span aria-hidden="true">宛先：</span>}
            <select
              aria-label="指名先メンバー"
              data-testid={`composer-recipient-${conversationId}`}
              value={selectedMember ? selectedMember.id : ""}
              disabled={membersLoading || submitting}
              onChange={(event) =>
                conversationSessionStore.setComposerDraft(conversationId, {
                  recipientMemberId: event.target.value,
                })
              }
              className="min-h-8 rounded-[var(--radius-md)] border border-input bg-surface px-2 py-1 text-xs text-foreground"
            >
              <option value="">{membersLoading ? "読み込み中…" : "指名先を選択"}</option>
              {activeCandidates.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        {stageOne ? (
          <div className="cv-tools">
            {(["添付", "音声入力"] as const).map((label) => (
              <button key={label} type="button" disabled aria-label={label}>
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path
                    d={
                      label === "添付"
                        ? "M8 13l7-7a3 3 0 014 4l-9 9a5 5 0 01-7-7l10-10"
                        : "M9 6a3 3 0 016 0v5a3 3 0 01-6 0z M5 11a7 7 0 0014 0 M12 18v4"
                    }
                  />
                </svg>
              </button>
            ))}
          </div>
        ) : null}
        {membersError && onRetryMembers ? (
          <Button variant="ghost" type="button" size="sm" onClick={onRetryMembers}>
            メンバーを再取得
          </Button>
        ) : null}
      </div>

      {hasZeroEnabledProviders ? (
        <p className="text-xs text-muted-foreground">有効な AI 接続先がないため送信できません。</p>
      ) : null}

      {isStorageBlocked ? (
        <p role="alert" className="text-xs font-medium text-state-failed-foreground">
          端末の送信箱が利用できないため送信を停止しています（入力内容は保持されます）。
        </p>
      ) : null}

      <div className="flex items-end gap-2">
        <textarea
          aria-label={`${targetLabel}へのメッセージ`}
          data-testid={`composer-input-${conversationId}`}
          ref={editor}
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
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M2 3l20 9-20 9 3-8 10-1-10-1z" />
            </svg>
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
