import { Link } from "@tanstack/react-router";
import { Mail } from "lucide-react";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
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
// The mounted frame owns fetching, retry and last-known state. The account route
// subscribes to its committed view; opening settings never starts a second poller.
type SystemSnapshot = {
  status: EvaluatedRunnerStatus;
  vm: EvaluatedRunnerStatus;
  stale: boolean;
  paused: boolean;
  online: boolean;
  zeroProviders: boolean;
  syncing: boolean;
  retry: () => void;
};
let currentSystem: SystemSnapshot | null = null;
const systemListeners = new Set<() => void>();
function publishSystem(snapshot: SystemSnapshot | null) {
  currentSystem = snapshot;
  for (const notify of systemListeners) notify();
}
function subscribeSystem(notify: () => void) {
  systemListeners.add(notify);
  return () => {
    systemListeners.delete(notify);
  };
}
const readSystem = () => currentSystem;
const noSystem = () => null;

export function AccountSystemSection() {
  const view = useSyncExternalStore(subscribeSystem, readSystem, noSystem);
  const [open, setOpen] = useState(false);
  const failed = !view || view.status.kind === "fetch_failed";
  const stateLabel =
    !view || (failed && !view.stale)
      ? "未取得"
      : view.stale
        ? `前回確認：${view.vm.label}`
        : view.vm.label;
  const heartbeat = view?.vm.lastHeartbeatAt;
  return (
    <section
      id="account-system"
      aria-labelledby="account-system-heading"
      className="min-w-0 space-y-2 border-t border-border pt-4"
    >
      <h2 id="account-system-heading" className="font-semibold">
        システム
      </h2>
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-2 text-left text-sm"
        aria-expanded={open}
        aria-controls="account-system-details"
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">{open ? "⌄" : "›"}</span>
        <span className="shrink-0">実行側 VM</span>
        <span
          aria-hidden="true"
          className="inline-flex size-3 shrink-0 items-center overflow-hidden"
        >
          <PresenceDot
            status={failed ? "unavailable" : (view?.vm.presenceStatus ?? "unavailable")}
            label={stateLabel}
            className="shrink-0"
          />
        </span>
        <span className="min-w-0 truncate">
          {stateLabel} ・ 最終応答 {heartbeat != null ? shortLocalTime(heartbeat) : "未取得"}
        </span>
      </button>
      <div id="account-system-details" hidden={!open}>
        {open && (
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>{view?.status.description ?? "稼働情報は未取得です"}</p>
            {view?.status.lastHeartbeatAt && (
              <p>
                最終応答 <FullDateTime value={view.status.lastHeartbeatAt} />
              </p>
            )}
            {view?.status.lastFetchedAt && (
              <p>
                最終取得 <FullDateTime value={view.status.lastFetchedAt} />
              </p>
            )}
            {view?.paused && <p>認証停止中</p>}
            {view && !view.online && <p>端末がオフラインです</p>}
            {view?.zeroProviders && <p>有効な AI 接続先がありません。</p>}
            {/* 取得失敗中は警告帯が再試行を担う。詳細側と二重に出さない（同時に一つ）。 */}
            {view?.status.kind !== "fetch_failed" && (
              <button
                type="button"
                className="v2-status-retry"
                disabled={!view || view.syncing}
                onClick={() => view?.retry()}
              >
                {view?.syncing ? "再試行中…" : "再試行"}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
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
  useLayoutEffect(() => {
    const snapshot: SystemSnapshot = {
      status,
      vm,
      stale: vmStale,
      paused,
      online,
      zeroProviders: !!hasZeroEnabledProviders,
      syncing: isSyncing,
      retry: () => void refetch(),
    };
    publishSystem(snapshot);
    // Do not retain a previous authenticated frame's status or retry closure.
    return () => {
      if (currentSystem === snapshot) publishSystem(null);
    };
  }, [status, vm, vmStale, paused, online, hasZeroEnabledProviders, isSyncing, refetch]);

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
          <Mail size={18} strokeWidth={1.75} aria-hidden="true" />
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
