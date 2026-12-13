import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

export type ProjectStatus = "active" | "archived";

export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly status: ProjectStatus;
  readonly sort_order: number;
}

export function parseProjectsResponse(raw: unknown): readonly ProjectSummary[] | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.projects)) {
    return null;
  }
  const items: ProjectSummary[] = [];
  for (const row of obj.projects) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      return null;
    }
    const r = row as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id.length === 0 || typeof r.name !== "string") {
      return null;
    }
    if (r.status !== "active" && r.status !== "archived") {
      return null;
    }
    const status: ProjectStatus = r.status;
    const sortOrder =
      typeof r.sort_order === "number" && Number.isFinite(r.sort_order) ? r.sort_order : 0;
    items.push({
      id: r.id,
      name: r.name,
      status,
      sort_order: sortOrder,
    });
  }
  return items;
}

function sortProjects(items: readonly ProjectSummary[]): ProjectSummary[] {
  return [...items].sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
}

export interface ProjectsContextValue {
  readonly projects: readonly ProjectSummary[];
  readonly activeProjects: readonly ProjectSummary[];
  readonly archivedProjects: readonly ProjectSummary[];
  readonly hasLoadedOnce: boolean;
  readonly lastFetchedAt: string | null;
  readonly error: boolean;
  readonly isLoading: boolean;
  readonly currentProjectId: string | null;
  readonly currentProject: ProjectSummary | null;
  setCurrentProjectId(projectId: string | null): void;
  refetch(): Promise<void>;
}

const ProjectsContext = createContext<ProjectsContextValue | null>(null);

export interface ProjectsProviderProps {
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
  readonly children: ReactNode;
}

/**
 * S12 プロジェクト一覧・現在選択中プロジェクトの保持基盤（設計判断 11）。
 * 取得失敗時は取得済み一覧と最終取得時刻を保持する。
 */
export function ProjectsProvider({
  fetchFn = globalThis.fetch,
  now = Date.now,
  children,
}: ProjectsProviderProps) {
  const [projects, setProjects] = useState<readonly ProjectSummary[]>([]);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [lastFetchedAt, setLastFetchedAt] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);
  const inFlightRef = useRef<AbortController | null>(null);

  const refetch = useCallback(async () => {
    inFlightRef.current?.abort();
    const controller = new AbortController();
    inFlightRef.current = controller;
    setIsLoading(true);

    try {
      const response = await fetchFn("/api/v1/projects?include_archived=1", {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;

      if (!response.ok) {
        setError(true);
        return;
      }

      const rawJson: unknown = await response.json();
      if (controller.signal.aborted) return;

      const parsed = parseProjectsResponse(rawJson);
      if (!parsed) {
        setError(true);
        return;
      }

      setProjects(parsed);
      setHasLoadedOnce(true);
      setLastFetchedAt(new Date(now()).toISOString());
      setError(false);
    } catch {
      if (controller.signal.aborted) return;
      setError(true);
    } finally {
      if (inFlightRef.current === controller) {
        inFlightRef.current = null;
        setIsLoading(false);
      }
    }
  }, [fetchFn, now]);

  useEffect(() => {
    void refetch();

    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void refetch();
      }
    };
    const handleOnline = () => {
      void refetch();
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", handleOnline);
    }

    return () => {
      inFlightRef.current?.abort();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleOnline);
      }
    };
  }, [refetch]);

  const activeProjects = useMemo(
    () => sortProjects(projects.filter((p) => p.status === "active")),
    [projects],
  );
  const archivedProjects = useMemo(
    () => sortProjects(projects.filter((p) => p.status === "archived")),
    [projects],
  );
  const currentProject = useMemo(
    () => (currentProjectId ? (projects.find((p) => p.id === currentProjectId) ?? null) : null),
    [projects, currentProjectId],
  );

  const value = useMemo<ProjectsContextValue>(
    () => ({
      projects,
      activeProjects,
      archivedProjects,
      hasLoadedOnce,
      lastFetchedAt,
      error,
      isLoading,
      currentProjectId,
      currentProject,
      setCurrentProjectId,
      refetch,
    }),
    [
      projects,
      activeProjects,
      archivedProjects,
      hasLoadedOnce,
      lastFetchedAt,
      error,
      isLoading,
      currentProjectId,
      currentProject,
      refetch,
    ],
  );

  return <ProjectsContext.Provider value={value}>{children}</ProjectsContext.Provider>;
}

export function useProjects(): ProjectsContextValue {
  const ctx = useContext(ProjectsContext);
  if (!ctx) {
    throw new Error("useProjects must be used inside ProjectsProvider.");
  }
  return ctx;
}
