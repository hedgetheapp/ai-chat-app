import type { Hono } from "hono";
import type { AppEnv } from "../env";
import type { BudgetTracker } from "../observability/budget";
import { type RouteOptions, registerAcceptanceRoutes } from "./acceptance";
import { registerBatonRoutes } from "./baton";
import { registerCancelRoutes } from "./cancel";
import { registerProgressRoutes } from "./progress";
import { registerRunnerJobRoutes } from "./runner-api";

export function registerJobRoutes(
  app: Hono<AppEnv>,
  options: RouteOptions & { budget?: BudgetTracker } = {},
): void {
  registerAcceptanceRoutes(app, options);
  registerRunnerJobRoutes(app, options);
  registerProgressRoutes(app, options);
  registerBatonRoutes(app, options);
  registerCancelRoutes(app, options);
}
