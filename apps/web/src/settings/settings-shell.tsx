import { Link, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { cn } from "../lib/utils";
import { LogoutSection } from "./logout-dialog";

export interface SettingsShellProps {
  readonly children: ReactNode;
  readonly testId?: string;
  readonly standalone?: boolean;
  readonly headerAction?: ReactNode;
}

export function SettingsTabs({ beforeNavigate }: { readonly beforeNavigate?: () => boolean } = {}) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const tabs = [
    { to: "/settings/members", label: "メンバー名鑑" },
    { to: "/settings", label: "AI接続先" },
    { to: "/outbox", label: "送信箱" },
  ] as const;

  return (
    <nav
      aria-label="設定ナビゲーション"
      data-testid="settings-tabs"
      className="mt-3 flex flex-wrap gap-2"
    >
      {tabs.map(({ to, label }) => (
        <Link
          key={to}
          to={to}
          onClick={(event) => {
            if (to !== pathname && beforeNavigate && !beforeNavigate()) event.preventDefault();
          }}
          aria-current={pathname === to ? "page" : undefined}
          className={cn(
            "inline-flex min-h-[var(--size-touch-target-min)] items-center rounded-full border px-3 py-2 text-sm transition-colors",
            pathname === to
              ? "border-accent bg-surface font-semibold text-accent"
              : "border-transparent font-medium text-muted-foreground hover:bg-surface hover:text-foreground",
          )}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}

export function SettingsShell({
  children,
  testId,
  standalone = false,
  headerAction,
}: SettingsShellProps) {
  return (
    <div
      data-testid={testId ?? "settings-shell"}
      className="mx-auto w-full max-w-[var(--settings-content-max-width)]"
    >
      {!standalone && (
        <header className="mb-6 border-b border-border pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold text-foreground">設定</h2>
            {headerAction}
          </div>
          <SettingsTabs />
        </header>
      )}
      <div>{children}</div>
      {!standalone && <LogoutSection />}
    </div>
  );
}
