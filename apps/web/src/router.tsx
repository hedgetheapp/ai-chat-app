import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  type RouterHistory,
  useBlocker,
  useRouterState,
} from "@tanstack/react-router";
import {
  lazy,
  type ReactNode,
  Suspense,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  MainConversationScreen,
  ProjectWorkspaceScreen,
  UnaffiliatedNotesPlaceholderScreen,
} from "./conversation";
import { PendingThreadSlot } from "./conversation/pending-thread-slot";
import { ThreadWorkspace } from "./conversation/thread-workspace";
import { OutboxProvider, ProjectsProvider, UnsavedChangesProvider } from "./frame";
import { useOutboxSnapshot } from "./frame/outbox-context";
import { useUnsavedChanges } from "./frame/unsaved-changes-context";
import { AppFrame } from "./frame/v2/app-frame";
import type { PreviewHost } from "./frame/v2/preview-boundary";
import type { OutboxEngine } from "./lib/outbox";
import { sanitizeRelativeRedirect } from "./lib/redirect";
import { LoginScreen } from "./settings/login-screen";
import { rememberSettingsOrigin } from "./settings/settings-shell";
import { isDay } from "./tasks/types";
import { WindowsProvider } from "./windows";

const LazyThreadIndexRoute = lazy(async () => ({
  default: (await import("./conversation/thread-index")).ThreadIndexRoute,
}));
const LazyDetailRoute = lazy(async () => ({
  default: (await import("./documents/document-detail-screen")).DetailRoute,
}));
const LazyRevisionReviewRoute = lazy(async () => ({
  default: (await import("./documents/revision-review-screen")).RevisionReviewRoute,
}));
const LazyNotificationsScreen = lazy(async () => ({
  default: (await import("./settings/notifications-screen")).NotificationsScreen,
}));
const LazyPushBoard = lazy(async () => ({
  default: (await import("./lib/push/board-landing")).PushBoardLanding,
}));
const LazyOutboxScreen = lazy(async () => ({
  default: (await import("./outbox/outbox-screen")).OutboxScreen,
}));
const LazyAccountScreen = lazy(async () => ({
  default: (await import("./settings/account-screen")).AccountScreen,
}));
const LazyDisableScreen = lazy(async () => ({
  default: (await import("./settings/disable-screen")).DisableScreen,
}));
const LazyMembersScreen = lazy(async () => ({
  default: (await import("./settings/members-screen")).MembersScreen,
}));
const LazyProvidersScreen = lazy(async () => ({
  default: (await import("./settings/providers-screen")).ProvidersScreen,
}));
const LazyRolesScreen = lazy(async () => ({
  default: (await import("./settings/roles-screen")).RolesScreen,
}));
const LazySetupScreen = lazy(async () => ({
  default: (await import("./settings/setup-screen")).SetupScreen,
}));
const LazyTaskListScreen = lazy(async () => ({
  default: (await import("./tasks/task-list-screen")).RoutedTaskListScreen,
}));

function RouteContent({ children }: { children: ReactNode }) {
  return <Suspense fallback={<p>読み込み中…</p>}>{children}</Suspense>;
}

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

