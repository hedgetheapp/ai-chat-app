import { useNavigate } from "@tanstack/react-router";
import { ChevronRight, GripVertical, MoreHorizontal } from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { FetchErrorView } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import { cn } from "../lib/utils";
import { ProjectIconEditor } from "./project-icon-editor";
import { ProjectIcon } from "./project-icon-presets";
import type { ProjectIconSettings } from "./project-list-metadata";
import { type ProjectSummary, useProjects } from "./projects-context";

export interface ProjectListContentProps {
  readonly showAttention?: boolean;
  readonly attentionByProject?: ReadonlyMap<string, number>;
  readonly onSelectProject: (project: ProjectSummary) => void;
  readonly isProjectRouteActive: boolean;
}

export function ProjectListContent({
  onSelectProject,
  isProjectRouteActive,
  showAttention = false,
  attentionByProject,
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
    settingsSaving,
    settingsError,
    moveProject,
    saveProjectIcon,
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
        {settingsSaving && (
          <p role="status" className="px-2 text-xs text-muted-foreground">
            設定を確認中…
          </p>
        )}
        {settingsError && (
          <p role="alert" className="px-2 text-xs text-destructive">
            設定の反映を確認できませんでした。一部反映された可能性があります。
          </p>
        )}
        {activeProjects.length > 0 ? (
          <ActiveProjectList
            items={activeProjects}
            selectedId={currentProjectId}
            routeActive={isProjectRouteActive}
            showAttention={showAttention}
            attentionByProject={attentionByProject}
            busy={settingsSaving}
            onSelect={onSelectProject}
            moveProject={moveProject}
            saveProjectIcon={saveProjectIcon}
          />
        ) : null}

        {archivedProjects.length > 0 ? (
          <div className="border-t border-border pt-2">
            <button
              type="button"
              aria-expanded={archivedOpen}
              onClick={() => setArchivedOpen((prev) => !prev)}
              data-testid="archived-projects-toggle"
              className="flex min-h-8 w-full items-center justify-between rounded-[var(--radius-sm)] px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-[#E6ECF5] hover:text-foreground"
            >
              <span>アーカイブ済み ({archivedProjects.length})</span>
              <ChevronRight
                aria-hidden="true"
                strokeWidth={1.75}
                className={cn(
                  "size-4 transition-transform ease-[var(--ease-ui)] motion-reduce:transition-none",
                  archivedOpen ? "rotate-90 duration-[180ms]" : "duration-[140ms]",
                )}
              />
            </button>
            <div
              aria-hidden={!archivedOpen}
              className={cn(
                "grid transition-[grid-template-rows] ease-[var(--ease-ui)] motion-reduce:transition-none",
                archivedOpen
                  ? "grid-rows-[1fr] duration-[180ms]"
                  : "pointer-events-none grid-rows-[0fr] duration-[140ms]",
              )}
            >
              <div className="min-h-0 overflow-hidden">
                <ul className="mt-1 space-y-0.5" aria-label="アーカイブ済みプロジェクト">
                  {archivedProjects.map((project) => {
                    const isSelected = project.id === currentProjectId;
                    return (
                      <li key={project.id}>
                        <button
                          type="button"
                          tabIndex={archivedOpen ? undefined : -1}
                          aria-current={isSelected && isProjectRouteActive ? "page" : undefined}
                          onClick={() => {
                            if (archivedOpen) onSelectProject(project);
                          }}
                          data-testid={`project-item-${project.id}`}
                          className={cn(
                            "flex min-h-9 w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors",
                            isSelected
                              ? "bg-[#E6ECF5] font-semibold text-accent"
                              : "text-muted-foreground hover:bg-[#E6ECF5]",
                          )}
                        >
                          <ProjectIcon
                            settings={{
                              icon_preset_id: project.icon_preset_id ?? null,
                              icon_image_data: project.icon_image_data ?? null,
                            }}
                            archived
                          />
                          <span className="min-w-0 flex-1 truncate">{project.name}</span>
                          <span className="shrink-0 text-xs text-muted-foreground">閲覧専用</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </div>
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

type ActiveListProps = {
  readonly items: readonly ProjectSummary[];
  readonly selectedId: string | null;
  readonly routeActive: boolean;
  readonly showAttention: boolean;
  readonly attentionByProject?: ReadonlyMap<string, number>;
  readonly busy: boolean;
  readonly onSelect: (project: ProjectSummary) => void;
  readonly moveProject: (id: string, index: number) => Promise<boolean>;
  readonly saveProjectIcon: (id: string, settings: ProjectIconSettings) => Promise<boolean>;
};

function ActiveProjectList({
  items,
  selectedId,
  routeActive,
  showAttention,
  attentionByProject,
  busy,
  onSelect,
  moveProject,
  saveProjectIcon,
}: ActiveListProps) {
  const [menu, setMenu] = useState<string | null>(null);
  const [editor, setEditor] = useState<string | null>(null);
  const [pressing, setPressing] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const rootRef = useRef<HTMLUListElement | null>(null);
  const menuButtons = useRef(new Map<string, HTMLButtonElement>());
  const beforePositions = useRef(new Map<string, number>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gesture = useRef<{
    id: string;
    over: string;
    active: boolean;
    pointer?: number;
    x?: number;
    y?: number;
  } | null>(null);
  const clearTimer = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const shown = [...items];
  const from = shown.findIndex((p) => p.id === dragging);
  const to = shown.findIndex((p) => p.id === over);
  if (from >= 0 && to >= 0 && from !== to) {
    const [row] = shown.splice(from, 1);
    if (row) shown.splice(to, 0, row);
  }
  // 表示上の並びだけをプレビューし、確定は通常の設定応答・再読みに委ねる。
  // 位置差のアニメーションは reduced motion を優先する。
  // biome-ignore lint/correctness/useExhaustiveDependencies: プレビュー順が変わるたびに位置差アニメーションを再計算するため、items と over を意図的に依存へ含める
  useLayoutEffect(() => {
    const list = rootRef.current;
    if (!list) return;
    const canAnimate =
      typeof window.matchMedia !== "function" ||
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const current = new Map<string, number>();
    for (const row of Array.from(list.querySelectorAll<HTMLElement>("[data-project-reorder-id]"))) {
      const id = row.dataset.projectReorderId;
      if (!id) continue;
      const top = row.offsetTop;
      current.set(id, top);
      const prev = beforePositions.current.get(id);
      if (
        canAnimate &&
        id !== dragging &&
        prev !== undefined &&
        top !== prev &&
        typeof row.animate === "function"
      ) {
        row.animate(
          [{ transform: `translateY(${prev - top}px)` }, { transform: "translateY(0)" }],
          { duration: dragging ? 160 : 140, easing: "ease-out" },
        );
      }
    }
    beforePositions.current = current;
  }, [items, dragging, over]);

  const reset = () => {
    clearTimer();
    gesture.current = null;
    setPressing(null);
    setDragging(null);
    setOver(null);
  };
  const updateOver = (id: string) => {
    if (gesture.current?.active && items.some((p) => p.id === id)) {
      gesture.current.over = id;
      setOver(id);
    }
  };
  const finish = () => {
    const current = gesture.current;
    reset();
    if (!current?.active || busy) return;
    const index = items.findIndex((p) => p.id === current.over);
    if (index >= 0 && current.id !== current.over) void moveProject(current.id, index);
  };
  const beginTouch = (event: ReactPointerEvent<HTMLButtonElement>, project: ProjectSummary) => {
    if (event.pointerType !== "touch" || busy) return;
    reset();
    gesture.current = {
      id: project.id,
      over: project.id,
      active: false,
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setPressing(project.id);
    timer.current = setTimeout(() => {
      const current = gesture.current;
      if (!current || current.id !== project.id) return;
      current.active = true;
      setPressing(null);
      setDragging(project.id);
      setOver(project.id);
      try {
        navigator.vibrate?.(12);
      } catch {
        /* optional device feedback */
      }
    }, 300);
  };
  const touchMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = gesture.current;
    if (!current || current.pointer !== event.pointerId) return;
    if (!current.active) {
      if (Math.hypot(event.clientX - (current.x ?? 0), event.clientY - (current.y ?? 0)) > 8)
        reset();
      return;
    }
    const row = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>("[data-project-reorder-id]");
    const id = row?.dataset.projectReorderId;
    if (id) updateOver(id);
  };
  const closeEditor = (id: string) => {
    setEditor(null);
    menuButtons.current.get(id)?.focus();
  };
  const editing = items.find((p) => p.id === editor);

  return (
    <>
      <ul ref={rootRef} className="relative space-y-0.5" aria-label="現行プロジェクト">
        {shown.map((project) => {
          const selected = project.id === selectedId;
          const index = items.findIndex((p) => p.id === project.id);
          return (
            <li
              key={project.id}
              data-project-reorder-id={project.id}
              className={cn(
                "group relative flex min-h-9 items-center rounded-md transition-shadow motion-reduce:transition-none",
                dragging === project.id
                  ? "z-10 bg-white shadow-md duration-[140ms]"
                  : over === project.id && dragging !== project.id
                    ? "bg-[#E6ECF5]"
                    : "hover:bg-[#E6ECF5]",
              )}
              onDragOver={(e) => {
                if (gesture.current?.active && gesture.current.pointer === undefined) {
                  e.preventDefault();
                  updateOver(project.id);
                }
              }}
              onDrop={(e) => {
                if (gesture.current?.active && gesture.current.pointer === undefined) {
                  e.preventDefault();
                  finish();
                }
              }}
            >
              <button
                type="button"
                aria-label={`${project.name} の並び替え`}
                disabled={busy}
                draggable={!busy}
                className="relative flex size-7 shrink-0 touch-none items-center justify-center rounded opacity-100 min-[960px]:opacity-0 min-[960px]:group-hover:opacity-100 focus-visible:opacity-100"
                onDragStart={(e) => {
                  if (busy) {
                    e.preventDefault();
                    return;
                  }
                  reset();
                  gesture.current = { id: project.id, over: project.id, active: true };
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", project.id);
                  setDragging(project.id);
                  setOver(project.id);
                }}
                onDragEnd={reset}
                onPointerDown={(e) => beginTouch(e, project)}
                onPointerMove={touchMove}
                onPointerUp={(e) => {
                  if (gesture.current?.pointer === e.pointerId) finish();
                }}
                onPointerCancel={reset}
              >
                <GripVertical size={16} strokeWidth={1.75} aria-hidden="true" />
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute inset-x-0 bottom-0 h-0.5 origin-left rounded bg-blue-500 transition-transform duration-300 motion-reduce:transition-none",
                    pressing === project.id ? "scale-x-100" : "scale-x-0",
                  )}
                />
              </button>
              <button
                type="button"
                aria-current={selected && routeActive ? "page" : undefined}
                onClick={() => {
                  if (!gesture.current?.active) onSelect(project);
                }}
                data-testid={`project-item-${project.id}`}
                className={cn(
                  "flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pr-1 text-left text-sm transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
                  selected ? "bg-[#E6ECF5] font-semibold text-accent" : "text-foreground",
                )}
              >
                <ProjectIcon
                  settings={{
                    icon_preset_id: project.icon_preset_id ?? null,
                    icon_image_data: project.icon_image_data ?? null,
                  }}
                />
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                {showAttention &&
                  (() => {
                    const count = attentionByProject?.get(project.id);
                    if (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0) {
                      return null;
                    }
                    return (
                      <span
                        role="img"
                        aria-label={`要対応 ${count} 件`}
                        data-testid={`project-attention-badge-${project.id}`}
                        className="ml-1 shrink-0 rounded-full bg-[#FEF7E0] px-2 text-xs text-[#B06000] tabular-nums"
                      >
                        {count}
                      </span>
                    );
                  })()}
              </button>
              <button
                type="button"
                ref={(element) => {
                  if (element) menuButtons.current.set(project.id, element);
                  else menuButtons.current.delete(project.id);
                }}
                aria-label={`${project.name} の設定`}
                aria-expanded={menu === project.id}
                disabled={busy}
                className="flex size-7 shrink-0 items-center justify-center rounded hover:bg-[#E6ECF5]"
                onClick={() => setMenu((current) => (current === project.id ? null : project.id))}
              >
                <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
              </button>
              {menu === project.id && (
                // biome-ignore lint/a11y/noStaticElementInteractions: メニュー内の Escape キー処理だけを担うコンテナで、操作要素は内側のボタン群のため
                <div
                  className="absolute right-0 top-full z-20 min-w-36 rounded-md border border-border bg-surface p-1 text-xs shadow-md"
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      setMenu(null);
                      menuButtons.current.get(project.id)?.focus();
                    }
                  }}
                >
                  <button
                    type="button"
                    className="block w-full rounded px-2 py-1 text-left hover:bg-[#E6ECF5] disabled:opacity-50"
                    disabled={busy || index <= 0}
                    onClick={() => {
                      setMenu(null);
                      void moveProject(project.id, index - 1);
                    }}
                  >
                    上へ移動
                  </button>
                  <button
                    type="button"
                    className="block w-full rounded px-2 py-1 text-left hover:bg-[#E6ECF5] disabled:opacity-50"
                    disabled={busy || index >= items.length - 1}
                    onClick={() => {
                      setMenu(null);
                      void moveProject(project.id, index + 1);
                    }}
                  >
                    下へ移動
                  </button>
                  <button
                    type="button"
                    className="block w-full rounded px-2 py-1 text-left hover:bg-[#E6ECF5]"
                    disabled={busy}
                    onClick={() => {
                      setMenu(null);
                      setEditor(project.id);
                    }}
                  >
                    アイコン変更
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {editing && (
        <ProjectIconEditor
          key={editing.id}
          project={editing}
          busy={busy}
          onClose={() => closeEditor(editing.id)}
          onSave={(settings) => saveProjectIcon(editing.id, settings)}
        />
      )}
    </>
  );
}

export interface SidebarProjectSwitcherProps {
  readonly isProjectRouteActive: boolean;
  readonly expanded: boolean;
  readonly onExpandedChange: (next: boolean) => void;
}

/**
 * PC サイドバー内「プロジェクト」直下の S12 切替入口（設計判断 11）。
 */
export function SidebarProjectSwitcher({ isProjectRouteActive }: SidebarProjectSwitcherProps) {
  const { setCurrentProjectId } = useProjects();
  const navigate = useNavigate();

  const handleSelect = (project: ProjectSummary) => {
    setCurrentProjectId(project.id);
    void navigate({
      to: "/projects/$projectId",
      params: { projectId: project.id },
    });
  };

  return (
    <div className="mt-1 pl-3" data-testid="sidebar-project-switcher">
      <div className="max-h-72 overflow-y-auto p-1.5">
        <ProjectListContent
          onSelectProject={handleSelect}
          isProjectRouteActive={isProjectRouteActive}
        />
      </div>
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

    const mediaQuery = window.matchMedia("(min-width: 960px)");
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
    <div className="fixed inset-0 z-50 flex items-end min-[960px]:hidden">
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
