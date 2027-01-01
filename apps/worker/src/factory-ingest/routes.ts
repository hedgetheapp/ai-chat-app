import type { Hono } from "hono";
import type { AppEnv } from "../env";

export function registerFactoryIngestRoutes(_app: Hono<AppEnv>): void {
  // Mount point for a later wave; no endpoint is exposed yet.
}
