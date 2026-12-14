import { Link } from "@tanstack/react-router";
import { cn } from "../lib/utils";
import type { OutboxPendingViewState } from "./outbox-context";

export interface OutboxStatusLinkProps {
  readonly pendingCount: OutboxPendingViewState;
  /** Android 狭幅では「送信箱 N件」と短縮表示する（設計判断 5） */
  readonly compact?: boolean;
  readonly className?: string;
}

export function formatOutboxPendingLabel(
  pendingCount: OutboxPendingViewState,
  compact: boolean,
): string {
  if (pendingCount.status === "loading") {
    return "送信箱 確認中";
  }
  if (!pendingCount.state.available) {
    return "送信箱 取得不可";
  }
  return compact
    ? `送信箱 ${pendingCount.state.count}件`
    : `送信箱 未達 ${pendingCount.state.count}件`;
}

/**
 * C1 上部バーの送信箱未達件数リンク（設計判断 5）。
 * 件数・状態にかかわらずクリックで /outbox へ遷移する。
 */
export function OutboxStatusLink({
  pendingCount,
  compact = false,
  className,
}: OutboxStatusLinkProps) {
  const label = formatOutboxPendingLabel(pendingCount, compact);
  const isUnavailable = pendingCount.status === "ready" && !pendingCount.state.available;
  const hasPending =
    pendingCount.status === "ready" && pendingCount.state.available && pendingCount.state.count > 0;

  return (
    <Link
      to="/outbox"
      data-testid="outbox-status-link"
      className={cn(
        "inline-flex min-h-9 items-center rounded-[var(--radius-md)] border border-border-strong bg-surface px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)] hover:bg-background",
        isUnavailable
          ? "text-state-failed-foreground"
          : hasPending
            ? "text-accent"
            : "text-foreground",
        className,
      )}
    >
      <span className="tabular-nums">{label}</span>
    </Link>
  );
}
