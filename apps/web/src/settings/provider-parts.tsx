import { StandardDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import { CONNECTION_CHECK_FAILURE_LABELS } from "./format";
import type { BinaryFlag, ConnectionCheckState, EnableActionFeedback } from "./types";

export interface ProviderOperationalBadgeProps {
  readonly isEnabled: BinaryFlag;
}

/**
 * 接続の運用状態バッジ（設定 §1：有効＝complete 色、無効＝idle 色）。
 */
export function ProviderOperationalBadge({ isEnabled }: ProviderOperationalBadgeProps) {
  return isEnabled === 1 ? (
    <StateBadge state="complete" label="有効" />
  ) : (
    <StateBadge state="idle" label="無効" />
  );
}

export interface ProviderConnectionCheckStatusProps {
  readonly state: ConnectionCheckState;
  readonly testId?: string;
  readonly compact?: boolean;
}

/**
 * 接続確認結果の分離表示（設定 §1・判断 5）。
 * 運用状態とは別枠・別ラベル（項目名「接続確認：」）で表示する。
 */
export function ProviderConnectionCheckStatus({
  state,
  testId,
  compact = false,
}: ProviderConnectionCheckStatusProps) {
  return (
    <div data-testid={testId} className={compact ? "text-xs text-muted-foreground" : "text-sm"}>
      <span className="text-muted-foreground">接続確認：</span>
      {state.status === "unchecked" ? (
        <span className="text-muted-foreground">未確認</span>
      ) : state.status === "checking" ? (
        <span className="text-muted-foreground">確認中…</span>
      ) : state.status === "ok" ? (
        <span className="text-foreground">
          接続確認済み（
          <StandardDateTime value={state.checkedAt} />）
        </span>
      ) : state.status === "failed" ? (
        <span className="text-[var(--color-state-failed-foreground)]">
          確認失敗（
          <StandardDateTime value={state.checkedAt} />
          ）— {CONNECTION_CHECK_FAILURE_LABELS[state.reason]}
        </span>
      ) : (
        // 結果を取得できなかった状態は、サーバー側の確認失敗と分けて表示する（I-2）
        <span className="text-muted-foreground">
          接続確認の結果を取得できませんでした
          {state.previous ? (
            <>
              （前回：
              {state.previous.status === "ok" ? (
                <>
                  接続確認済み（
                  <StandardDateTime value={state.previous.checkedAt} />）
                </>
              ) : (
                <>
                  確認失敗（
                  <StandardDateTime value={state.previous.checkedAt} />
                  ）— {CONNECTION_CHECK_FAILURE_LABELS[state.previous.reason]}
                </>
              )}
              ）
            </>
          ) : null}
        </span>
      )}
    </div>
  );
}

export interface ProviderEnableFeedbackProps {
  readonly feedback: EnableActionFeedback;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
}

/**
 * 有効化操作の結果表示（409 陳腐化・通信失敗／5xx 結果不明・認証／確定拒否）
 * （判断 7・設定 §9・R2-3）。
 * 状態確認ボタンは「成否不明」の場合だけ出す。認証切れ・認可拒否は再ログイン、
 * 確定拒否は受け付けられなかった旨を、それぞれ成否不明と分けて案内する。
 */
export function ProviderEnableFeedback({
  feedback,
  refreshing,
  onRefresh,
}: ProviderEnableFeedbackProps) {
  if (
    feedback.status !== "stale" &&
    feedback.status !== "unknown" &&
    feedback.status !== "auth" &&
    feedback.status !== "rejected"
  ) {
    return null;
  }

  return (
    <div
      role="alert"
      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border-strong bg-background px-3 py-2 text-xs"
    >
      <p className="text-[var(--color-state-failed-foreground)]">{feedback.message}</p>
      {feedback.status === "unknown" ? (
        <Button variant="outline" size="sm" onClick={onRefresh} disabled={refreshing}>
          {refreshing ? "確認中…" : "最新状態を確認する"}
        </Button>
      ) : null}
    </div>
  );
}
