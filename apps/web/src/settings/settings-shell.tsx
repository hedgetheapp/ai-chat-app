import { Link, useRouterState } from "@tanstack/react-router";
import { Activity, CircleUserRound, ContactRound, PlugZap, Send, Users } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useSyncExternalStore } from "react";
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

// 同じ React コミットでルートごとにシェルが付け替わる場合も、入る面には開始値が必要。
// マーカーはそのコミット限り。初回表示や設定外からの再入場では遷移を作らない。
const leavingSettingsPane = new WeakMap<Document, { detail: boolean }>();

function usePaneGroup(detail: boolean, standalone: boolean) {
  const groupRef = useRef<HTMLDivElement>(null);
  const committedDetail = useRef(detail);

  useLayoutEffect(() => {
    committedDetail.current = detail;
  }, [detail]);

  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group || standalone) return;
    const doc = group.ownerDocument;
    const previous = leavingSettingsPane.get(doc);
    leavingSettingsPane.delete(doc);
    const view = doc.defaultView;
    if (
      previous &&
      previous.detail !== committedDetail.current &&
      view?.matchMedia?.("(width < 960px) and (prefers-reduced-motion: no-preference)").matches
    ) {
      const incoming = group.querySelector<HTMLElement>('[data-settings-active="true"]');
      if (incoming) {
        // 新しい DOM には遷移前の computed style がない。開始値だけを確定し、
        // 実際の補間・時間・幅変更時の打ち切りは通常の CSS と同じ経路に戻す。
        incoming.style.transition = "none";
        incoming.style.opacity = "0";
        incoming.getBoundingClientRect();
        incoming.style.removeProperty("transition");
        incoming.style.removeProperty("opacity");
      }
    }
    return () => {
      const marker = { detail: committedDetail.current };
      leavingSettingsPane.set(doc, marker);
      queueMicrotask(() => {
        if (leavingSettingsPane.get(doc) === marker) leavingSettingsPane.delete(doc);
      });
    };
  }, [standalone]);

  return groupRef;
}

// 非表示面は遷移中も描画するが、通常フローと入力対象からは切り離す。
// visibility は opacity と一緒に切り替え、退場中に display:none で消さない。
const paneTransition =
  "transition-[opacity,visibility] ease-[var(--ease-standard,cubic-bezier(0.2,0,0,1))] motion-reduce:transition-none min-[960px]:transition-none";
const activePane = "visible opacity-100";
const inactivePane =
  "pointer-events-none invisible absolute inset-0 overflow-clip opacity-0 min-[960px]:pointer-events-auto min-[960px]:visible min-[960px]:static min-[960px]:overflow-visible min-[960px]:opacity-100";

export function SettingsShell({
  children,
  testId,
  standalone = false,
  headerAction,
}: SettingsShellProps) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // 狭い画面では、カテゴリ配下のルートが開いているときだけ詳細を出す（それ以外は一覧）
  const isDetailActive = pathname !== SETTINGS_INDEX_PATH;
  const desktop = useSyncExternalStore(subscribeDesktop, readDesktop, readDesktopServer);
  const groupRef = usePaneGroup(isDetailActive, standalone);
  const listInert = !desktop && isDetailActive;
  const detailInert = !desktop && !isDetailActive;
  const duration = isDetailActive ? "duration-[180ms]" : "duration-[140ms]";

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
        <div
          ref={groupRef}
          className="relative min-[960px]:static min-[960px]:grid min-[960px]:grid-cols-[minmax(180px,240px)_minmax(0,1fr)] min-[960px]:items-start min-[960px]:gap-6"
        >
          <div
            data-testid="settings-category-list"
            data-settings-active={!isDetailActive}
            aria-hidden={listInert || undefined}
            ref={(node) => {
              node?.toggleAttribute("inert", listInert);
            }}
            className={cn(paneTransition, duration, isDetailActive ? inactivePane : activePane)}
          >
            <SettingsTabs />
          </div>
          <div
            data-testid="settings-detail"
            data-settings-active={isDetailActive}
            aria-hidden={detailInert || undefined}
            ref={(node) => {
              node?.toggleAttribute("inert", detailInert);
            }}
            className={cn(
              "min-w-0",
              paneTransition,
              duration,
              isDetailActive ? activePane : inactivePane,
            )}
          >
            {children}
          </div>
        </div>
      )}
    </div>
  );
}
