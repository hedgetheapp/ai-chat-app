import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { readQuotaSummary } from "./summary";

export function registerQuotaRoutes(app: Hono<AppEnv>): void {
  app.get("/api/v1/quota/summary", async (c) => {
    return c.json(await readQuotaSummary(c.env.APP_DB, new Date()));
  });
}
