import type { HTMLAttributes } from "react";
import { cn } from "../../lib/utils";

export type BadgeState = "idle" | "working" | "awaiting" | "failed" | "complete";

const STATE_STYLES: Readonly<
  Record<
    BadgeState,
    {
      readonly color: string;
      readonly backgroundColor: string;
      readonly borderColor: string;
    }
  >
> = {
  idle: {
    color: "var(--color-state-idle-foreground)",
    backgroundColor: "var(--color-state-idle-background)",
    borderColor: "color-mix(in srgb, var(--color-state-idle-foreground) 20%, transparent)",
  },
  working: {
    color: "var(--color-state-working-foreground)",
    backgroundColor: "var(--color-state-working-background)",
    borderColor: "color-mix(in srgb, var(--color-state-working-foreground) 20%, transparent)",
  },
  awaiting: {
    color: "var(--color-state-awaiting-foreground)",
    backgroundColor: "var(--color-state-awaiting-background)",
    borderColor: "color-mix(in srgb, var(--color-state-awaiting-foreground) 20%, transparent)",
  },
  failed: {
    color: "var(--color-state-failed-foreground)",
    backgroundColor: "var(--color-state-failed-background)",
    borderColor: "color-mix(in srgb, var(--color-state-failed-foreground) 20%, transparent)",
  },
  complete: {
    color: "var(--color-state-complete-foreground)",
    backgroundColor: "var(--color-state-complete-background)",
    borderColor: "color-mix(in srgb, var(--color-state-complete-foreground) 20%, transparent)",
  },
};

export interface StateBadgeProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  readonly state: BadgeState;
  /** 正規ラベル文言（色だけに依存させないため必須） */
  readonly label: string;
}

export function StateBadge({ state, label, className, style, ...props }: StateBadgeProps) {
  const tokenStyle = STATE_STYLES[state];

  return (
    <span
      data-state={state}
      className={cn(
        "inline-flex items-center gap-1 rounded-[var(--radius-full)] border px-2 py-0.5 text-xs font-medium leading-[var(--text-xs--line-height)] whitespace-nowrap",
        className,
      )}
      style={{
        color: tokenStyle.color,
        backgroundColor: tokenStyle.backgroundColor,
        borderColor: tokenStyle.borderColor,
        ...style,
      }}
      {...props}
    >
      {state === "failed" ? (
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          width="12"
          height="12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="size-3 shrink-0"
        >
          <circle cx="8" cy="8" r="6.5" />
          <path d="M8 4.75v3.75" />
          <circle cx="8" cy="11.25" r="0.5" fill="currentColor" stroke="none" />
        </svg>
      ) : null}
      {label}
    </span>
  );
}
