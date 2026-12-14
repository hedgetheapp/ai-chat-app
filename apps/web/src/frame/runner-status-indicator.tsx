import { useEffect, useId, useRef, useState } from "react";
import { FullDateTime, RelativeElapsed } from "../components/time";
import { Button } from "../components/ui/button";
import { PresenceDot } from "../components/ui/presence-dot";
import { cn } from "../lib/utils";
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

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [open]);

  return (
    <div ref={containerRef} className={cn("relative inline-flex items-center", className)}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => setOpen((prev) => !prev)}
        data-testid="runner-status-trigger"
        className="inline-flex min-h-9 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-[var(--radius-md)] border border-transparent px-2 py-1 text-left text-xs transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)] hover:border-border hover:bg-background"
      >
        <PresenceDot status={status.presenceStatus} label={status.label} isError={status.isError} />

        {(status.kind === "online" || status.kind === "offline") &&
        status.elapsedSeconds !== null ? (
          <span className="text-muted-foreground" data-testid="runner-last-response">
            最終応答 <RelativeElapsed seconds={status.elapsedSeconds} />
          </span>
        ) : null}

        {status.kind === "no_report" ? (
          <span className="text-muted-foreground" data-testid="runner-last-response">
            最終応答 —
          </span>
        ) : null}

        {status.kind === "unavailable" ? (
          <span className="text-muted-foreground" data-testid="runner-last-response">
            最終応答 取得不可
          </span>
        ) : null}

        {status.kind === "fetch_failed" ? (
          <span
            className="inline-flex flex-wrap items-center gap-x-2 text-muted-foreground"
            data-testid="runner-last-response"
          >
            {status.lastFetchedAt ? (
              <span>
                最終取得 <FullDateTime value={status.lastFetchedAt} />
              </span>
            ) : null}
            {status.lastHeartbeatAt ? (
              <span>
                履歴: 最終応答 <FullDateTime value={status.lastHeartbeatAt} />
              </span>
            ) : null}
          </span>
        ) : null}
      </button>

      {open ? (
        <div
          id={popoverId}
          role="dialog"
          aria-label="稼働情報の詳細"
          data-testid="runner-status-detail"
          className="absolute left-0 top-full z-40 mt-1 w-80 max-w-[calc(100vw-2rem)] rounded-[var(--radius-lg)] border border-border-strong bg-surface p-4 text-sm text-foreground shadow-sm md:left-auto md:right-0"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
            <h2 className="text-sm font-semibold text-foreground">稼働情報の詳細</h2>
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
              閉じる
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
              <dd className="text-right text-foreground">
                {status.lastHeartbeatAt ? (
                  <FullDateTime value={status.lastHeartbeatAt} />
                ) : status.kind === "unavailable" ? (
                  "取得不可"
                ) : (
                  "—"
                )}
              </dd>
            </div>
            <div className="flex items-start justify-between gap-2">
              <dt className="shrink-0 text-muted-foreground">最終取得</dt>
              <dd className="text-right text-foreground">
                {status.lastFetchedAt ? <FullDateTime value={status.lastFetchedAt} /> : "—"}
              </dd>
            </div>
          </dl>

          {onRetry ? (
            <div className="mt-3 flex justify-end border-t border-border pt-2">
              <Button variant="outline" size="sm" onClick={onRetry} disabled={isSyncing}>
                {isSyncing ? "取得中…" : "再取得"}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
