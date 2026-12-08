import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { registerAssignmentRoutes } from "./assignments";
import type { RouteOptions } from "./members";
import { registerMemberRoutes } from "./members";
import { registerProjectRoutes } from "./projects";
import type { ConnectionCheckPort } from "./providers";
import { registerProviderRoutes } from "./providers";

type SettingsRouteOptions = RouteOptions & {
  connectionCheckPort?: ConnectionCheckPort;
};

export function registerSettingsRoutes(
  app: Hono<AppEnv>,
  { now, connectionCheckPort }: SettingsRouteOptions = {},
): void {
  registerProviderRoutes(app, { now, connectionCheck: connectionCheckPort });
  registerMemberRoutes(app, { now });
  registerProjectRoutes(app, { now });
  registerAssignmentRoutes(app, { now });
}
