import { useEffect, useId, useRef, useState } from "react";
import { FullDateTime, RelativeElapsed } from "../components/time";
import { Button } from "../components/ui/button";
import { PresenceDot } from "../components/ui/presence-dot";
import { cn } from "../lib/utils";
import { CloseIcon, RefreshIcon } from "./nav-icons";
import type { EvaluatedRunnerStatus } from "./runner-status";

export interface RunnerStatusIndicatorProps {
  readonly status: EvaluatedRunnerStatus;
  readonly isSyncing?: boolean;
  readonly onRetry?: () => void;
  readonly className?: string;
}

/**
 * C1 上部バーの稼働インジケータ（接続状態＋最終応答の経過）と詳細ポップオーバー（設計判断 2・4）。
 */
export function RunnerStatusIndicator({
  status,
  isSyncing = false,
  onRetry,
  className,
}: RunnerStatusIndicatorProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const tabMoveTimer = useRef<number | null>(null);
  const closeFromControl = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      if (tabMoveTimer.current !== null) {
        window.clearTimeout(tabMoveTimer.current);
        tabMoveTimer.current = null;
      }
    };
  }, [open]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: グループの退出だけを扱い、操作は内部のボタンが担う
    <div
      ref={containerRef}
      className={cn("inline-flex shrink-0 items-center", className)}
      onBlur={(event) => {
        if (!open || !event.currentTarget.contains(event.target)) return;
        const movedByTab = tabMoveTimer.current !== null;
        if (tabMoveTimer.current !== null) {
          window.clearTimeout(tabMoveTimer.current);
          tabMoveTimer.current = null;
        }
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        // null だけでは外に移ったと断定しない。再取得でボタンが無効になる時などと区別する。
        // Tab でアドレスバーへ抜けた場合は関連先を得られなくても閉じる。フォーカスは戻さない。
        if (next instanceof Node || movedByTab) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (
          !open ||
          event.defaultPrevented ||
          !(event.target instanceof Node) ||
          !event.currentTarget.contains(event.target)
        ) {
          return;
        }
        if (event.key === "Tab") {
          // Tab 自体は奪わない。そのキーによる focusout だけ null を退出扱いにできる。
          if (tabMoveTimer.current !== null) window.clearTimeout(tabMoveTimer.current);
          tabMoveTimer.current = window.setTimeout(() => {
            tabMoveTimer.current = null;
          }, 0);
          return;
        }
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        closeFromControl();
      }}
    >
      <button
        type="button"
        ref={triggerRef}
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => setOpen((prev) => !prev)}
        data-testid="runner-status-trigger"
        className="inline-flex min-h-[var(--size-touch-target-min)] shrink-0 items-center whitespace-nowrap rounded-[var(--radius-md)] px-1.5 text-xs hover:bg-background"
      >
        <PresenceDot status={status.presenceStatus} label={status.label} isError={status.isError} />
      </button>

      {open ? (
        <div
          id={popoverId}
          role="dialog"
          aria-label="稼働情報の詳細"
          data-testid="runner-status-detail"
          className="absolute end-[var(--density-frame-padding)] top-full z-40 mt-1 w-80 max-w-[calc(100%_-_2rem)] rounded-[var(--radius-lg)] border border-border-strong bg-surface p-4 text-sm text-foreground shadow-sm"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <h2 className="text-sm font-semibold text-foreground">稼働情報の詳細</h2>
            <Button variant="ghost" size="sm" onClick={closeFromControl} aria-label="閉じる">
              <CloseIcon className="size-4" />
            </Button>
          </div>

          <dl className="mt-3 space-y-2 text-xs">
            <div className="flex items-start justify-between gap-2">
              <dt className="shrink-0 text-muted-foreground">状態</dt>
              <dd className="text-right font-medium text-foreground">{status.label}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">説明</dt>
              <dd className="mt-0.5 text-foreground">{status.description}</dd>
            </div>
            {status.hostLabel ? (
              <div className="flex items-start justify-between gap-2">
                <dt className="shrink-0 text-muted-foreground">実行環境</dt>
                <dd className="truncate font-mono text-foreground">{status.hostLabel}</dd>
              </div>
            ) : null}
            <div className="flex items-start justify-between gap-2">
              <dt className="shrink-0 text-muted-foreground">
                {status.kind === "fetch_failed" ? "最終応答（履歴）" : "最終応答"}
              </dt>
              <dd className="text-right text-foreground" data-testid="runner-last-response">
                {status.lastHeartbeatAt ? (
                  <FullDateTime value={status.lastHeartbeatAt} />
                ) : status.kind === "unavailable" ? (
                  "取得不可"
                ) : (
                  "—"
                )}
              </dd>
            </div>
            {(status.kind === "online" || status.kind === "offline") &&
            status.elapsedSeconds !== null ? (
              <div className="flex items-start justify-between gap-2">
                <dt className="shrink-0 text-muted-foreground">最終応答から</dt>
                <dd className="text-right text-foreground">
                  <RelativeElapsed seconds={status.elapsedSeconds} />
                </dd>
              </div>
            ) : null}
            <div className="flex items-start justify-between gap-2">
              <dt className="shrink-0 text-muted-foreground">最終取得</dt>
              <dd className="text-right text-foreground">
                {status.lastFetchedAt ? <FullDateTime value={status.lastFetchedAt} /> : "—"}
              </dd>
            </div>
          </dl>

          {onRetry ? (
            <div className="mt-3 flex justify-end border-t border-border pt-2">
              <Button
                variant="outline"
                size="sm"
                onClick={onRetry}
                disabled={isSyncing}
                aria-label={isSyncing ? "取得中" : "再取得"}
              >
                <RefreshIcon className="size-4" />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
