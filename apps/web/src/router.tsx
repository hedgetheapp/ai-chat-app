import {
  createRootRoute,
  createRoute,
  createRouter,
  type RouterHistory,
} from "@tanstack/react-router";
import { CommonFrame, OutboxProvider, ProjectsProvider, UnsavedChangesProvider } from "./frame";
import type { OutboxEngine } from "./lib/outbox";
import {
  LoginPlaceholder,
  MainConversationPlaceholder,
  OutboxPlaceholder,
  ProjectConversationPlaceholder,
  SettingsPlaceholder,
  TasksPlaceholder,
} from "./routes/placeholders";
import { WindowsProvider } from "./windows";

export interface AppRouterOptions {
  readonly history?: RouterHistory;
  readonly outboxEngine?: OutboxEngine;
}

function buildRouteTree(options?: AppRouterOptions) {
  const rootRoute = createRootRoute({
    component: () => (
      <OutboxProvider engine={options?.outboxEngine}>
        <UnsavedChangesProvider>
          <WindowsProvider>
            <ProjectsProvider>
              <CommonFrame />
            </ProjectsProvider>
          </WindowsProvider>
        </UnsavedChangesProvider>
      </OutboxProvider>
    ),
  });

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: MainConversationPlaceholder,
  });

  const projectRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId",
    component: ProjectConversationPlaceholder,
  });

  const tasksRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/tasks",
    component: TasksPlaceholder,
  });

  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: SettingsPlaceholder,
  });

  const outboxRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/outbox",
    component: OutboxPlaceholder,
  });

  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/login",
    validateSearch: (search: Record<string, unknown>): { redirect?: string } => {
      const raw = search.redirect;
      if (typeof raw === "string" && raw.startsWith("/") && !raw.startsWith("//")) {
        return { redirect: raw };
      }
      return {};
    },
    component: LoginPlaceholder,
  });

  return rootRoute.addChildren([
    indexRoute,
    projectRoute,
    tasksRoute,
    settingsRoute,
    outboxRoute,
    loginRoute,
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