function buildRouteTree(options?: AppRouterOptions) {
  // biome-ignore lint/correctness/noComponentHookFactories: AppWithThreads is defined once per route tree, outside React's render cycle.
  function AppWithThreads() {
    const path = useRouterState({ select: (s) => s.location.pathname });
    const { hasUnsavedChanges, hasUnsavedChangesNow, setDirty } = useUnsavedChanges();
    const authPaused = useOutboxSnapshot().meta?.auth_paused === true;
    const [slot] = useState(() => new PendingThreadSlot());
    const dirtyPending = useSyncExternalStore(slot.subscribe, slot.dirty);
    useLayoutEffect(() => {
      const sync = () => setDirty("thread-workspace:pending", slot.dirty());
      sync();
      const stop = slot.subscribe(sync);
      return () => {
        stop();
        setDirty("thread-workspace:pending", false);
      };
    }, [slot, setDirty]);
    useBlocker({ shouldBlockFn: () => slot.dirty(), enableBeforeUnload: dirtyPending });
    if (path === "/login") return <AppFrame />;
    return (
      <ThreadWorkspace
        pendingSlot={slot}
        path={path.replace(/\/+$/, "") || "/"}
        dirty={hasUnsavedChanges}
        isDirtyNow={hasUnsavedChangesNow}
        authPaused={authPaused}
      >
        <AppFrame />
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
    component: () => (
      <RouteContent>
        <LazyThreadIndexRoute />
      </RouteContent>
    ),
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
    component: () => (
      <RouteContent>
        <LazyDetailRoute />
      </RouteContent>
    ),
  });
  const revisionRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/documents/$documentId/revision-review",
    component: () => (
      <RouteContent>
        <LazyRevisionReviewRoute />
      </RouteContent>
    ),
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
    component: () => (
      <RouteContent>
        <LazyTaskListScreen />
      </RouteContent>
    ),
  });

  const notificationsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/notifications",
    component: () => (
      <RouteContent>
        <LazyNotificationsScreen />
      </RouteContent>
    ),
  });
  const boardRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/board",
    validateSearch: (search: Record<string, unknown>): { case?: string } => {
      // TanStack's default search parser may coerce numeric-looking identifiers.
      return typeof search.case === "string" || typeof search.case === "number"
        ? { case: String(search.case) }
        : {};
    },
    component: () => {
      const id = useRouterState({
        select: (s) => new URLSearchParams(s.location.searchStr).get("case"),
      });
      return (
        <RouteContent>
          <LazyPushBoard caseId={id || undefined} />
        </RouteContent>
      );
    },
  });

  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: () => (
      <RouteContent>
        <LazyProvidersScreen />
      </RouteContent>
    ),
  });

  const settingsProvidersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/providers",
    component: () => (
      <RouteContent>
        <LazyProvidersScreen />
      </RouteContent>
    ),
  });

  const settingsSetupRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/setup",
    component: () => (
      <RouteContent>
        <LazySetupScreen />
      </RouteContent>
    ),
  });

  const settingsMembersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/members",
    component: () => (
      <RouteContent>
        <LazyMembersScreen />
      </RouteContent>
    ),
  });

  const settingsRolesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/roles",
    component: () => (
      <RouteContent>
        <LazyRolesScreen />
      </RouteContent>
    ),
  });

  const settingsAccountRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/account",
    component: () => (
      <RouteContent>
        <LazyAccountScreen />
      </RouteContent>
    ),
  });

  const settingsMemberArchiveRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/members/$memberId/archive",
    validateSearch: (search: Record<string, unknown>): { returnTo?: string } => {
      const returnTo = sanitizeRelativeRedirect(search.returnTo);
      return returnTo ? { returnTo } : {};
    },
    component: () => (
      <RouteContent>
        <LazyDisableScreen />
      </RouteContent>
    ),
  });

  const settingsProviderDisableRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/providers/$providerId/disable",
    validateSearch: (search: Record<string, unknown>): { returnTo?: string } => {
      const returnTo = sanitizeRelativeRedirect(search.returnTo);
      return returnTo ? { returnTo } : {};
    },
    component: () => (
      <RouteContent>
        <LazyDisableScreen />
      </RouteContent>
    ),
  });

  const outboxRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/outbox",
    component: () => (
      <RouteContent>
        <LazyOutboxScreen />
      </RouteContent>
    ),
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
    settingsProvidersRoute,
    settingsSetupRoute,
    settingsMembersRoute,
    settingsRolesRoute,
    notificationsRoute,
    boardRoute,
    settingsAccountRoute,
    settingsProviderDisableRoute,
    settingsMemberArchiveRoute,
    outboxRoute,
    loginRoute,
    ...optionalPreview,
  ]);
}

export function createAppRouter(options?: AppRouterOptions) {
  const routeTree = buildRouteTree(options);
  const app = createRouter({
    routeTree,
    history: options?.history,
  });
  app.subscribe("onBeforeNavigate", ({ fromLocation, toLocation }) =>
    rememberSettingsOrigin(app, fromLocation, toLocation),
  );
  return app;
}

export const router = createAppRouter();

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
