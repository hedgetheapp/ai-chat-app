import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { resolveMcpPrincipal } from "./auth";
import { PageKeyUnavailable, pageKeyLoader } from "./read-page-token";
import { handleMcpMessage } from "./transport";

/**
 * 読み口の入口 `POST /mcp`（設計案 §1.1・§4.1）。
 *
 * 人間用セッション（requireSingleUser）とも Runner Bearer とも別の、
 * MCP 専用の主体解決を通す。資格情報は `Authorization` ヘッダーだけで受け取り、
 * URL クエリへ載せない。
 */

export type McpRouteOptions = {
  now?: () => number;
};

const JSON_RPC_PARSE_ERROR = -32700;

export function registerMcpRoutes(
  worker: Hono<AppEnv>,
  { now = Date.now }: McpRouteOptions = {},
): void {
  worker.all("/mcp", async (c) => {
    // 応答には必ず Cache-Control: private, no-store を付ける（§4.1）。
    c.header("Cache-Control", "private, no-store");

    // 第1段は JSON 応答で完結する POST だけを受け付ける（GET の SSE は使わない）。
    if (c.req.raw.method !== "POST") {
      c.header("Allow", "POST");
      return c.json({ error: "method_not_allowed" }, 405);
    }

    // Origin が送られた場合は許可範囲を検査する。Origin がない非ブラウザ型クライアントは、
    // 資格情報の検証を必須としたうえで扱う（この後の主体解決を必ず通す）。
    const origin = c.req.header("Origin");
    if (origin !== undefined && origin !== c.get("publicOrigin").origin) {
      return c.json({ error: "forbidden" }, 403);
    }

    const observedAt = new Date(now()).toISOString();
    const outcome = await resolveMcpPrincipal(
      c.env.APP_DB,
      c.req.header("Authorization"),
      observedAt,
    );
    if (!outcome.ok) {
      // 認証・接続状態の失敗は内容を一切返さない（§4.3）。
      return c.json({ error: outcome.failure.code }, outcome.failure.status);
    }

    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: JSON_RPC_PARSE_ERROR, message: "parse error" } },
        400,
      );
    }

    const env: typeof c.env & { MCP_READ_CURSOR_KEY_HEX?: string } = c.env;
    const context = {
      db: c.env.APP_DB,
      env: c.env,
      principal: outcome.principal,
      displayName: outcome.displayName,
      projects: outcome.projects,
      observedAt,
      readPageKey: pageKeyLoader(env.MCP_READ_CURSOR_KEY_HEX),
    };
    let transport: Awaited<ReturnType<typeof handleMcpMessage>>;
    try {
      transport = await handleMcpMessage(payload, context);
    } catch (error) {
      if (error instanceof PageKeyUnavailable) {
        return c.json({ error: "service_unavailable" }, 503);
      }
      throw error;
    }

    if (transport.body === null) {
      return new Response(null, {
        status: transport.status,
        headers: { "Cache-Control": "private, no-store" },
      });
    }

    return c.body(JSON.stringify(transport.body), transport.status, {
      "Content-Type": "application/json; charset=UTF-8",
    });
  });
}
