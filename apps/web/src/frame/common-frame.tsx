import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { OfflineNotice, StatusBanner } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { WindowHost } from "../windows";
import { AuthPausedBanner } from "./auth-paused-banner";
import { APP_DISPLAY_NAME } from "./display-name";
import {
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

const APP_DISPLAY_TITLE = APP_DISPLAY_NAME;

function extractProjectIdFromPath(pathname: string): string | null {
  const match = /^\/projects\/([^/]+)/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function getScreenHeading(
  pathname: string,
  projectName: string | null,
): { readonly title: string; readonly subtitle?: string } {
  if (pathname === "/") {
    return { title: "メイン会話" };
  }
  if (pathname.startsWith("/projects/")) {
    return {
      title: projectName ?? "プロジェクト",
      subtitle: "会話",
    };
  }
  if (pathname === "/tasks") {
    return { title: "タスク" };
  }
  if (pathname === "/settings") {
    return { title: "設定" };
  }
  if (pathname === "/outbox") {
    return { title: "送信箱" };
  }
  return { title: APP_DISPLAY_TITLE };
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

  const { currentProjectId, currentProject, setCurrentProjectId } = useProjects();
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

  // URL のプロジェクト ID と現在選択中プロジェクトを同期（設計判断 11）
  useEffect(() => {
    if (routeProjectId && routeProjectId !== currentProjectId) {
      setCurrentProjectId(routeProjectId);
    }
  }, [routeProjectId, currentProjectId, setCurrentProjectId]);

  if (isLoginRoute) {
    return <Outlet />;
  }

  const heading = getScreenHeading(pathname, currentProject?.name ?? null);
  const isArchivedCurrentProject = isProjectRoute && currentProject?.status === "archived";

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
    <div className="flex min-h-dvh bg-background text-foreground" data-testid="c1-common-frame">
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
          className="border-b border-border bg-surface px-[var(--density-frame-padding)]"
        >
          {/* PC 上部バー */}
          <div className="hidden min-h-[var(--size-header)] items-center justify-between gap-4 py-1.5 md:flex">
            <div className="flex min-w-0 items-baseline gap-2">
              <h1 className="truncate text-lg font-semibold text-foreground">{heading.title}</h1>
              {heading.subtitle ? (
                <span className="shrink-0 text-xs text-muted-foreground">{heading.subtitle}</span>
              ) : null}
              {isArchivedCurrentProject ? (
                <span className="shrink-0 text-xs font-medium text-muted-foreground">
                  アーカイブ済み
                </span>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-3">
              <RunnerStatusIndicator
                status={runnerStatus}
                isSyncing={runnerSyncing}
                onRetry={() => void refetchRunner()}
              />
              <OutboxStatusLink pendingCount={pendingCount} />
            </div>
          </div>

          {/* Android 上部バー（画面名＋稼働情報の行） */}
          <div className="flex flex-col gap-1 py-2 md:hidden">
            <div className="flex min-h-9 items-center justify-between gap-2">
              {isProjectRoute ? (
                <button
                  type="button"
                  onClick={() => setAndroidSheetOpen(true)}
                  data-testid="android-project-title-button"
                  className="inline-flex min-h-[var(--size-touch-target-min)] min-w-0 items-center gap-1.5 rounded-[var(--radius-md)] text-left text-lg font-semibold text-foreground"
                >
                  <span className="truncate">{heading.title}</span>
                  <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
                </button>
              ) : (
                <h1 className="truncate text-lg font-semibold text-foreground">{heading.title}</h1>
              )}
              {isArchivedCurrentProject ? (
                <span className="shrink-0 text-xs font-medium text-muted-foreground">
                  アーカイブ済み
                </span>
              ) : null}
            </div>

            <div
              className="flex flex-wrap items-center justify-between gap-2"
              data-testid="android-status-row"
            >
              <RunnerStatusIndicator
                status={runnerStatus}
                isSyncing={runnerSyncing}
                onRetry={() => void refetchRunner()}
              />
              <OutboxStatusLink pendingCount={pendingCount} compact />
            </div>
          </div>
        </header>

        {/* C1 直下の常設帯群：オフライン帯 → 認証停止帯 → 有効接続 0 件帯 */}
        <div className="flex flex-col" data-testid="c1-banners">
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
        <main className="min-h-0 flex-1 overflow-auto p-[var(--density-frame-padding)] pb-[calc(var(--size-bottomnav)+var(--density-frame-padding))] md:pb-[var(--density-frame-padding)]">
          <Outlet />
        </main>

        {/* §9 両形ウィンドウ共通基盤（右カラムを操作領域として重ねる） */}
        <WindowHost />
      </div>

      {/* Android 下部ナビ（--size-bottomnav: 56px + セーフエリア） */}
      <nav
        aria-label="主ナビゲーション"
        data-testid="c1-bottomnav"
        className="fixed inset-x-0 bottom-0 z-30 grid min-h-[var(--size-bottomnav)] grid-cols-4 border-t border-border bg-surface pb-[env(safe-area-inset-bottom)] md:hidden"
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
