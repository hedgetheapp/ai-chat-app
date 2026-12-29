import { useLayoutEffect, useMemo, useRef } from "react";
import { useOutboxEngine, type useOutboxSnapshot } from "../frame";
import { conversationSessionStore, selectedRecipientIds } from "./store";
import type { ComposerDraftState, ConversationMember } from "./types";

export interface ComposerController {
  readonly kind: "conversation" | "local";
  subscribe(notify: () => void): () => void;
  getDraft(): ComposerDraftState;
  setDraft(
    patch: Partial<ComposerDraftState> | ((prev: ComposerDraftState) => ComposerDraftState),
  ): void;
  isSubmitting(): boolean;
  isReadOnly(): boolean;
  replaceDraftText(before: string, after: string): boolean;
  submit(): Promise<void>;
}

/** On success, omit the captured quote key rather than leaving a null/undefined key. */
export function clearCapturedQuote(
  current: ComposerDraftState,
  captured: ComposerDraftState,
): ComposerDraftState {
  const { quote, ...withoutQuote } = current;
  return captured.quote && quote?.messageId === captured.quote.messageId ? withoutQuote : current;
}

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

interface ConversationControllerOptions {
  conversationId: string;
  candidateMembers: readonly ConversationMember[];
  membersLoading?: boolean;
  membersError?: string | null;
  isArchived: boolean;
  hasZeroEnabledProviders: boolean;
  onEnqueued?: () => void;
}

export function useConversationComposerController(
  {
    conversationId,
    candidateMembers,
    membersLoading = false,
    membersError = null,
    isArchived,
    hasZeroEnabledProviders,
    onEnqueued,
  }: ConversationControllerOptions,
  composing: Readonly<{ current: boolean }>,
): ComposerController {
  const engine = useOutboxEngine();
  const generation = useRef(0);
  useLayoutEffect(() => {
    void conversationId;
    generation.current++;
    return () => {
      generation.current++;
    };
  }, [conversationId]);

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
  return useMemo<ComposerController>(() => {
    const getDraft = () => conversationSessionStore.getViewState(conversationId).composerDraft;
    const isSubmitting = () => conversationSessionStore.isSubmitting(conversationId);
    return {
      kind: "conversation",
      subscribe: (notify) => conversationSessionStore.subscribeView(conversationId, notify),
      getDraft,
      setDraft: (patch) => conversationSessionStore.setComposerDraft(conversationId, patch),
      isSubmitting,
      isReadOnly: () => false,
      replaceDraftText(before, after) {
        if (engine.getSnapshot().meta?.auth_paused || isSubmitting()) return false;
        const latest = getDraft();
        if (
          latest.content !== before ||
          latest.saveOutcomeUnknown ||
          !gate.current ||
          gate.current.conversationId !== conversationId
        )
          return false;
        conversationSessionStore.setComposerDraft(conversationId, { content: after });
        return true;
      },
      async submit() {
        // Re-check the committed current view and latest engine state, not a cached button.
        const current = gate.current;
        const latest = conversationSessionStore.getViewState(conversationId).composerDraft;
        if (
          isSubmitting() ||
          !current ||
          current.conversationId !== conversationId ||
          current.blocked ||
          latest.saveOutcomeUnknown ||
          storageBlocked(engine.getSnapshot()) ||
          composing.current ||
          !latest.content.trim()
        )
          return;
        const selection = explicitRecipients(
          selectedRecipientIds(latest),
          current.candidateMembers,
        );
        if (selection === null) return;
        const [memberId] = selection;
        const capturedRecipients: readonly [{ readonly member_id: string }] = [
          { member_id: memberId },
        ];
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
            conversationSessionStore.getViewState(capturedConversationId).composerDraft !==
              latest ||
            storageBlocked(engine.getSnapshot()) ||
            explicitRecipients(selectedRecipientIds(latest), acquired.candidateMembers)?.[0] !==
              memberId
          )
            return;
          const result = await engine.enqueue({
            conversation_id: capturedConversationId,
            content_md: capturedContent,
            recipients: capturedRecipients,
            ...(latest.quote ? { quote_message_id: latest.quote.messageId } : {}),
          });

          if (result.ok) {
            // 保存した入力だけをクリアし、保存後に書き足された入力は消さない（判断5）
            conversationSessionStore.setComposerDraft(capturedConversationId, (prev) => {
              const previousIds = selectedRecipientIds(prev);
              const cleared = clearCapturedQuote(prev, latest);
              if (previousIds.length !== 1 || previousIds[0] !== memberId) return cleared;
              let remaining = "";
              if (prev.content === capturedContent) {
                remaining = "";
              } else if (prev.content.startsWith(capturedContent)) {
                remaining = prev.content.slice(capturedContent.length);
              } else {
                remaining = prev.content;
              }
              return {
                ...cleared,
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
            saveError:
              "送信箱への保存結果が未確認です。既存の送信箱記録を確認するまで再送しません。",
            saveOutcomeUnknown: true,
          });
        } finally {
          release();
        }
      },
    };
  }, [conversationId, engine, onEnqueued, composing]);
}
