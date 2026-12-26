import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import type { Hono } from "hono";
import { createAuth } from "./auth";
import type { AppEnv } from "./env";

export function registerWebSyncRoutes(app: Hono<AppEnv>): void {
  app.get("/api/v1/web-sync/ws", async (c) => {
    const mode = c.env.WEB_SYNC_MODE;
    if (mode !== "shadow" && mode !== "primary") return c.notFound();
    if (c.req.raw.method !== "GET") return c.notFound();

    const origin = c.req.header("Origin");
    if (origin !== c.get("publicOrigin").origin) {
      return c.json({ error: "forbidden" }, 403);
    }

    const upgrade = c.req.header("Upgrade");
    if (upgrade?.toLowerCase() !== "websocket") {
      return c.json({ error: "upgrade_required" }, 426);
    }

    const namespace = c.env.WEB_SYNC_HUB;
    if (!namespace) return c.json({ error: "web_sync_hub_unavailable" }, 426);

    const session = await createAuth(c.env).api.getSession({
      headers: c.req.raw.headers,
    });
    if (!session) return c.json({ error: "unauthorized" }, 401);
    const sessionHash = await defaultWebCryptoSha256Hex(session.session.id);

    const appUserId = c.get("appUserId");
    const headers = new Headers();
    headers.set("Upgrade", upgrade);
    headers.set("X-WebSync-App-User-Id", appUserId);
    headers.set("X-WebSync-Connection-Id", crypto.randomUUID());
    headers.set("X-WebSync-Session-Hash", sessionHash);

    const forward = new Request("https://web-sync-hub.internal/connect", {
      headers,
    });

    return namespace.get(namespace.idFromName(`web-sync:${appUserId}`)).fetch(forward);
  });
}
