import { Slot } from "@radix-ui/react-slot";
import {
  type ButtonHTMLAttributes,
  cloneElement,
  type HTMLAttributes,
  isValidElement,
  type MouseEvent,
  type ReactNode,
} from "react";
import { cn } from "../../lib/utils";

export type ButtonVariant = "default" | "outline" | "ghost" | "destructive";
export type ButtonSize = "default" | "sm";

const VARIANT_CLASSES: Readonly<Record<ButtonVariant, string>> = {
  default:
    "bg-accent text-accent-foreground hover:bg-accent-hover active:bg-accent-active border border-transparent",
  outline:
    "border border-border-strong bg-surface text-foreground hover:bg-surface-subtle active:bg-border",
  ghost:
    "border border-transparent bg-transparent text-muted-foreground hover:bg-surface-subtle active:bg-accent-soft",
  destructive:
    "border border-destructive-border bg-destructive-background text-destructive-foreground hover:bg-destructive-hover active:bg-destructive-active active:text-foreground",
};

const SIZE_CLASSES: Readonly<Record<ButtonSize, string>> = {
  default: "min-h-10 px-4 py-2 text-base",
  sm: "min-h-8 px-3 py-1.5 text-sm",
};

const AS_CHILD_DISABLED_ERROR_MESSAGE =
  "Button に asChild と disabled を併用する場合、子要素には単一の DOM 要素のみ指定できます。";

function containsReactElement(node: ReactNode): boolean {
  if (isValidElement(node)) {
    return true;
  }
  if (Array.isArray(node)) {
    return node.some(containsReactElement);
  }
  return false;
}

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
  disabled,
  children,
  onClick,
  ...props
}: ButtonProps) {
  const baseClassName = cn(
    "inline-flex items-center justify-center gap-2 rounded-[var(--radius-pill)] font-medium whitespace-nowrap transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)] disabled:pointer-events-none ",
    VARIANT_CLASSES[variant],
    SIZE_CLASSES[size],
    className,
  );

  if (asChild && disabled) {
    const disabledClassName = cn(baseClassName, "pointer-events-none");
    const handleDisabledClick = (event: MouseEvent<HTMLElement>) => {
      event.preventDefault();
    };

    if (
      isValidElement<{
        className?: string;
        disabled?: boolean;
        href?: string;
        onClick?: (event: MouseEvent<HTMLElement>) => void;
        tabIndex?: number;
        "aria-disabled"?: boolean | "true" | "false";
        "data-ui-button-variant"?: ButtonVariant;
      }>(children)
    ) {
      if (typeof children.type !== "string") {
        throw new Error(AS_CHILD_DISABLED_ERROR_MESSAGE);
      }

      return cloneElement(children, {
        ...(props as Record<string, unknown>),
        ...(children.type === "button" ? { disabled: true } : {}),
        href: undefined,
        "aria-disabled": "true",
        "data-ui-button-variant": variant,
        tabIndex: -1,
        onClick: handleDisabledClick,
        className: cn(disabledClassName, children.props.className),
      });
    }

    if (Array.isArray(children) && containsReactElement(children)) {
      throw new Error(AS_CHILD_DISABLED_ERROR_MESSAGE);
    }

    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: disabled 時の非要素フォールバックでクリック抑止ハンドラのみを付与するため
      // biome-ignore lint/a11y/useKeyWithClickEvents: tabIndex=-1 かつ aria-disabled="true" でキーボード操作対象外のため
      <span
        {...(props as HTMLAttributes<HTMLSpanElement>)}
        aria-disabled="true"
        data-ui-button-variant={variant}
        tabIndex={-1}
        onClick={handleDisabledClick}
        className={disabledClassName}
      >
        {children}
      </span>
    );
  }

  const Comp = asChild ? Slot : "button";

  return (
    <Comp
      type={asChild ? undefined : type}
      disabled={disabled}
      onClick={onClick}
      className={baseClassName}
      {...props}
      data-ui-button-variant={variant}
    >
      {children}
    </Comp>
  );
}
