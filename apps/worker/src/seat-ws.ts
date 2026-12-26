import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import type { Hono } from "hono";
import type { AppEnv } from "./env";
import { extractBearerToken, resolveMcpPrincipal } from "./mcp/auth";

export const SEAT_HUB_NAME = "seat-hub:muse_gadget";

const SELECT_PROVIDER = `
  SELECT p.provider_key AS provider_key
  FROM ai_members m JOIN ai_providers p ON p.id = m.provider_id
  WHERE m.id = ?1
`;

export function registerSeatWsRoutes(app: Hono<AppEnv>): void {
  app.get("/api/v1/seat/ws", async (c) => {
    if (c.req.raw.method !== "GET") return c.notFound();
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return c.json({ error: "upgrade_required" }, 426);
    }

    // Origin が送られた場合は許可範囲を検査する。Origin がない非ブラウザ型クライアントは、
    // 資格情報の検証を必須としたうえで扱う（この後の主体解決を必ず通す）。
    const origin = c.req.header("Origin");
    if (origin !== undefined && origin !== c.get("publicOrigin").origin) {
      return c.json({ error: "forbidden" }, 403);
    }

    const authorization = c.req.header("Authorization");
    const outcome = await resolveMcpPrincipal(
      c.env.APP_DB,
      authorization,
      new Date().toISOString(),
    );
    if (!outcome.ok) {
      return c.json({ error: outcome.failure.code }, outcome.failure.status);
    }

    const { connection_id, member_id } = outcome.principal;
    const provider = await c.env.APP_DB.prepare(SELECT_PROVIDER)
      .bind(member_id)
      .first<{ provider_key: string }>();
    if (provider?.provider_key !== "muse_gadget") {
      return c.json({ error: "connection_inactive" }, 403);
    }

    const token = extractBearerToken(authorization);
    if (token === null) return c.json({ error: "unauthorized" }, 401);
    const secretHash = await defaultWebCryptoSha256Hex(token);

    const namespace = c.env.RUNNER_HUB;
    if (!namespace) return c.json({ error: "runner_hub_unavailable" }, 503);
    const forward = new Request("https://runner-hub.internal/seat-connect", c.req.raw);
    forward.headers.set("X-Seat-Connection-Id", connection_id);
    forward.headers.set("X-Seat-Member-Id", member_id);
    forward.headers.set("X-Seat-Secret-Hash", secretHash);
    return namespace.get(namespace.idFromName(SEAT_HUB_NAME)).fetch(forward);
  });
}
