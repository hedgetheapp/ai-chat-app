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
import {
  orderActiveProjects,
  type ProjectIconSettings,
  planProjectOrder,
  readProjectIconSettings,
} from "./project-list-metadata";

export type ProjectStatus = "active" | "archived";

export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly status: ProjectStatus;
  readonly sort_order: number;
  readonly icon_preset_id: string | null;
  readonly icon_image_data: string | null;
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
    // 識別情報（id・name・status・sort_order）が正しければ、不正な画像値だけを「画像なし」へ落とす。
    const icon =
      readProjectIconSettings(r) ??
      readProjectIconSettings({ icon_preset_id: r.icon_preset_id, icon_image_data: null });
    if (!icon) return null;
    items.push({
      ...icon,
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
  readonly settingsSaving: boolean;
  readonly settingsError: boolean;
  moveProject(projectId: string, targetIndex: number): Promise<boolean>;
  saveProjectIcon(projectId: string, settings: ProjectIconSettings): Promise<boolean>;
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
  const settingsWriteRef = useRef(false);
  const settingsErrorRef = useRef(false);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsError, setSettingsError] = useState(false);

  const refreshProjects = useCallback(async (): Promise<readonly ProjectSummary[] | null> => {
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

      if (controller.signal.aborted) return null;

      if (!response.ok) {
        setError(true);
        return null;
      }

      const rawJson: unknown = await response.json();
      if (controller.signal.aborted) return null;

      const parsed = parseProjectsResponse(rawJson);
      if (!parsed) {
        setError(true);
        return null;
      }

      setProjects(parsed);
      setHasLoadedOnce(true);
      setLastFetchedAt(new Date(now()).toISOString());
      setError(false);
      settingsErrorRef.current = false;
      setSettingsError(false);
      return parsed;
    } catch {
      if (controller.signal.aborted) return null;
      setError(true);
      return null;
    } finally {
      if (inFlightRef.current === controller) {
        inFlightRef.current = null;
        setIsLoading(false);
      }
    }
  }, [fetchFn, now]);
  const refetch = useCallback(async () => {
    await refreshProjects();
  }, [refreshProjects]);

  // ユーザー操作の表示用設定だけを保存する。複数の並替書込みは一括契約がない。
  // 途中の失敗・応答不明で追加書込みを止め、勝手に成功扱いしない。
  const writeProjectMetadata = useCallback(
    async (
      changes: readonly {
        id: string;
        patch: Partial<ProjectIconSettings & { sort_order: number }>;
      }[],
      verify: (items: readonly ProjectSummary[]) => boolean,
    ) => {
      if (settingsWriteRef.current || settingsErrorRef.current) return false;
      settingsWriteRef.current = true;
      setSettingsSaving(true);
      settingsErrorRef.current = false;
      setSettingsError(false);
      let wroteAll = true;
      let confirmed = false;
      try {
        for (const change of changes) {
          const response = await fetchFn(`/api/v1/projects/${encodeURIComponent(change.id)}`, {
            method: "PATCH",
            headers: { Accept: "application/json", "Content-Type": "application/json" },
            body: JSON.stringify(change.patch),
          });
          if (!response.ok) {
            wroteAll = false;
            break;
          }
        }
      } catch {
        wroteAll = false;
      }
      try {
        const latest = await refreshProjects();
        confirmed = wroteAll && latest !== null && verify(latest);
        return confirmed;
      } finally {
        settingsWriteRef.current = false;
        setSettingsSaving(false);
        settingsErrorRef.current = !confirmed;
        setSettingsError(!confirmed);
      }
    },
    [fetchFn, refreshProjects],
  );

  const moveProject = useCallback(
    async (id: string, targetIndex: number) => {
      if (settingsErrorRef.current) return false;
      const plan = planProjectOrder(projects, id, targetIndex);
      if (!plan) return false;
      if (plan.updates.length === 0) return true;
      return writeProjectMetadata(
        plan.updates.map((row) => ({ id: row.id, patch: { sort_order: row.sort_order } })),
        (items) => {
          const ids = orderActiveProjects(items).map((p) => p.id);
          return (
            ids.length === plan.expectedIds.length &&
            ids.every((value, index) => value === plan.expectedIds[index])
          );
        },
      );
    },
    [projects, writeProjectMetadata],
  );
  const saveProjectIcon = useCallback(
    async (id: string, settings: ProjectIconSettings) => {
      if (settingsErrorRef.current) return false;
      if (!projects.some((p) => p.id === id && p.status === "active")) return false;
      const patch = readProjectIconSettings({ ...settings });
      if (!patch) return false;
      return writeProjectMetadata([{ id, patch }], (items) => {
        const row = items.find((p) => p.id === id);
        return (
          row?.status === "active" &&
          row.icon_preset_id === patch.icon_preset_id &&
          row.icon_image_data === patch.icon_image_data
        );
      });
    },
    [projects, writeProjectMetadata],
  );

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
      settingsSaving,
      settingsError,
      moveProject,
      saveProjectIcon,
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
      settingsSaving,
      settingsError,
      moveProject,
      saveProjectIcon,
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
