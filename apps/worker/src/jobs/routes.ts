import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { type RouteOptions, registerAcceptanceRoutes } from "./acceptance";
import { registerCancelRoutes } from "./cancel";
import { registerRunnerJobRoutes } from "./runner-api";

export function registerJobRoutes(app: Hono<AppEnv>, options: RouteOptions = {}): void {
  registerAcceptanceRoutes(app, options);
  registerRunnerJobRoutes(app, options);
  registerCancelRoutes(app, options);
}
