import type { HTMLAttributes } from "react";
import { cn } from "../../lib/utils";

export type PresenceStatus = "connected" | "stale" | "unavailable";

const DOT_COLORS: Readonly<Record<PresenceStatus, string>> = {
  connected: "var(--color-presence-connected)",
  stale: "var(--color-presence-stale)",
  unavailable: "var(--color-presence-unavailable)",
};

export interface PresenceDotProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  readonly status: PresenceStatus;
  /** 状態ラベル（ドット色だけに依存させないため必須） */
  readonly label: string;
  /** 状態取得失敗時の文言表示では failed 文字色を使用する（DESIGN.md §1） */
  readonly isError?: boolean;
}

export function PresenceDot({
  status,
  label,
  isError = false,
  className,
  ...props
}: PresenceDotProps) {
  return (
    <span
      data-presence={status}
      className={cn("inline-flex items-center gap-1.5 text-xs font-medium", className)}
      {...props}
    >
      <span
        aria-hidden="true"
        className="inline-block size-2 shrink-0 rounded-[var(--radius-full)]"
        style={{ backgroundColor: DOT_COLORS[status] }}
      />
      <span
        style={{
          color: isError ? "var(--color-state-failed-foreground)" : "var(--color-muted-foreground)",
        }}
      >
        {label}
      </span>
    </span>
  );
}
