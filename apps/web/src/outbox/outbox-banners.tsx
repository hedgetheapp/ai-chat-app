import { StatusBanner } from "../components/anomaly";
import { TimeWithSeconds } from "../components/time";
import { Button } from "../components/ui/button";
import type { OutboxSnapshot } from "../lib/outbox";
import {
  getNonRateLimitPauseReasons,
  isStorageEvicted,
  type OutboxGlobalPauseState,
} from "./model";

const bannerClassName = "rounded-none border-0 border-b bg-transparent px-0";

export type EvictedResyncStatus =
  | "idle"
  | "running"
  | "storage_failed"
  | "server_unconfirmed"
  | "succeeded";

export interface OutboxBannersProps {
  readonly snapshot: OutboxSnapshot;
  readonly globalPause: OutboxGlobalPauseState;
  readonly pendingCount: number;
  readonly pendingCountAvailable: boolean;
  readonly hasVisiblePendingEntries?: boolean;
  readonly nowMs: number;
  readonly canMutate: boolean;
  readonly isResumingProlonged: boolean;
  readonly prolongedResumeError: string | null;
  readonly isRetryingStorage: boolean;
  readonly evictedResyncStatus: EvictedResyncStatus;
  readonly onResumeProlongedFailure: () => void;
  readonly onRetryStorage: () => void;
  readonly onEvictedResync: () => void;
  readonly onReloadPage: () => void;
}

/**
 * S21 全体停止・異常状態の帯群（判断7・8、仕上げ §1・§2 原則 10）。
 * 認証停止帯は C1 共通フレーム側が主案内のため、S21 内には複製しない。
 */
