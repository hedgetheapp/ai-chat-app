import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { OfflineNotice, StatusBanner } from "../../components/anomaly";
import { FullDateTime } from "../../components/time";
import { Button } from "../../components/ui/button";
import { PresenceDot } from "../../components/ui/presence-dot";
import { AuthPausedBanner } from "../auth-paused-banner";
import { useOnlineStatus } from "../online-status";
import { useOutboxPendingCount, useOutboxSnapshot } from "../outbox-context";
import { formatOutboxPendingLabel } from "../outbox-status-link";
import { useProvidersStatus } from "../providers-status";
import { type EvaluatedRunnerStatus, useRunnerStatus } from "../runner-status";

export function shortLocalTime(value: string | number) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("ja-JP", {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(date)
    : "不明";
}
export function useFrameStatus(pathname: string) {
  const online = useOnlineStatus();
  const { status, isSyncing, refetch } = useRunnerStatus();
  const { hasZeroEnabledProviders } = useProvidersStatus(pathname);
  const paused = useOutboxSnapshot().meta?.auth_paused === true;
  const pending = useOutboxPendingCount();
  const count = pending.status === "ready" && pending.state.available ? pending.state.count : null;
  const label = formatOutboxPendingLabel(pending, false);

  // 判定はフックに任せる。取得失敗時だけ、最後に確認できた分類を履歴として残す。
  const [last, setLast] = useState<EvaluatedRunnerStatus | null>(null);
  useEffect(() => {
    if (status.kind === "online" || status.kind === "offline" || status.kind === "no_report") {
      setLast(status);
    }
  }, [status]);
  const failed = status.kind === "fetch_failed";
  const vm = failed && last ? last : status;
  const vmStale = failed && last != null;
  // ヘッダーの VM 3色ドット（U-11）への実供給。判定は上の presence と同じ評価を使う。
  const vmState: "オンライン" | "オフライン" | "エラー" | null = vm.isError
    ? "エラー"
    : vm.presenceStatus === "connected"
      ? "オンライン"
      : vm.presenceStatus === "stale"
        ? "オフライン"
        : null;
  const retry = (
    <button
      type="button"
      className="v2-status-retry"
      disabled={isSyncing}
      onClick={() => void refetch()}
    >
      {isSyncing ? "再試行中…" : "再試行"}
    </button>
  );

  return {
    vmState,
    vmStale,
    presence: (
      <PresenceDot
        status={failed ? "unavailable" : vm.presenceStatus}
        label={failed ? (last ? `前回 ${last.label}` : "未取得") : vm.label}
        className="shrink-0"
      />
    ),
    badge:
      paused || (count !== null && count > 0) ? (
        <Link to="/outbox" className="v2-badge" aria-label={label} data-testid="outbox-status-link">
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M2 4h16v12H2zM2 5l8 6 8-6" stroke="currentColor" strokeWidth="1.6" />
          </svg>
          <span>{count ?? (pending.status === "loading" ? "確認中" : "取得不可")}</span>
        </Link>
      ) : null,
    notices: (
      <div className="v2-notices" data-testid="c1-banners">
        {!online && <OfflineNotice />}
        <AuthPausedBanner />
        {vm.kind === "offline" && (
          <StatusBanner className="bg-state-awaiting-background">
            {failed ? "前回確認時、実行側VMはオフラインでした" : "実行側VMがオフラインです"}
            {!failed && vm.elapsedSeconds !== null && (
              <>（最終応答 {Math.floor(vm.elapsedSeconds / 60)}分前）</>
            )}
            。入力・閲覧はそのまま続けられます。
          </StatusBanner>
        )}
        {failed && (
          <div role="status" className="flex flex-wrap items-center gap-2 px-3 py-1 text-xs">
            {status.lastFetchedAt ? (
              <span>最新状態の取得に失敗（最終取得 {shortLocalTime(status.lastFetchedAt)}）</span>
            ) : (
              "最新状態の取得に失敗（最終取得 不明・初回）"
            )}
            {retry}
          </div>
        )}
        {hasZeroEnabledProviders && (
          <StatusBanner
            data-testid="zero-providers-banner"
            className="bg-state-awaiting-background"
            actions={
              <Button variant="outline" size="sm" asChild>
                <Link to="/settings/setup">接続を設定する</Link>
              </Button>
            }
          >
            有効な AI 接続先がありません。既存の閲覧と受付済みジョブの取消・停止は利用できますが、AI
            への新規送信はできません。
          </StatusBanner>
        )}
      </div>
    ),
    details: (
      <div className="m-3 space-y-3 text-sm">
        <div className="rounded-card border border-border p-3">
          <p className="font-medium">実行側 VM</p>
          <details className="mt-2 text-muted-foreground">
            <summary className="cursor-pointer py-2">稼働情報の詳細</summary>
            <p>{status.description}</p>
            {status.lastHeartbeatAt && (
              <p>
                最終応答 <FullDateTime value={status.lastHeartbeatAt} />
              </p>
            )}
            {status.lastFetchedAt && (
              <p>
                最終取得 <FullDateTime value={status.lastFetchedAt} />
              </p>
            )}
            {!failed && retry}
          </details>
        </div>
        {paused && <p>認証停止中</p>}
        {!online && <p>端末がオフラインです</p>}
        {hasZeroEnabledProviders && <p>有効な AI 接続先がありません。</p>}
      </div>
    ),
  };
}
