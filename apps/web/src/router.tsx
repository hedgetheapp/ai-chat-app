import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  type RouterHistory,
  useRouterState,
} from "@tanstack/react-router";
import { lazy, type ReactNode, Suspense } from "react";
import {
  MainConversationScreen,
  ProjectWorkspaceScreen,
  UnaffiliatedNotesPlaceholderScreen,
} from "./conversation";
import { ThreadIndexRoute } from "./conversation/thread-index";
import { ThreadPanels } from "./conversation/thread-panels";
import { ThreadWorkspace, useThreadWorkspace } from "./conversation/thread-workspace";
import { DetailRoute } from "./documents/document-detail-screen";
import { RevisionReviewRoute } from "./documents/revision-review-screen";
import { CommonFrame, OutboxProvider, ProjectsProvider, UnsavedChangesProvider } from "./frame";
import { useOutboxSnapshot } from "./frame/outbox-context";
import { useUnsavedChanges } from "./frame/unsaved-changes-context";
import { AppFrame } from "./frame/v2/app-frame";
import type { PreviewHost } from "./frame/v2/preview-boundary";
import type { OutboxEngine } from "./lib/outbox";
import { sanitizeRelativeRedirect } from "./lib/redirect";
import { OutboxScreen } from "./outbox";
import {
  DisableScreen,
  LoginScreen,
  MembersScreen,
  ProvidersScreen,
  SetupScreen,
} from "./settings";
import { TaskListScreen } from "./tasks";
import { isDay } from "./tasks/types";
import { WindowsProvider } from "./windows";

export interface AppRouterOptions {
  readonly history?: RouterHistory;
  readonly outboxEngine?: OutboxEngine;
  readonly uiV2Preview?: PreviewHost;
}

function validateMessageSearch(search: Record<string, unknown>): { message?: string } {
  const raw = search.message;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return { message: raw.trim() };
  }
  return {};
}

const validateNotesOrigin = (
  s: Record<string, unknown>,
): { fromProject?: string; fromTasks?: boolean } => ({
  ...(typeof s.fromProject === "string" && { fromProject: s.fromProject }),
  ...(s.fromTasks === true && { fromTasks: true }),
});

const previewBuild =
  import.meta.env.MODE === "ui-v2-preview" && import.meta.env.VITE_UI_V2_PREVIEW === "1";
const LazyPreview = previewBuild
  ? lazy(async () => ({
      default: (await import("./frame/v2/preview-boundary")).PreviewBoundary,
    }))
  : null;

function PreviewOrNormalRoot({ normal: Normal }: { normal: () => ReactNode }): ReactNode {
  const isPreview = useRouterState({
    select: (s) => s.location.pathname.replace(/\/+$/, "") === "/__ui-v2-preview",
  });
  return isPreview ? <Outlet /> : <Normal />;
}

