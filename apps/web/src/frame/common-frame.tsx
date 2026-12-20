import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { OfflineNotice, StatusBanner } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { WindowHost } from "../windows";
import { AuthPausedBanner } from "./auth-paused-banner";
import {
  BackIcon,
  ChatBubbleIcon,
  ChecklistIcon,
  ChevronDownIcon,
  FolderIcon,
  SettingsIcon,
} from "./nav-icons";
import { useOnlineStatus } from "./online-status";
import { useOutboxPendingCount } from "./outbox-context";
import { OutboxStatusLink } from "./outbox-status-link";
import { ProjectSwitcherSheet, SidebarProjectSwitcher } from "./project-switcher";
import { useProjects } from "./projects-context";
import { useProvidersStatus } from "./providers-status";
import { useRunnerStatus } from "./runner-status";
import { RunnerStatusIndicator } from "./runner-status-indicator";

const APP_DISPLAY_TITLE = "議場";

function extractProjectIdFromPath(pathname: string): string | null {
  const match = /^\/projects\/([^/]+)/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function getScreenHeading(pathname: string, projectName: string | null): string {
  if (pathname === "/") return "メイン会話";
  if (pathname.startsWith("/projects/")) return projectName ?? "プロジェクト";
  if (pathname === "/tasks") return "タスク";
  if (pathname === "/settings" || pathname.startsWith("/settings/")) return "設定";
  if (pathname === "/outbox") return "送信箱";
  if (pathname === "/documents/unaffiliated") return "未所属ノート";
  if (pathname.startsWith("/documents/")) return "ドキュメント";
  return APP_DISPLAY_TITLE;
}

const RouteBackSlot = createContext<HTMLDivElement | null | undefined>(undefined);
const ConversationActionsSlot = createContext<HTMLDivElement | null | undefined>(undefined);

/** ルート形だけが、既存の戻り先を変更せず共通ヘッダーに操作を置く。 */
export function FrameRouteBack({ onBack }: { readonly onBack: () => void }) {
  const slot = useContext(RouteBackSlot);
  const button = (
    <button
      type="button"
      aria-label="戻る"
      data-testid="c1-route-back"
      onClick={onBack}
      className="inline-flex size-[var(--size-touch-target-min)] items-center justify-center rounded-[var(--radius-md)] hover:bg-background"
    >
      <BackIcon className="size-5" />
    </button>
  );
  if (slot === undefined) return button;
  return slot ? createPortal(button, slot) : null;
}

/** S8/S9 会話を載せるルート専用。タブ列・本文とは別の固定位置。 */
export function FrameConversationActions({ children }: { readonly children: ReactNode }) {
  const slot = useContext(ConversationActionsSlot);
  if (slot === undefined) return <>{children}</>;
  return slot ? createPortal(children, slot) : null;
}

/**
 * C1 共通フレーム（骨格仕様 §1・§2・§7、仕上げ仕様 §1・§2、設定仕様 §1）。
 * `/login`（S1）のみ単独画面として C1 外枠なしで描画する。
 */
export function CommonFrame() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();

  const isLoginRoute = pathname === "/login";
  const routeProjectId = extractProjectIdFromPath(pathname);
  const isProjectRoute = routeProjectId !== null;
  const isConversationWorkspace = pathname === "/" || /^\/projects\/[^/]+\/?$/.test(pathname);

  const { currentProjectId, projects, setCurrentProjectId } = useProjects();
  const routeProject = projects.find((p) => p.id === routeProjectId);
  const pendingCount = useOutboxPendingCount();
  const isOnline = useOnlineStatus();
  const {
    status: runnerStatus,
    isSyncing: runnerSyncing,
    refetch: refetchRunner,
  } = useRunnerStatus();
  const { hasZeroEnabledProviders } = useProvidersStatus(pathname);

  const [sidebarProjectsOpen, setSidebarProjectsOpen] = useState(true);
  const [androidSheetOpen, setAndroidSheetOpen] = useState(false);
  const [routeBackSlot, setRouteBackSlot] = useState<HTMLDivElement | null>(null);
  const [conversationActionsSlot, setConversationActionsSlot] = useState<HTMLDivElement | null>(
    null,
  );
  const projectSidebarTrigger = useRef<HTMLButtonElement | null>(null);

  // URL のプロジェクト ID と現在選択中プロジェクトを同期（設計判断 11）
  useEffect(() => {
    if (routeProjectId && routeProjectId !== currentProjectId) {
      setCurrentProjectId(routeProjectId);
    }
  }, [routeProjectId, currentProjectId, setCurrentProjectId]);

  if (isLoginRoute) {
    return <Outlet />;
  }

  const heading = getScreenHeading(pathname, routeProject?.name ?? null);
  const isArchivedCurrentProject = isProjectRoute && routeProject?.status === "archived";

  const openProjectSwitcherFromTitle = () => {
    // 広幅は既存のサイドバー、狭幅は既存の選択シート。同じ一覧と選択処理を使う。
    if (projectSidebarTrigger.current?.getClientRects().length) {
      setSidebarProjectsOpen(true);
      projectSidebarTrigger.current.focus();
    } else {
      setAndroidSheetOpen(true);
    }
  };

  const handlePcProjectsNavClick = () => {
    if (currentProjectId) {
      void navigate({
        to: "/projects/$projectId",
        params: { projectId: currentProjectId },
      });
    } else {
      setSidebarProjectsOpen(true);
    }
  };

  const handleAndroidProjectsNavClick = () => {
    if (currentProjectId && !isProjectRoute) {
      void navigate({
        to: "/projects/$projectId",
        params: { projectId: currentProjectId },
      });
    } else {
      setAndroidSheetOpen(true);
    }
  };

  return (
    <div
      className={cn(
        "flex min-h-dvh bg-background text-foreground",
        isConversationWorkspace && "h-dvh",
      )}
      data-testid="c1-common-frame"
    >
      {/* PC 左サイドバー（--size-sidebar: 240px 固定） */}
      <aside
        aria-label="サイドバー"
        data-testid="c1-sidebar"
        className="hidden w-[var(--size-sidebar)] shrink-0 flex-col border-r border-border bg-surface md:flex"
      >
        <div className="flex h-[var(--size-header)] items-center border-b border-border px-[var(--density-frame-padding)]">
          <span className="text-lg font-semibold text-foreground">{APP_DISPLAY_TITLE}</span>
        </div>

        <nav
          aria-label="主ナビゲーション"
          className="flex flex-1 flex-col gap-1 overflow-y-auto p-[var(--density-frame-padding)]"
        >
          {/* 1. メイン会話 */}
          <Link
            to="/"
            aria-current={pathname === "/" ? "page" : undefined}
            className={cn(
              "flex min-h-10 items-center gap-2.5 rounded-[var(--radius-md)] border-l-2 px-3 py-2 text-sm transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
              pathname === "/"
                ? "border-accent bg-background font-semibold text-accent"
                : "border-transparent font-medium text-foreground hover:bg-background",
            )}
          >
            <ChatBubbleIcon className="size-4 shrink-0" />
            <span>メイン会話</span>
          </Link>

          {/* 2. プロジェクト + S12 切替入口 */}
          <div>
            <button
              type="button"
              aria-current={isProjectRoute ? "page" : undefined}
              onClick={handlePcProjectsNavClick}
              className={cn(
                "flex min-h-10 w-full items-center gap-2.5 rounded-[var(--radius-md)] border-l-2 px-3 py-2 text-left text-sm transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
                isProjectRoute
                  ? "border-accent bg-background font-semibold text-accent"
                  : "border-transparent font-medium text-foreground hover:bg-background",
              )}
            >
              <FolderIcon className="size-4 shrink-0" />
              <span>プロジェクト</span>
            </button>

            <SidebarProjectSwitcher
              isProjectRouteActive={isProjectRoute}
              expanded={sidebarProjectsOpen}
              onExpandedChange={setSidebarProjectsOpen}
              triggerRef={projectSidebarTrigger}
            />
          </div>

          {/* 3. タスク */}
          <Link
            to="/tasks"
            aria-current={pathname === "/tasks" ? "page" : undefined}
            className={cn(
              "flex min-h-10 items-center gap-2.5 rounded-[var(--radius-md)] border-l-2 px-3 py-2 text-sm transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
              pathname === "/tasks"
                ? "border-accent bg-background font-semibold text-accent"
                : "border-transparent font-medium text-foreground hover:bg-background",
            )}
          >
            <ChecklistIcon className="size-4 shrink-0" />
            <span>タスク</span>
          </Link>

          {/* 4. 設定 */}
          <Link
            to="/settings"
            aria-current={pathname === "/settings" ? "page" : undefined}
            className={cn(
              "flex min-h-10 items-center gap-2.5 rounded-[var(--radius-md)] border-l-2 px-3 py-2 text-sm transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
              pathname === "/settings"
                ? "border-accent bg-background font-semibold text-accent"
                : "border-transparent font-medium text-foreground hover:bg-background",
            )}
          >
            <SettingsIcon className="size-4 shrink-0" />
            <span>設定</span>
          </Link>
        </nav>
      </aside>

      {/* 右側：上部バー＋帯＋メイン作業領域 */}
      <div className="relative flex min-w-0 flex-1 flex-col" data-testid="c1-work-area">
        <header
          data-testid="c1-topbar"
          className="sticky top-0 z-20 flex h-[var(--size-header)] shrink-0 items-center gap-1 border-b border-border bg-surface px-[var(--density-frame-padding)]"
        >
          <div ref={setRouteBackSlot} className="shrink-0 empty:hidden" />
          <h1 className="min-w-0 flex-1 text-lg font-semibold text-foreground">
            {isProjectRoute ? (
              <button
                type="button"
                aria-label={
                  heading +
                  (isArchivedCurrentProject ? "（アーカイブ済み）" : "") +
                  "：プロジェクト切替"
                }
                onClick={openProjectSwitcherFromTitle}
                data-testid="android-project-title-button"
                title={heading + (isArchivedCurrentProject ? "（アーカイブ済み）" : "")}
                className="flex min-h-[var(--size-touch-target-min)] w-full min-w-0 items-center gap-1 rounded-[var(--radius-md)] text-left"
              >
                <span className="min-w-0 truncate">{heading}</span>
                <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
              </button>
            ) : (
              <span className="block truncate" title={heading}>
                {heading}
              </span>
            )}
          </h1>

          <RunnerStatusIndicator
            status={runnerStatus}
            isSyncing={runnerSyncing}
            onRetry={() => void refetchRunner()}
          />
          <OutboxStatusLink pendingCount={pendingCount} />
          <div ref={setConversationActionsSlot} className="shrink-0 empty:hidden" />
        </header>

        {/* C1 直下の常設帯群：オフライン帯 → 認証停止帯 → 有効接続 0 件帯 */}
        <div className="flex shrink-0 flex-col" data-testid="c1-banners">
          {!isOnline ? <OfflineNotice className="border-x-0 border-t-0" /> : null}

          <AuthPausedBanner />

          {hasZeroEnabledProviders ? (
            <StatusBanner
              role="status"
              data-testid="zero-providers-banner"
              className="border-x-0 border-t-0"
              actions={
                <Button variant="outline" size="sm" asChild>
                  <Link to="/settings/setup">接続を設定する</Link>
                </Button>
              }
            >
              <p className="text-foreground">
                有効な AI
                接続先がありません。既存の閲覧と受付済みジョブの取消・停止は利用できますが、AI
                への新規送信はできません。
              </p>
            </StatusBanner>
          ) : null}
        </div>

        {/* 子ルート描画領域 */}
        <main
          className={cn(
            "min-h-0 min-w-0 flex-1 px-[var(--density-frame-padding)]",
            isConversationWorkspace
              ? "overflow-hidden pb-[calc(var(--size-bottomnav)+env(safe-area-inset-bottom))] md:pb-0"
              : "overflow-auto pt-[var(--density-frame-padding)] pb-[calc(var(--size-bottomnav)+var(--density-frame-padding)+env(safe-area-inset-bottom))] md:pb-[var(--density-frame-padding)]",
          )}
        >
          <RouteBackSlot.Provider value={routeBackSlot}>
            <ConversationActionsSlot.Provider value={conversationActionsSlot}>
              <Outlet />
            </ConversationActionsSlot.Provider>
          </RouteBackSlot.Provider>
        </main>

        {/* §9 両形ウィンドウ共通基盤（右カラムを操作領域として重ねる） */}
        <WindowHost />
      </div>

      {/* Android 下部ナビ（--size-bottomnav: 56px + セーフエリア） */}
      <nav
        aria-label="主ナビゲーション"
        data-testid="c1-bottomnav"
        className="fixed inset-x-0 bottom-0 z-30 grid min-h-[calc(var(--size-bottomnav)+env(safe-area-inset-bottom))] grid-cols-4 border-t border-border bg-surface pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        <Link
          to="/"
          aria-current={pathname === "/" ? "page" : undefined}
          className={cn(
            "flex min-h-[var(--size-touch-target-min)] flex-col items-center justify-center gap-0.5 border-t-2 px-1 py-1.5 text-xs transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
            pathname === "/"
              ? "border-accent bg-background font-semibold text-accent"
              : "border-transparent font-medium text-muted-foreground",
          )}
        >
          <ChatBubbleIcon className="size-5 shrink-0" />
          <span>メイン会話</span>
        </Link>

        <button
          type="button"
          aria-current={isProjectRoute ? "page" : undefined}
          onClick={handleAndroidProjectsNavClick}
          className={cn(
            "flex min-h-[var(--size-touch-target-min)] flex-col items-center justify-center gap-0.5 border-t-2 px-1 py-1.5 text-xs transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
            isProjectRoute
              ? "border-accent bg-background font-semibold text-accent"
              : "border-transparent font-medium text-muted-foreground",
          )}
        >
          <FolderIcon className="size-5 shrink-0" />
          <span>プロジェクト</span>
        </button>

        <Link
          to="/tasks"
          aria-current={pathname === "/tasks" ? "page" : undefined}
          className={cn(
            "flex min-h-[var(--size-touch-target-min)] flex-col items-center justify-center gap-0.5 border-t-2 px-1 py-1.5 text-xs transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
            pathname === "/tasks"
              ? "border-accent bg-background font-semibold text-accent"
              : "border-transparent font-medium text-muted-foreground",
          )}
        >
          <ChecklistIcon className="size-5 shrink-0" />
          <span>タスク</span>
        </Link>

        <Link
          to="/settings"
          aria-current={pathname === "/settings" ? "page" : undefined}
          className={cn(
            "flex min-h-[var(--size-touch-target-min)] flex-col items-center justify-center gap-0.5 border-t-2 px-1 py-1.5 text-xs transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
            pathname === "/settings"
              ? "border-accent bg-background font-semibold text-accent"
              : "border-transparent font-medium text-muted-foreground",
          )}
        >
          <SettingsIcon className="size-5 shrink-0" />
          <span>設定</span>
        </Link>
      </nav>

      {/* Android 用 S12 選択シート */}
      <ProjectSwitcherSheet
        open={androidSheetOpen}
        onClose={() => setAndroidSheetOpen(false)}
        isProjectRouteActive={isProjectRoute}
      />
    </div>
  );
}
