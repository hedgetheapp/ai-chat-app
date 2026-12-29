import { CircleAlert } from "lucide-react";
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
    color: "var(--color-state-awaiting-label)",
    backgroundColor: "var(--color-state-awaiting-background)",
    borderColor: "var(--color-state-awaiting-border)",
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
        <CircleAlert
          aria-hidden="true"
          size={12}
          strokeWidth={1.75}
          color="currentColor"
          className="size-3 shrink-0"
        />
      ) : null}
      {label}
    </span>
  );
}