export function OutboxBanners({
  snapshot,
  globalPause,
  pendingCount,
  pendingCountAvailable,
  hasVisiblePendingEntries = pendingCountAvailable && pendingCount > 0,
  nowMs,
  canMutate,
  isResumingProlonged,
  prolongedResumeError,
  isRetryingStorage,
  evictedResyncStatus,
  onResumeProlongedFailure,
  onRetryStorage,
  onEvictedResync,
  onReloadPage,
}: OutboxBannersProps) {
  const showRateLimit = globalPause.isRateLimited && globalPause.rateLimitUntil !== null;
  const showProlonged = globalPause.isProlongedPaused;
  const showLockUnavailable = snapshot.lockStatus === "unavailable";
  const showVersionOutdated = snapshot.storageStatus === "version_outdated";
  const showQuotaExceeded = snapshot.storageStatus === "quota_exceeded";
  const showWriteError = snapshot.storageStatus === "write_error";
  const showStorageEvicted = isStorageEvicted(snapshot);
  const isEvictedResyncError =
    evictedResyncStatus === "storage_failed" || evictedResyncStatus === "server_unconfirmed";
  const showEvictedResyncResult = evictedResyncStatus === "succeeded" || isEvictedResyncError;
  const nonRateLimitStopReasons = showRateLimit
    ? getNonRateLimitPauseReasons(snapshot, globalPause)
    : [];
  const prolongedCoexistingStops: string[] = [];
  if (globalPause.isAuthPaused) prolongedCoexistingStops.push("再ログイン");
  if (globalPause.isRateLimited) prolongedCoexistingStops.push("送信制限の解除");

  if (
    !hasVisiblePendingEntries &&
    !showRateLimit &&
    !showProlonged &&
    !showLockUnavailable &&
    !showVersionOutdated &&
    !showQuotaExceeded &&
    !showWriteError &&
    !showStorageEvicted &&
    !showEvictedResyncResult
  ) {
    return null;
  }

  return (
    <div className="flex flex-col gap-2" data-testid="outbox-banners">
      {hasVisiblePendingEntries && (
        <p
          className="border-b border-border pb-2 text-xs text-foreground"
          data-testid="outbox-pending-explanation"
        >
          通信断やエラーなどで送信が完了していないメッセージは、この一覧で確認できます。
        </p>
      )}
      {/* 429 送信制限帯 */}
      {showRateLimit && globalPause.rateLimitUntil !== null ? (
        <StatusBanner
          role="status"
          title="送信制限中"
          titleTone="awaiting"
          data-testid="outbox-banner-rate-limit"
          className={bannerClassName}
        >
          <p>
            送信制限のため、全会話の送信を一時停止しています。送信制限の解除時刻：
            <TimeWithSeconds value={globalPause.rateLimitUntil} now={nowMs} />
            {pendingCountAvailable ? `（滞留 ${pendingCount}件）` : "（件数利用不可）"}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {nonRateLimitStopReasons.length === 0
              ? "回数による自動打ち切りはありません。送信制限の解除時刻の到達後に自動で再開します。"
              : `回数による自動打ち切りはありません。送信制限の解除だけでは再開されません（別途、${nonRateLimitStopReasons.join("・")}が必要です）。`}
          </p>
        </StatusBanner>
      ) : null}

      {/* 長期障害による一時停止帯 */}
      {showProlonged ? (
        <StatusBanner
          role="alert"
          title="自動再送を一時停止中"
          titleTone="failed"
          data-testid="outbox-banner-prolonged-failure"
          className={bannerClassName}
          actions={
            <Button
              variant="default"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={!canMutate || isResumingProlonged}
              onClick={onResumeProlongedFailure}
            >
              送信を再開する
            </Button>
          }
        >
          <p>
            障害が続いたため、自動再送を一時停止しています。通信やサーバーの復旧を確認してから再開してください。この操作で解除できるのは長期停止のみです。
          </p>
          {prolongedCoexistingStops.length > 0 ? (
            <p className="mt-0.5 text-xs text-muted-foreground">
              他の停止が併存しているため、再開には別途、{prolongedCoexistingStops.join("・")}
              も必要です。
            </p>
          ) : null}
          {prolongedResumeError ? (
            <p className="mt-1 text-xs font-medium text-state-failed-foreground" role="alert">
              {prolongedResumeError}
            </p>
          ) : null}
        </StatusBanner>
      ) : null}

      {/* Web Locks 利用不可帯 */}
      {showLockUnavailable ? (
        <StatusBanner
          role="alert"
          title="送信を停止しています"
          titleTone="failed"
          data-testid="outbox-banner-lock-unavailable"
          className={bannerClassName}
        >
          <p>
            このブラウザ環境では複数タブ間の送信調停（Web
            Locks）を利用できないため、送信を停止しています。読み出せる送信箱の内容のみ表示しています（PC
            Chrome または Android Chrome で同じ保存領域を開くと処理を再開できます）。
          </p>
        </StatusBanner>
      ) : null}

      {/* スキーマ更新による旧タブ停止帯 */}
      {showVersionOutdated ? (
        <StatusBanner
          role="alert"
          title="このタブでの送信を停止しました"
          titleTone="failed"
          data-testid="outbox-banner-version-outdated"
          className={bannerClassName}
          actions={
            <Button
              variant="default"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              onClick={onReloadPage}
            >
              再読み込み
            </Button>
          }
        >
          <p>
            アプリの更新により、このタブでの新規書き込みと送信を停止しました。ページを再読み込みしてください。
          </p>
        </StatusBanner>
      ) : null}

      {/* 容量超過帯 */}
      {showQuotaExceeded ? (
        <StatusBanner
          role="alert"
          title="保存容量が不足しています"
          titleTone="failed"
          data-testid="outbox-banner-quota-exceeded"
          className={bannerClassName}
          actions={
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={isRetryingStorage}
              onClick={onRetryStorage}
            >
              再試行
            </Button>
          }
        >
          <p>
            端末の保存容量が不足しているため、送信箱を更新できません。端末の空き容量を確保してから再試行してください（未達メッセージは自動破棄されません）。
          </p>
        </StatusBanner>
      ) : null}

      {/* 書込失敗帯 */}
      {showWriteError ? (
        <StatusBanner
          role="alert"
          title="送信箱の更新に失敗しました"
          titleTone="failed"
          data-testid="outbox-banner-write-error"
          className={bannerClassName}
          actions={
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={isRetryingStorage}
              onClick={onRetryStorage}
            >
              再試行
            </Button>
          }
        >
          <p>端末の保存領域への書き込みに失敗しました。再試行してください。</p>
        </StatusBanner>
      ) : null}

      {/* 保存領域の消失帯 */}
      {showStorageEvicted ? (
        <StatusBanner
          role="alert"
          title="送信箱データの消失を検出しました"
          titleTone="failed"
          data-testid="outbox-banner-storage-evicted"
          className={bannerClassName}
          actions={
            <Button
              variant="outline"
              size="sm"
              className="min-h-[var(--size-touch-target-min)]"
              disabled={evictedResyncStatus === "running"}
              onClick={onEvictedResync}
            >
              再取得
            </Button>
          }
        >
          <p>
            端末に保存されていた送信箱データが消失しました。端末にのみ残っていた未達メッセージは復元できません。
          </p>
        </StatusBanner>
      ) : null}

      {/* 消失時の確定一覧再取得結果（帯とは独立して別行表示・判断8・判断変更3） */}
      {showEvictedResyncResult ? (
        <StatusBanner
          role={isEvictedResyncError ? "alert" : "status"}
          data-testid="outbox-evicted-resync-result"
          className={bannerClassName}
          actions={
            isEvictedResyncError ? (
              <Button
                variant="outline"
                size="sm"
                className="min-h-[var(--size-touch-target-min)]"
                onClick={onEvictedResync}
              >
                再取得
              </Button>
            ) : undefined
          }
        >
          <p>
            {evictedResyncStatus === "succeeded"
              ? "サーバーの確定一覧を再取得しました"
              : evictedResyncStatus === "server_unconfirmed"
                ? "端末の保存状態は復旧しましたが、サーバーの確定一覧は未確認です"
                : "端末の保存状態を復旧できなかったため、サーバーの確定一覧を再取得できませんでした"}
          </p>
        </StatusBanner>
      ) : null}
    </div>
  );
}