function CommonThreadFallback() {
  const c = useThreadWorkspace();
  return c?.target ? (
    <ThreadPanels mobile project={c.target.ref.project_id} onExit={c.close} />
  ) : null;
}
function buildRouteTree(options?: AppRouterOptions) {
  // CommonFrame is retained as legacy fallback; it is not the canonical DESIGN-v2 frame.
  const Frame = import.meta.env.VITE_APP_FRAME === "common" ? CommonFrame : AppFrame;
  // biome-ignore lint/correctness/noComponentHookFactories: Frame はルートツリー構築時に VITE_APP_FRAME で選ぶ必要があるため、構築関数の中で定義する
  function AppWithThreads() {
    const path = useRouterState({ select: (s) => s.location.pathname });
    const { hasUnsavedChanges, hasUnsavedChangesNow } = useUnsavedChanges();
    const authPaused = useOutboxSnapshot().meta?.auth_paused === true;
    if (path === "/login") return <Frame />;
    return (
      <ThreadWorkspace
        path={path.replace(/\/+$/, "") || "/"}
        dirty={hasUnsavedChanges}
        isDirtyNow={hasUnsavedChangesNow}
        authPaused={authPaused}
      >
        <Frame />
        {Frame === CommonFrame && <CommonThreadFallback />}
      </ThreadWorkspace>
    );
  }
  const normalFrame = () => (
    <OutboxProvider engine={options?.outboxEngine}>
      <UnsavedChangesProvider>
        <WindowsProvider>
          <ProjectsProvider>
            <AppWithThreads />
          </ProjectsProvider>
        </WindowsProvider>
      </UnsavedChangesProvider>
    </OutboxProvider>
  );
  const rootRoute = createRootRoute({
    component: previewBuild ? () => <PreviewOrNormalRoot normal={normalFrame} /> : normalFrame,
  });
  const optionalPreview =
    previewBuild && LazyPreview
      ? [
          createRoute({
            getParentRoute: () => rootRoute,
            path: "/__ui-v2-preview",
            // Keep the boundary mounted while the first authoritative decision is pending.
            // It renders no fixture hooks or frame until both guards succeed.
            component: () => {
              const h = options?.uiV2Preview,
                View = LazyPreview;
              return h && View ? (
                <Suspense fallback={<p>プレビュー読込中</p>}>
                  <View host={h} />
                </Suspense>
              ) : null;
            },
          }),
        ]
      : [];

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    validateSearch: validateMessageSearch,
    component: MainConversationScreen,
  });

  const threadIndexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/threads",
    validateSearch: (s: Record<string, unknown>): { chat?: string } =>
      typeof s.chat === "string" && s.chat ? { chat: s.chat } : {},
    component: ThreadIndexRoute,
  });

  const projectRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId",
    validateSearch: (
      s: Record<string, unknown>,
    ): { message?: string; tab?: "documents" | "board"; pinned?: number } => ({
      ...validateMessageSearch(s),
      ...(s.tab === "documents" && { tab: "documents" as const }),
      ...(s.tab === "board" && { tab: "board" as const }),
      ...(String(s.pinned) === "1" && { pinned: 1 }),
    }),
    component: ProjectWorkspaceScreen,
  });

  const unaffiliatedNotesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/documents/unaffiliated",
    validateSearch: validateNotesOrigin,
    component: UnaffiliatedNotesPlaceholderScreen,
  });

  const documentRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/documents/$documentId",
    validateSearch: validateNotesOrigin,
    component: DetailRoute,
  });
  const revisionRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/documents/$documentId/revision-review",
    component: RevisionReviewRoute,
  });
  const tasksRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/tasks",
    validateSearch: (s: Record<string, unknown>): { focusTask?: string; taskDay?: string } =>
      typeof s.focusTask === "string" &&
      s.focusTask &&
      (s.taskDay === "undated" || isDay(s.taskDay))
        ? { focusTask: s.focusTask, taskDay: s.taskDay }
        : {},
    component: TaskListScreen,
  });

  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: ProvidersScreen,
  });

  const settingsSetupRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/setup",
    component: SetupScreen,
  });

  const settingsMembersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/members",
    component: MembersScreen,
  });

  const settingsMemberArchiveRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/members/$memberId/archive",
    validateSearch: (search: Record<string, unknown>): { returnTo?: string } => {
      const returnTo = sanitizeRelativeRedirect(search.returnTo);
      return returnTo ? { returnTo } : {};
    },
    component: DisableScreen,
  });

  const settingsProviderDisableRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/providers/$providerId/disable",
    validateSearch: (search: Record<string, unknown>): { returnTo?: string } => {
      const returnTo = sanitizeRelativeRedirect(search.returnTo);
      return returnTo ? { returnTo } : {};
    },
    component: DisableScreen,
  });

  const outboxRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/outbox",
    component: OutboxScreen,
  });

  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/login",
    validateSearch: (search: Record<string, unknown>): { redirect?: string } => {
      const redirect = sanitizeRelativeRedirect(search.redirect);
      return redirect ? { redirect } : {};
    },
    component: LoginScreen,
  });

  return rootRoute.addChildren([
    indexRoute,
    threadIndexRoute,
    projectRoute,
    unaffiliatedNotesRoute,
    documentRoute,
    revisionRoute,
    tasksRoute,
    settingsRoute,
    settingsSetupRoute,
    settingsMembersRoute,
    settingsProviderDisableRoute,
    settingsMemberArchiveRoute,
    outboxRoute,
    loginRoute,
    ...optionalPreview,
  ]);
}

export function createAppRouter(options?: AppRouterOptions) {
  const routeTree = buildRouteTree(options);
  return createRouter({
    routeTree,
    history: options?.history,
  });
}

export const router = createAppRouter();

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
