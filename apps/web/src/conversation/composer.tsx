import { type FormEvent, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "../components/ui/button";
import { useOutboxEngine, useOutboxSnapshot } from "../frame";
import { MAX_RECIPIENTS } from "../lib/outbox/recipients";
import { conversationSessionStore, selectedRecipientIds } from "./store";
import type { ComposerDraftState, ConversationMember } from "./types";

/** Sends can fan out to multiple recipients. 全員 (empty selection) expands to an explicit list at send time. */
export function explicitRecipients(
  ids: readonly string[],
  members: readonly ConversationMember[],
): readonly string[] | null {
  const active = members.filter((member) => !member.is_archived);
  const selection =
    ids.length === 0 ? [...new Set(active.map((member) => member.id))] : [...new Set(ids)];
  if (selection.length === 0) return null;
  // U-23: 重複除去後の宛先は 1〜32 件まで。上限超過は送信不可（本文・選択状態は保持される）
  if (selection.length > MAX_RECIPIENTS) return null;
  if (
    ids.length > 0 &&
    selection.some((id) => active.filter((member) => member.id === id).length !== 1)
  )
    return null;
  return selection;
}

export function storageBlocked(snapshot: ReturnType<typeof useOutboxSnapshot>) {
  return (
    snapshot.readOnly ||
    snapshot.lockStatus === "unavailable" ||
    snapshot.storageStatus !== "ready" ||
    snapshot.meta?.auth_paused === true
  );
}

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
  readonly conversationId: string | null;
  readonly pendingThread?: PendingThreadTarget;
  readonly targetLabel: string;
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
}: ConversationComposerProps) {
  const engine = useOutboxEngine();
  const outboxSnapshot = useOutboxSnapshot();
  const pendingParentId =
    conversationId === null ? (pendingThread?.parentConversationId ?? null) : null;
  const pendingRootId = conversationId === null ? (pendingThread?.rootMessageId ?? null) : null;
  const pendingKey =
    pendingParentId !== null && pendingRootId !== null
      ? JSON.stringify([pendingParentId, pendingRootId])
      : null;
  const domId =
    conversationId !== null
      ? conversationId
      : pendingRootId !== null
        ? `pending-${pendingRootId}`
        : "";
  const subscribeDraft = (notify: () => void) =>
    conversationId !== null
      ? conversationSessionStore.subscribeView(conversationId, notify)
      : pendingParentId !== null && pendingRootId !== null
        ? conversationSessionStore.subscribePendingThreadDraft(
            pendingParentId,
            pendingRootId,
            notify,
          )
        : () => {};
  const submitting = useSyncExternalStore(subscribeDraft, () =>
    conversationId !== null
      ? conversationSessionStore.isSubmitting(conversationId)
      : pendingParentId !== null && pendingRootId !== null
        ? conversationSessionStore.isPendingThreadSubmitting(pendingParentId, pendingRootId)
        : false,
  );
  const generation = useRef(0);
  useLayoutEffect(() => {
    void conversationId;
    void pendingKey;
    generation.current++;
    return () => {
      generation.current++;
    };
  }, [conversationId, pendingKey]);

  const draft = useSyncExternalStore(subscribeDraft, () =>
    conversationId !== null
      ? conversationSessionStore.getViewState(conversationId).composerDraft
      : pendingParentId !== null && pendingRootId !== null
        ? conversationSessionStore.getPendingThreadDraft(pendingParentId, pendingRootId)
        : conversationSessionStore.getViewState("").composerDraft,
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
      if (conversationId !== null || pendingParentId === null || pendingRootId === null) {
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
    if (conversationId !== null) {
      conversationSessionStore.setComposerDraft(conversationId, patch);
    } else if (pendingParentId !== null && pendingRootId !== null) {
      conversationSessionStore.setPendingThreadDraft(pendingParentId, pendingRootId, patch);
    }
  };
  const gate = useRef<{
    conversationId: string | null;
    pendingKey: string | null;
    candidateMembers: readonly ConversationMember[];
    blocked: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    gate.current = {
      conversationId,
      pendingKey,
      candidateMembers,
      blocked: isArchived || membersLoading || !!membersError || hasZeroEnabledProviders,
    };
    return () => {
      gate.current = null;
    };
  }, [
    conversationId,
    pendingKey,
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
  const ids = selectedRecipientIds(draft);
  const selectedMember =
    ids.length === 1 ? (activeCandidates.find((m) => m.id === ids[0]) ?? null) : null;
  const multiPicker = stageOne || ids.length > 1;
  const validIds = explicitRecipients(ids, activeCandidates);
  const expandedCount = ids.length === 0 ? activeCandidates.length : new Set(ids).size;
  const tooManyRecipients = expandedCount > MAX_RECIPIENTS;
  const changeIds = (next: readonly string[]) =>
    updateDraft({
      recipientMemberIds: next,
    });

  if (isArchived) {
    return (
      <div
        data-testid={`conversation-readonly-${domId}`}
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
    const latest =
      conversationId !== null
        ? conversationSessionStore.getViewState(conversationId).composerDraft
        : pendingParentId !== null && pendingRootId !== null
          ? conversationSessionStore.getPendingThreadDraft(pendingParentId, pendingRootId)
          : null;
    if (
      !canSubmit ||
      !latest ||
      latest !== draft ||
      !current ||
      current.conversationId !== conversationId ||
      current.pendingKey !== pendingKey ||
      current.blocked ||
      latest.saveOutcomeUnknown ||
      storageBlocked(engine.getSnapshot()) ||
      composing.current ||
      !latest.content.trim()
    )
      return;
    const capturedIds = selectedRecipientIds(latest);
    const selection = explicitRecipients(capturedIds, current.candidateMembers);
    if (selection === null) return;
    const capturedRecipients = selection.map((id) => ({ member_id: id }));
    const matchesCapturedRecipients = (
      draftIds: readonly string[],
      members: readonly ConversationMember[],
    ) => {
      const validated = explicitRecipients(draftIds, members);
      return (
        validated?.length === selection.length && selection.every((id, i) => id === validated[i])
      );
    };
    const submittingGeneration = generation.current;
    const capturedContent = latest.content;

    let releasePending: (() => void) | null = null;
    let releaseReal: (() => void) | null = null;
    let targetConversationId: string;
    try {
      if (conversationId === null) {
        if (!pendingThread || pendingParentId === null || pendingRootId === null) return;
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
              recipientMemberIds: capturedIds,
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
            initialEntry?.threadConversationId === null
              ? (initialEntry.pendingSessionId ?? "")
              : "",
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
          conversationSessionStore.getPendingThreadDraft(pendingParentId, pendingRootId) !==
            latest ||
          storageBlocked(engine.getSnapshot()) ||
          !matchesCapturedRecipients(capturedIds, acquired.candidateMembers)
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
            capturedIds,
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
          !matchesCapturedRecipients(
            selectedRecipientIds(latestPendingDraft),
            prePromoteGate.candidateMembers,
          )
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
              capturedIds,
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
              !matchesCapturedRecipients(
                selectedRecipientIds(promotedDraft),
                postCreateGate.candidateMembers,
              )))
        ) {
          if (!promotedDraft.saveOutcomeUnknown) {
            conversationSessionStore.setComposerDraft(targetConversationId, {
              saveError: "送信条件を満たさないため送信を停止しています",
            });
          }
          return;
        }
      } else {
        targetConversationId = conversationId;
        releaseReal = conversationSessionStore.beginSend(targetConversationId);
        if (!releaseReal) return;
        // beginSend can synchronously notify a writer. Check the current gate again.
        const acquired = gate.current;
        if (
          generation.current !== submittingGeneration ||
          !acquired ||
          acquired.blocked ||
          acquired.conversationId !== targetConversationId ||
          composing.current ||
          conversationSessionStore.getViewState(targetConversationId).composerDraft !== latest ||
          storageBlocked(engine.getSnapshot()) ||
          !matchesCapturedRecipients(capturedIds, acquired.candidateMembers)
        )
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
            if (
              previousIds.length !== capturedIds.length ||
              capturedIds.some((id, i) => previousIds[i] !== id)
            )
              return prev;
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

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!composing.current) void submitDraft();
  };

  return (
    <form
      data-cv-composer={stageOne || undefined}
      onSubmit={handleSubmit}
      data-testid={`conversation-composer-${domId}`}
      className={
        compact
          ? "shrink-0 space-y-2 border-t border-border bg-surface p-3"
          : "shrink-0 space-y-2 border-t border-border bg-surface px-4 py-3"
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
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
                {ids.length === 0 ? (
                  <span className="cv-recipient">宛先：全員 ▾</span>
                ) : (
                  <>
                    {/* U-23: 宛先行は 1 行固定。先頭 5 人まで表示し、残りは +N に集約する */}
                    {/* U-23 R2: 名前チップは縮小・省略可能にし、+N と矢印の幅は常時確保する */}
                    {ids.slice(0, 5).map((id, index) => (
                      <span key={id} className="cv-recipient cv-recipient-name-chip">
                        <span className="cv-recipient-name">
                          {index === 0 ? "宛先：" : ""}
                          {activeCandidates.find((m) => m.id === id)?.name ?? "選択不可"}
                        </span>
                      </span>
                    ))}
                    {ids.length > 5 ? (
                      <span className="cv-recipient cv-recipient-more">+{ids.length - 5}</span>
                    ) : null}
                    <span className="cv-recipient-arrow" aria-hidden="true">
                      ▾
                    </span>
                  </>
                )}
              </summary>
              <fieldset disabled={membersLoading || submitting || !!membersError}>
                <legend>送信する相手を選択</legend>
                <button
                  type="button"
                  onClick={(event) => {
                    // U-23: 全員は選択時点のメンバーを固定せず、送信時展開の状態（空配列）へ戻す
                    changeIds([]);
                    event.currentTarget.closest("details")?.removeAttribute("open");
                  }}
                >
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
                data-testid={`composer-recipient-${domId}`}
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

        {!stageOne && validIds === null && !tooManyRecipients && (
          <p className="text-xs text-muted-foreground">
            宛先が現在の許可された一覧にありません。選択し直してください。
          </p>
        )}
        {membersError && onRetryMembers ? (
          <Button variant="ghost" type="button" size="sm" onClick={onRetryMembers}>
            メンバーを再取得
          </Button>
        ) : null}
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
      </div>

      {stageOne && validIds === null && !tooManyRecipients && (
        <p className="text-xs text-muted-foreground">
          宛先が現在の許可された一覧にありません。選択し直してください。
        </p>
      )}

      {tooManyRecipients && (
        <p className="text-xs text-muted-foreground">
          宛先は{MAX_RECIPIENTS}人までです。宛先を減らしてください（入力内容は保持されます）。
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
          data-testid={`composer-known-thread-${domId}`}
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

      <div className="flex items-end gap-2">
        <textarea
          aria-label={`${targetLabel}へのメッセージ`}
          data-testid={`composer-input-${domId}`}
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
            updateDraft({
              content: event.target.value,
            })
          }
          placeholder={
            thread
              ? "スレッドに返信…"
              : stageOne
                ? "何でも相談・タスクを投げ込む…"
                : "メッセージを入力"
          }
          className="min-h-[44px] w-full flex-1 resize-y rounded-[var(--radius-md)] border border-input bg-surface px-3 py-2 text-sm leading-[var(--density-message-leading)] text-foreground placeholder:text-muted-foreground"
        />
        <Button
          aria-label={stageOne ? "送信" : undefined}
          type="submit"
          variant="default"
          size="default"
          data-testid={`composer-submit-${domId}`}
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
          data-testid={`composer-save-error-${domId}`}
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
