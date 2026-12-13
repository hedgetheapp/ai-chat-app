import { Slot } from "@radix-ui/react-slot";
import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/utils";

export type ButtonVariant = "default" | "outline" | "ghost";
export type ButtonSize = "default" | "sm";

const VARIANT_CLASSES: Readonly<Record<ButtonVariant, string>> = {
  default: "bg-accent text-accent-foreground hover:bg-accent-hover border border-transparent",
  outline: "border border-border-strong bg-surface text-foreground hover:bg-background",
  ghost: "border border-transparent bg-transparent text-foreground hover:bg-background",
};

const SIZE_CLASSES: Readonly<Record<ButtonSize, string>> = {
  default: "min-h-10 px-4 py-2 text-base",
  sm: "min-h-8 px-3 py-1.5 text-sm",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly asChild?: boolean;
}

export function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  type = "button",
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot : "button";

  return (
    <Comp
      type={asChild ? undefined : type}
      className={cn(
        "inline-flex items-center justify-center gap-2 rounded-[var(--radius-md)] font-medium whitespace-nowrap transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)] disabled:pointer-events-none disabled:opacity-50",
        VARIANT_CLASSES[variant],
        SIZE_CLASSES[size],
        className,
      )}
      {...props}
    />
  );
}
