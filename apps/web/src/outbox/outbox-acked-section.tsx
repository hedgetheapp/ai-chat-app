import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { StatusBanner } from "../components/anomaly";
import { FullDateTime, OngoingElapsed } from "../components/time";
import { Button } from "../components/ui/button";
import type { OutboxEntry } from "../lib/outbox";
import type { ResolvedConversationInfo, ResolvedMemberInfo } from "./model";
import type { OutboxLookupStatus } from "./use-outbox-lookups";

export interface OutboxAckedSectionProps {
  readonly ackedEntries: readonly OutboxEntry[];
  readonly pendingAckCommitCount: number;
  readonly nowMs: number;
  readonly canCommitAck: boolean;
  readonly commitAckBlockedReason: string | null;
  readonly isRetryingAckCommit: boolean;
  readonly conversationsStatus: OutboxLookupStatus;
  readonly resolveConversation: (conversationId: string) => ResolvedConversationInfo;
  readonly resolveMember: (memberId: string) => ResolvedMemberInfo;
  readonly onRetryAckCommit: () => void;
  readonly onResyncConversation: (conversationId: string) => Promise<boolean>;
  readonly onRefetchConversations: () => Promise<unknown>;
}

/**
 * S21 受付済み・同期確認中セクション（判断10・仕上げ §1）。
 * - 未達件数には含めない
 * - 通常時は「サーバー受付済み（同期中）」で操作なし
 * - reconcile_failed 時は同期異常の案内＋「確定一覧を再取得」＋対象会話リンク
 * - pendingAckCommitCount > 0 の間は冒頭に「サーバー受付済み・端末への記録未完了」＋「記録の再試行」
 * - 手動破棄ボタンは設けない
 */
export function OutboxAckedSection({
  ackedEntries,
  pendingAckCommitCount,
  nowMs,
  canCommitAck,
  commitAckBlockedReason,
  isRetryingAckCommit,
  conversationsStatus,
  resolveConversation,
  resolveMember,
  onRetryAckCommit,
  onResyncConversation,
  onRefetchConversations,
}: OutboxAckedSectionProps) {
  const [resyncStateById, setResyncStateById] = useState<
    Readonly<Record<string, "running" | "failed">>
  >({});

  if (ackedEntries.length === 0 && pendingAckCommitCount === 0) {
    return null;
  }

  const handleResync = async (entry: OutboxEntry) => {
    setResyncStateById((prev) => ({ ...prev, [entry.message_id]: "running" }));
    if (!resolveConversation(entry.conversation_id).target) {
      void onRefetchConversations();
    }
    let ok = false;
    try {
      ok = await onResyncConversation(entry.conversation_id);
    } catch {
      ok = false;
    }
    setResyncStateById((prev) => {
      const next = { ...prev };
      if (ok) {
        delete next[entry.message_id];
      } else {
        next[entry.message_id] = "failed";
      }
      return next;
    });
  };

  return (
    <section
      aria-labelledby="outbox-acked-heading"
      data-testid="outbox-acked-section"
      className="flex flex-col gap-3"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 id="outbox-acked-heading" className="text-base font-semibold text-foreground">
          受付済み・同期確認中
        </h2>
        <span className="text-xs text-muted-foreground">未達件数には含まれません</span>
      </div>

      {pendingAckCommitCount > 0 ? (
        <StatusBanner
          role="alert"
          title="サーバー受付済み・端末への記録未完了"
          titleTone="failed"
          data-testid="outbox-pending-ack-commit-notice"
          className="rounded-[var(--radius-md)]"
          actions={
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canCommitAck || isRetryingAckCommit}
              onClick={onRetryAckCommit}
            >
              記録の再試行
            </Button>
          }
        >
          <p>
            サーバーで受付済みの応答を端末の保存領域へ記録できていません（{pendingAckCommitCount}
            件）。再送はせず、記録の再試行を行ってください。
          </p>
          {!canCommitAck && commitAckBlockedReason ? (
            <p
              data-testid="outbox-pending-ack-commit-blocked-reason"
              className="mt-1 text-xs text-muted-foreground"
            >
              {commitAckBlockedReason}
            </p>
          ) : null}
        </StatusBanner>
      ) : null}

      {ackedEntries.length > 0 ? (
        <ul className="divide-y divide-border rounded-[var(--radius-md)] border border-border bg-surface">
          {ackedEntries.map((entry) => {
            const convInfo = resolveConversation(entry.conversation_id);
            const memberInfo = resolveMember(entry.request.recipients[0]?.member_id ?? "");
            const rowResyncState = resyncStateById[entry.message_id];

            return (
              <li
                key={entry.message_id}
                data-testid={`outbox-acked-row-${entry.message_id}`}
                className="flex flex-col gap-[var(--outbox-row-gap)] px-[var(--outbox-row-padding-inline)] py-[var(--outbox-row-padding-block)]"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <span
                    className={
                      entry.reconcile_failed
                        ? "text-sm font-semibold text-state-failed-foreground"
                        : "text-sm font-semibold text-foreground"
                    }
                  >
                    {entry.reconcile_failed
                      ? "サーバーで受付済みですが、確定一覧との照合が完了していません"
                      : "サーバー受付済み（同期中）"}
                  </span>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                    <span>
                      会話：<span className="text-foreground">{convInfo.label}</span>
                    </span>
                    <span>
                      宛先：<span className="text-foreground">{memberInfo.label}</span>
                    </span>
                  </div>
                </div>

                <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm leading-[var(--density-message-leading)] text-foreground">
                  {entry.request.content_md}
                </p>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <span>
                    滞留 <OngoingElapsed startedAt={entry.enqueued_at} now={nowMs} />
                  </span>
                  <span>
                    投入 <FullDateTime value={entry.enqueued_at} />
                  </span>
                </div>

                {rowResyncState === "failed" ? (
                  <p role="alert" className="text-xs font-medium text-state-failed-foreground">
                    確定一覧を再取得できませんでした
                  </p>
                ) : null}

                {entry.reconcile_failed ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="min-h-[var(--size-touch-target-min)]"
                      disabled={rowResyncState === "running"}
                      onClick={() => void handleResync(entry)}
                    >
                      確定一覧を再取得
                    </Button>
                    {convInfo.target ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="min-h-[var(--size-touch-target-min)]"
                        asChild
                      >
                        {convInfo.target.to === "/" ? (
                          <Link to="/" search={{ message: entry.message_id }}>
                            対象会話を開く
                          </Link>
                        ) : (
                          <Link
                            to="/projects/$projectId"
                            params={convInfo.target.params}
                            search={{ message: entry.message_id }}
                          >
                            対象会話を開く
                          </Link>
                        )}
                      </Button>
                    ) : (
                      <>
                        <span className="text-xs text-muted-foreground">
                          対象会話を解決できません
                        </span>
                        <Button
                          variant="outline"
                          size="sm"
                          data-testid={`outbox-acked-refetch-conv-${entry.message_id}`}
                          className="min-h-[var(--size-touch-target-min)]"
                          disabled={conversationsStatus === "loading"}
                          onClick={() => void onRefetchConversations()}
                        >
                          会話情報を再取得
                        </Button>
                      </>
                    )}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
