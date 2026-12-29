import { Link, useRouterState } from "@tanstack/react-router";
import { Activity, CircleUserRound, ContactRound, PlugZap, Send, Users } from "lucide-react";
import { type ReactNode, useSyncExternalStore } from "react";
import { useOutboxPendingCount } from "../frame";
import { cn } from "../lib/utils";

/** 設定のトップ（カテゴリ一覧）を表すパス。狭い画面ではこのパスのときだけ一覧を出す。 */
const SETTINGS_INDEX_PATH = "/settings";

export interface SettingsShellProps {
  readonly children: ReactNode;
  readonly testId?: string;
  readonly standalone?: boolean;
  readonly headerAction?: ReactNode;
}

const SETTINGS_CATEGORIES = [
  { to: "/settings/members", label: "メンバー", Icon: Users },
  { to: "/settings/roles", label: "役割", Icon: ContactRound },
  { to: "/settings/providers", label: "AI接続", Icon: PlugZap },
  { to: "/outbox", label: "送信箱", Icon: Send },
  { to: "/settings/account", label: "アカウント", Icon: CircleUserRound },
  { to: "/settings/account", label: "稼働情報", Icon: Activity, hash: "account-system" },
] as const;

// 「稼働情報」行は Android の設定トップ（狭幅の一覧）だけの補助入口（U-31 案1）。
// PC の設定ナビ（左カラム）には足さない。幅の判定は board-view と同じ matchMedia 形。
function desktopQuery() {
  return typeof window !== "undefined" ? window.matchMedia?.("(min-width: 960px)") : undefined;
}
function subscribeDesktop(listener: () => void) {
  const query = desktopQuery();
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
}
const readDesktop = () => desktopQuery()?.matches ?? true;
const readDesktopServer = () => true;

export function SettingsTabs({ beforeNavigate }: { readonly beforeNavigate?: () => boolean } = {}) {
  const desktop = useSyncExternalStore(subscribeDesktop, readDesktop, readDesktopServer);
  const categories = SETTINGS_CATEGORIES.filter((category) => !("hash" in category) || !desktop);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const locationHash = useRouterState({ select: (s) => s.location.hash.replace(/^#/, "") });
  const pendingCount = useOutboxPendingCount();
  // 未達件数が確定していて 1 件以上のときだけバッジを出す（件数は捏造しない）
  const outboxCount =
    pendingCount.status === "ready" && pendingCount.state.available && pendingCount.state.count > 0
      ? pendingCount.state.count
      : null;

  return (
    <nav
      aria-label="設定ナビゲーション"
      data-testid="settings-tabs"
      className="grid overflow-hidden rounded-[12px] border border-border bg-background min-[960px]:mt-0"
    >
      {categories.map((category) => {
        const { to, label, Icon } = category;
        const hash = "hash" in category ? category.hash : undefined;
        // 「稼働情報」行が表示対象に無い幅（PC）では、その hash の現在地は
        // 同じ pathname の「アカウント」行が引き受ける（表示対象と現在地判定の対応）。
        const isCurrent =
          (pathname === to &&
            (to !== "/settings/account" ||
              (hash ? locationHash === hash : locationHash !== "account-system" || desktop))) ||
          (to === "/settings/providers" && pathname === SETTINGS_INDEX_PATH);
        return (
          <Link
            key={label}
            to={to}
            hash={hash}
            onClick={(event) => {
              if (to !== pathname && beforeNavigate && !beforeNavigate()) event.preventDefault();
            }}
            aria-current={isCurrent ? "page" : undefined}
            className={cn(
              "flex h-[48px] w-full min-w-0 items-center gap-2 px-3 text-left text-sm transition-colors",
              isCurrent
                ? "bg-surface font-semibold text-accent"
                : "font-medium text-muted-foreground hover:bg-surface hover:text-foreground",
            )}
          >
            <Icon aria-hidden="true" strokeWidth={1.75} className="size-[18px] shrink-0" />
            <span className="min-w-0 flex-1 truncate">{label}</span>
            {to === "/outbox" && outboxCount !== null ? (
              <span
                role="img"
                data-testid="settings-outbox-count"
                aria-label={`未達${outboxCount}件`}
                className="shrink-0 rounded-full bg-amber-100 px-2 text-xs font-semibold leading-5 text-amber-900"
              >
                {outboxCount}
              </span>
            ) : null}
            <span aria-hidden="true" className="shrink-0 text-muted-foreground">
              ›
            </span>
          </Link>
        );
      })}
    </nav>
  );
}

export function SettingsShell({
  children,
  testId,
  standalone = false,
  headerAction,
}: SettingsShellProps) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // 狭い画面では、カテゴリ配下のルートが開いているときだけ詳細を出す（それ以外は一覧）
  const isDetailActive = pathname !== SETTINGS_INDEX_PATH;

  return (
    <div
      data-testid={testId ?? "settings-shell"}
      className="mx-auto w-full max-w-[var(--settings-content-max-width)]"
    >
      {!standalone && (
        <header className="mb-6 border-b border-border pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="hidden text-lg font-semibold text-foreground min-[960px]:block">設定</h2>
            {headerAction}
          </div>
        </header>
      )}
      {standalone ? (
        <div>{children}</div>
      ) : (
        <div className="min-[960px]:grid min-[960px]:grid-cols-[minmax(180px,240px)_minmax(0,1fr)] min-[960px]:items-start min-[960px]:gap-6">
          <div
            data-testid="settings-category-list"
            className={cn(
              "transition-opacity motion-reduce:transition-none",
              isDetailActive
                ? "hidden duration-[140ms] min-[960px]:block"
                : "block duration-[180ms]",
            )}
          >
            <SettingsTabs />
          </div>
          <div
            data-testid="settings-detail"
            className={cn(
              "min-w-0 transition-opacity motion-reduce:transition-none",
              isDetailActive
                ? "block duration-[180ms]"
                : "max-[959px]:hidden duration-[140ms] min-[960px]:block",
            )}
          >
            {children}
          </div>
        </div>
      )}
    </div>
  );
}
