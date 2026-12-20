import { Link } from "@tanstack/react-router";
import { cn } from "../lib/utils";
import { OutboxIcon } from "./nav-icons";
import type { OutboxPendingViewState } from "./outbox-context";

export interface OutboxStatusLinkProps {
  readonly pendingCount: OutboxPendingViewState;
  /** アクセス可能な名前の件数表記（既存互換）。 */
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
  const count =
    pendingCount.status === "ready" && pendingCount.state.available
      ? pendingCount.state.count
      : null;

  return (
    <Link
      to="/outbox"
      data-testid="outbox-status-link"
      aria-label={label}
      title={label}
      className={cn(
        "relative inline-flex size-[var(--size-touch-target-min)] shrink-0 items-center justify-center rounded-[var(--radius-md)] text-foreground hover:bg-background",
        isUnavailable && "text-state-failed-foreground",
        className,
      )}
    >
      <OutboxIcon className="size-5" />
      {count !== null && count > 0 ? (
        <span
          aria-hidden="true"
          className="absolute end-0 top-0 max-w-full truncate rounded-full bg-accent px-1 text-xs font-semibold tabular-nums text-accent-foreground"
        >
          {count}
        </span>
      ) : count === null && pendingCount.status === "ready" ? (
        <span aria-hidden="true" className="absolute end-1 top-0 text-xs font-semibold">
          !
        </span>
      ) : null}
    </Link>
  );
}
