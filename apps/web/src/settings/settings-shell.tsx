import { Link, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { cn } from "../lib/utils";
import { LogoutSection } from "./logout-dialog";

export interface SettingsShellProps {
  readonly children: ReactNode;
  readonly testId?: string;
}

/**
 * 設定系共通シェル（T-21 設計判断 1・8）。
 * - `/settings`（接続設定）・`/settings/setup`（初回セットアップ）・`/settings/members`（メンバー名鑑）で共用
 * - タブはルート連動。S2（`/settings/setup`）ではどちらのタブも選択状態にしない
 * - 末尾に控えめな副操作としてログアウトを配置
 */
export function SettingsShell({ children, testId }: SettingsShellProps) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  const isProvidersTab = pathname === "/settings";
  const isMembersTab = pathname === "/settings/members";

  return (
    <div
      data-testid={testId ?? "settings-shell"}
      className="mx-auto w-full max-w-[var(--settings-content-max-width)]"
    >
      <header className="mb-6 border-b border-border pb-3">
        <h2 className="text-lg font-semibold text-foreground">設定</h2>
        <nav
          aria-label="設定ナビゲーション"
          data-testid="settings-tabs"
          className="mt-3 flex flex-wrap gap-2"
        >
          <Link
            to="/settings"
            aria-current={isProvidersTab ? "page" : undefined}
            className={cn(
              "inline-flex min-h-[var(--size-touch-target-min)] items-center rounded-[var(--radius-md)] border px-3 py-2 text-sm transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
              isProvidersTab
                ? "border-accent bg-surface font-semibold text-accent"
                : "border-transparent font-medium text-muted-foreground hover:bg-surface hover:text-foreground",
            )}
          >
            接続設定
          </Link>
          <Link
            to="/settings/members"
            aria-current={isMembersTab ? "page" : undefined}
            className={cn(
              "inline-flex min-h-[var(--size-touch-target-min)] items-center rounded-[var(--radius-md)] border px-3 py-2 text-sm transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
              isMembersTab
                ? "border-accent bg-surface font-semibold text-accent"
                : "border-transparent font-medium text-muted-foreground hover:bg-surface hover:text-foreground",
            )}
          >
            メンバー名鑑
          </Link>
        </nav>
      </header>

      <div>{children}</div>

      <LogoutSection />
    </div>
  );
}
