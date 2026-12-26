import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { registerAssignmentRoutes } from "./assignments";
import type { RouteOptions } from "./members";
import { registerMemberRoutes } from "./members";
import { registerProjectRoutes } from "./projects";
import { registerProtectionJobs } from "./protection-jobs";
import type { ConnectionCheckPort } from "./providers";
import { registerProviderRoutes } from "./providers";
import { registerRoleRoutes } from "./roles";

type SettingsRouteOptions = RouteOptions & {
  connectionCheckPort?: ConnectionCheckPort;
};

export function registerSettingsRoutes(
  app: Hono<AppEnv>,
  { now, connectionCheckPort, budget }: SettingsRouteOptions = {},
): void {
  registerProviderRoutes(app, { now, connectionCheck: connectionCheckPort, budget });
  registerProtectionJobs(app);
  registerMemberRoutes(app, { now, budget });
  registerProjectRoutes(app, { now, budget });
  registerAssignmentRoutes(app, { now, budget });
  registerRoleRoutes(app, { now, budget });
}
