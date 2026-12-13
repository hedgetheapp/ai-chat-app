import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../../lib/utils";

export type StatusBannerTitleTone = "default" | "failed" | "awaiting";

const TITLE_TONE_CLASSES: Readonly<Record<StatusBannerTitleTone, string>> = {
  default: "text-foreground",
  failed: "text-state-failed-foreground",
  awaiting: "text-state-awaiting-foreground",
};

export interface StatusBannerProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  /** 帯の見出し（状態語のみに状態色の文字色を使う場合がある） */
  readonly title?: ReactNode;
  readonly titleTone?: StatusBannerTitleTone;
  /** 理由・補足説明 */
  readonly children?: ReactNode;
  /** 操作スロット（ボタンやリンク） */
  readonly actions?: ReactNode;
  readonly role?: "status" | "alert";
}

/**
 * P11 共通帯部品（仕上げ仕様 §2 原則 10）。
 * 状態色で全面を塗らず、中性色面（--color-surface）＋罫線（--color-border-strong）と
 * banner トークン余白で構成する。
 */
export function StatusBanner({
  title,
  titleTone = "default",
  children,
  actions,
  role = "status",
  className,
  ...props
}: StatusBannerProps) {
  return (
    <div
      role={role}
      className={cn(
        "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border border-border-strong bg-surface px-[var(--banner-padding-inline)] py-[var(--banner-padding-block)] text-sm text-foreground",
        className,
      )}
      {...props}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        {title ? <p className={cn("font-medium", TITLE_TONE_CLASSES[titleTone])}>{title}</p> : null}
        {children ? <div className="text-foreground">{children}</div> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}
