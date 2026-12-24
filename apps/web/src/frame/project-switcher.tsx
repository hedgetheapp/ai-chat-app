import { useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import { FetchErrorView } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import { cn } from "../lib/utils";
import { ChevronDownIcon } from "./nav-icons";
import { type ProjectSummary, useProjects } from "./projects-context";

export interface ProjectListContentProps {
  readonly showAttention?: boolean;
  readonly onSelectProject: (project: ProjectSummary) => void;
  readonly isProjectRouteActive: boolean;
}

export function ProjectListContent({
  onSelectProject,
  isProjectRouteActive,
  showAttention = false,
}: ProjectListContentProps) {
  const {
    projects,
    activeProjects,
    archivedProjects,
    hasLoadedOnce,
    lastFetchedAt,
    error,
    isLoading,
    currentProjectId,
    refetch,
  } = useProjects();
  const [archivedOpen, setArchivedOpen] = useState(false);

  if (error && !hasLoadedOnce) {
    return (
      <FetchErrorView
        variant="initial"
        target="プロジェクト"
        onRetry={() => void refetch()}
        retrying={isLoading}
      />
    );
  }

  const listBody =
    hasLoadedOnce && projects.length === 0 ? (
      <p className="px-2 py-2 text-xs text-muted-foreground" data-testid="projects-empty">
        プロジェクトがありません
      </p>
    ) : !hasLoadedOnce && isLoading ? (
      <p className="px-2 py-2 text-xs text-muted-foreground">読み込み中…</p>
    ) : (
      <div className="space-y-2">
        {activeProjects.length > 0 ? (
          <ul className="space-y-0.5" aria-label="現行プロジェクト">
            {activeProjects.map((project) => {
              const isSelected = project.id === currentProjectId;
              return (
                <li key={project.id}>
                  <button
                    type="button"
                    aria-current={isSelected && isProjectRouteActive ? "page" : undefined}
                    onClick={() => onSelectProject(project)}
                    data-testid={`project-item-${project.id}`}
                    className={cn(
                      "flex min-h-9 w-full items-center justify-between gap-2 rounded-[var(--radius-md)] border-l-2 px-2.5 py-1.5 text-left text-sm transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
                      isSelected
                        ? "border-accent bg-background font-semibold text-accent"
                        : "border-transparent text-foreground hover:bg-background",
                    )}
                  >
                    <span className="truncate">{project.name}</span>{" "}
                    {showAttention && <small>要対応 未取得</small>}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}

        {archivedProjects.length > 0 ? (
          <div className="border-t border-border pt-2">
            <button
              type="button"
              aria-expanded={archivedOpen}
              onClick={() => setArchivedOpen((prev) => !prev)}
              data-testid="archived-projects-toggle"
              className="flex min-h-8 w-full items-center justify-between rounded-[var(--radius-sm)] px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-background hover:text-foreground"
            >
              <span>アーカイブ済み（{archivedProjects.length}）</span>
              <ChevronDownIcon
                className={cn(
                  "size-4 transition-transform duration-[var(--duration-short)] ease-[var(--ease-ui)]",
                  archivedOpen && "rotate-180",
                )}
              />
            </button>

            {archivedOpen ? (
              <ul className="mt-1 space-y-0.5" aria-label="アーカイブ済みプロジェクト">
                {archivedProjects.map((project) => {
                  const isSelected = project.id === currentProjectId;
                  return (
                    <li key={project.id}>
                      <button
                        type="button"
                        aria-current={isSelected && isProjectRouteActive ? "page" : undefined}
                        onClick={() => onSelectProject(project)}
                        data-testid={`project-item-${project.id}`}
                        className={cn(
                          "flex min-h-9 w-full items-center justify-between gap-2 rounded-[var(--radius-md)] border-l-2 px-2.5 py-1.5 text-left text-sm transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
                          isSelected
                            ? "border-accent bg-background font-semibold text-accent"
                            : "border-transparent text-muted-foreground hover:bg-background hover:text-foreground",
                        )}
                      >
                        <span className="truncate">{project.name}</span>
                        <span className="shrink-0 text-xs text-muted-foreground">閲覧専用</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    );

  if (error && hasLoadedOnce) {
    return (
      <FetchErrorView
        variant="update"
        target="プロジェクト"
        lastFetchedAt={lastFetchedAt}
        onRetry={() => void refetch()}
        retrying={isLoading}
      >
        {listBody}
      </FetchErrorView>
    );
  }

  return listBody;
}

export interface SidebarProjectSwitcherProps {
  readonly isProjectRouteActive: boolean;
  readonly expanded: boolean;
  readonly onExpandedChange: (next: boolean) => void;
}

/**
 * PC サイドバー内「プロジェクト」直下の S12 切替入口（設計判断 11）。
 */
export function SidebarProjectSwitcher({
  isProjectRouteActive,
  expanded,
  onExpandedChange,
}: SidebarProjectSwitcherProps) {
  const { currentProject, setCurrentProjectId } = useProjects();
  const navigate = useNavigate();
  const listId = useId();

  const handleSelect = (project: ProjectSummary) => {
    setCurrentProjectId(project.id);
    void navigate({
      to: "/projects/$projectId",
      params: { projectId: project.id },
    });
  };

  return (
    <div className="mt-1 pl-3" data-testid="sidebar-project-switcher">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => onExpandedChange(!expanded)}
        data-testid="sidebar-project-toggle"
        className="flex min-h-9 w-full items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border-strong bg-surface px-2.5 py-1.5 text-left text-xs text-foreground transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)] hover:bg-background"
      >
        <span className="min-w-0 truncate">
          {currentProject ? currentProject.name : "プロジェクトを選択"}
        </span>
        <ChevronDownIcon
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform duration-[var(--duration-short)] ease-[var(--ease-ui)]",
            expanded && "rotate-180",
          )}
        />
      </button>

      {expanded ? (
        <div
          id={listId}
          className="mt-1.5 max-h-72 overflow-y-auto rounded-[var(--radius-md)] border border-border bg-surface p-1.5"
        >
          <ProjectListContent
            onSelectProject={handleSelect}
            isProjectRouteActive={isProjectRouteActive}
          />
        </div>
      ) : null}
    </div>
  );
}

export interface ProjectSwitcherSheetProps {
  readonly open: boolean;
  readonly targetTab?: "board" | "documents";
  readonly onClose: () => void;
  readonly isProjectRouteActive: boolean;
}

/**
 * Android 用 S12 プロジェクト選択シート（設計判断 11）。
 */
export function ProjectSwitcherSheet({
  open,
  targetTab,
  onClose,
  isProjectRouteActive,
}: ProjectSwitcherSheetProps) {
  const { setCurrentProjectId } = useProjects();
  const navigate = useNavigate();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;

    const mediaQuery = window.matchMedia("(min-width: 768px)");
    const handleChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        onCloseRef.current();
      }
    };

    mediaQuery.addEventListener("change", handleChange);
    return () => {
      mediaQuery.removeEventListener("change", handleChange);
    };
  }, [open]);

  useModalDialog({
    open,
    containerRef: dialogRef,
    onClose,
  });

  if (!open) return null;

  const handleSelect = (project: ProjectSummary) => {
    setCurrentProjectId(project.id);
    onClose();
    void navigate({
      to: "/projects/$projectId",
      params: { projectId: project.id },
      search: targetTab ? { tab: targetTab } : {},
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end md:hidden">
      <button
        type="button"
        tabIndex={-1}
        aria-label="プロジェクト選択シートを閉じる"
        onClick={onClose}
        className="fixed inset-0 bg-foreground/40"
      />
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="プロジェクト切替"
        data-testid="android-project-sheet"
        className="relative z-10 flex max-h-[80vh] w-full flex-col rounded-t-[var(--radius-lg)] border-t border-border-strong bg-surface p-4 text-foreground"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border pb-3">
          <h2 className="text-base font-semibold text-foreground">プロジェクトを選択</h2>
          <Button variant="outline" size="sm" onClick={onClose}>
            閉じる
          </Button>
        </div>
        <div className="mt-3 overflow-y-auto">
          <ProjectListContent
            onSelectProject={handleSelect}
            isProjectRouteActive={isProjectRouteActive}
          />
        </div>
      </div>
    </div>
  );
}
