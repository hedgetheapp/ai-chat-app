import { OfflineNotice, StatusBanner } from "../../components/anomaly";
import { getAuthPausedBannerMessage } from "../auth-paused-banner";
import type { OutboxPendingViewState } from "../outbox-context";
import { formatOutboxPendingLabel } from "../outbox-status-link";

export type Scenario = "healthy" | "vm" | "auth" | "api" | "cold" | "providers";
export const scenarios: Record<Scenario, string> = {
  healthy: "正常",
  vm: "VM応答途絶",
  auth: "認証停止",
  api: "取得失敗（前回値あり）",
  cold: "初回取得失敗",
  providers: "接続先なし",
};
// These are already-evaluated fixture outcomes: no second heartbeat threshold,
// auth detector, timer, real fetch or IndexedDB engine in the preview.
export interface PreviewStatus {
  runnerLabel?: string;
  browserOnline: boolean;
  lastGood: string | null;
  vmMinutes: number | null;
  paused: boolean;
  count: number | null;
  pending: OutboxPendingViewState;
  vmOffline: boolean;
  noProviders: boolean;
  failed: boolean;
  cold: boolean;
}
export function fixture(
  scenario: Scenario,
  pausedOverride = false,
  pendingOverride = false,
): PreviewStatus {
  const paused = scenario === "auth" || pausedOverride;
  const count = paused ? 2 : pendingOverride ? 1 : 0;
  const pending: OutboxPendingViewState = { status: "ready", state: { available: true, count } };
  return {
    browserOnline: true,
    lastGood: scenario === "cold" ? null : "10:24",
    vmMinutes: 8 as number | null,
    paused,
    count: count as number | null,
    pending,
    vmOffline: scenario === "vm",
    noProviders: scenario === "providers",
    failed: scenario === "api" || scenario === "cold",
    cold: scenario === "cold",
  };
}
export function PendingButton({ model, open }: { model: PreviewStatus; open: () => void }) {
  if (!model.paused && (model.count === null || model.count < 1)) return null;
  return (
    <button
      type="button"
      className="c1-badge"
      onClick={open}
      aria-label={formatOutboxPendingLabel(model.pending, false)}
    >
      送信箱 {model.count ?? "確認中"}
    </button>
  );
}
export function Notices({
  model,
  retry,
  login,
  settings,
}: {
  model: PreviewStatus;
  retry: () => void;
  login: () => void;
  settings: () => void;
}) {
  return (
    <section className="c1-notices" aria-label="接続のお知らせ">
      {!model.browserOnline && <OfflineNotice />}
      {model.vmOffline && (
        <StatusBanner role="status" className="c1-amber">
          実行側VMがオフラインです（最終応答{" "}
          {model.vmMinutes === null ? "不明" : model.vmMinutes + "分前"}
          ）。入力・閲覧はそのまま続けられます。
        </StatusBanner>
      )}
      {model.paused && (
        <StatusBanner
          role="status"
          className="c1-amber"
          actions={
            <button type="button" onClick={login}>
              再ログイン
            </button>
          }
        >
          認証が期限切れのため送信を停止しています（未達{" "}
          {model.count === null ? "確認中" : model.count + "件"}）。
          <span className="c1-sr">{getAuthPausedBannerMessage(model.pending).text}</span>
        </StatusBanner>
      )}
      {model.noProviders && (
        <StatusBanner
          role="status"
          className="c1-amber"
          actions={
            <button type="button" onClick={settings}>
              設定を確認
            </button>
          }
        >
          有効なAI接続先がありません。
        </StatusBanner>
      )}
      {model.failed && (
        <div role="status" className="c1-note">
          {model.cold
            ? "初回取得に失敗・状態は未取得です"
            : "最新状態の取得に失敗（最終取得 " + (model.lastGood ?? "不明") + "）"}{" "}
          <button type="button" className="c1-link" onClick={retry}>
            再試行
          </button>
        </div>
      )}
    </section>
  );
}
