import type { DateTimeInput } from "@ai-chat-app/shared";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { FullDateTime } from "../time";
import { Button } from "../ui/button";
import { StatusBanner } from "./status-banner";

export interface FetchErrorViewProps {
  /** 初回取得失敗形（空状態と区別）または更新失敗形（保持表示の上） */
  readonly variant: "initial" | "update";
  /** 対象名（例：「プロジェクト」「会話」「ボード」） */
  readonly target: string;
  /** 更新失敗時の最終取得時刻 */
  readonly lastFetchedAt?: DateTimeInput | null;
  /** 補助説明（任意） */
  readonly detail?: string;
  readonly onRetry?: () => void;
  readonly retrying?: boolean;
  readonly retryLabel?: string;
  /** 更新失敗時に保持して表示する内容 */
  readonly children?: ReactNode;
  readonly className?: string;
}

/**
 * P11 取得失敗表示（仕上げ仕様 §2 原則 1・2）。
 * - initial: 「〈対象〉を取得できませんでした」＋「再取得」
 * - update: 「最新の〈対象〉を取得できません。最終取得 〈絶対日時〉」＋「再取得」（保持表示の上）
 */
export function FetchErrorView({
  variant,
  target,
  lastFetchedAt,
  detail,
  onRetry,
  retrying = false,
  retryLabel = "再取得",
  children,
  className,
}: FetchErrorViewProps) {
  const retryButton = onRetry ? (
    <Button variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
      {retrying ? "取得中…" : retryLabel}
    </Button>
  ) : null;

  if (variant === "initial") {
    return (
      <StatusBanner
        role="alert"
        title={`${target}を取得できませんでした`}
        titleTone="failed"
        actions={retryButton}
        className={cn("rounded-[var(--radius-md)]", className)}
      >
        {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
      </StatusBanner>
    );
  }

  return (
    <div className={cn("space-y-2", className)}>
      <StatusBanner
        role="alert"
        titleTone="failed"
        title={`最新の${target}を取得できません。`}
        actions={retryButton}
        className="rounded-[var(--radius-md)]"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          {lastFetchedAt ? (
            <span>
              最終取得 <FullDateTime value={lastFetchedAt} />
            </span>
          ) : null}
          {detail ? <span>{detail}</span> : null}
        </div>
      </StatusBanner>
      {children}
    </div>
  );
}
