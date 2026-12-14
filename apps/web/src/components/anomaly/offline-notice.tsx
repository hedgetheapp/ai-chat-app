import type { DateTimeInput } from "@ai-chat-app/shared";
import { FullDateTime } from "../time";
import { StatusBanner } from "./status-banner";

export interface OfflineNoticeProps {
  /** 対象領域名を指定すると領域形（「オフライン。前回取得した〈対象〉を表示中」）、省略すると C1 全体帯形 */
  readonly target?: string;
  /** 前回取得時刻（領域形で使用） */
  readonly lastFetchedAt?: DateTimeInput | null;
  readonly className?: string;
}

/**
 * P11 オフライン表示（仕上げ仕様 §2 原則 4）。
 * 端末のネットワーク切断を VM 報告期限切れと独立して表示する。
 */
export function OfflineNotice({ target, lastFetchedAt, className }: OfflineNoticeProps) {
  if (!target) {
    return (
      <StatusBanner role="status" className={className} data-testid="offline-banner">
        <p className="font-medium text-foreground">ネットワークに接続できません</p>
      </StatusBanner>
    );
  }

  return (
    <StatusBanner role="status" className={className} data-testid="offline-notice">
      <p className="font-medium text-foreground">オフライン。前回取得した{target}を表示中</p>
      {lastFetchedAt ? (
        <p className="text-xs text-muted-foreground">
          最終取得 <FullDateTime value={lastFetchedAt} />
        </p>
      ) : null}
    </StatusBanner>
  );
}
