import { Hono } from "hono";
import { describe, expect, test, vi } from "vitest";
import type { AppEnv } from "./env";
import { registerWebSyncRoutes } from "./web-sync-ws";

// 束D P-1 実装 S1b の追加受け入れテスト（レビュー8462 必須1への対照）。
// 入口から DO へ転送される要求のヘッダーは、許可リスト（Upgrade と契約1の
// 内部ヘッダー3件）だけに限られること。Cookie／Authorization 以外の
// 資格情報系ヘッダー（例：X-Api-Key）も転送されないことを固定する。
// 実装より先に固定した（現行実装では X-Api-Key 等が残るため失敗する）。

vi.mock("./auth", () => ({
  createAuth: () => ({
    api: {
      getSession: async () => ({
        session: { id: "fictional-session-id" },
        user: { id: "fictional-auth-user" },
      }),
    },
  }),
}));

function buildApp(forwarded: { headers?: Headers }) {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("appUserId", "app-user-1");
    c.set("publicOrigin", { origin: "https://app.example.com", host: "app.example.com" });
    await next();
  });
  registerWebSyncRoutes(app);
  const hub = {
    idFromName: (name: string) => name,
    get: (_id: string) => ({
      fetch: async (request: Request) => {
        forwarded.headers = request.headers;
        return new Response(null, { status: 200 });
      },
    }),
  };
  return { app, hub };
}

describe("web-sync entry forward headers (S1b E7)", () => {
  test("転送ヘッダーは許可リストだけ（資格情報系は一切転送されない）", async () => {
    const forwarded: { headers?: Headers } = {};
    const { app, hub } = buildApp(forwarded);
    const env = {
      WEB_SYNC_MODE: "primary",
      WEB_SYNC_HUB: hub,
    } as unknown as AppEnv["Bindings"];

    const response = await app.request(
      "https://app.example.com/api/v1/web-sync/ws",
      {
        headers: {
          Origin: "https://app.example.com",
          Upgrade: "websocket",
          Cookie: "__Secure-better-auth.session_token=fictional",
          Authorization: "Bearer fictional-token",
          "X-Api-Key": "fictional-other-credential",
          "Proxy-Authorization": "Basic fictional",
          "X-Trace-Id": "fictional-trace",
        },
      },
      env,
    );
    expect(response.status).toBe(200);
    const headers = forwarded.headers;
    expect(headers).toBeDefined();

    // 許可リスト：Upgrade と契約1の内部ヘッダー3件
    expect(headers!.get("upgrade")).toBe("websocket");
    expect(headers!.get("x-websync-app-user-id")).toBe("app-user-1");
    expect(headers!.get("x-websync-connection-id")).toBeTruthy();
    expect(headers!.get("x-websync-session-hash")).toMatch(/^[0-9a-f]{64}$/);

    // 資格情報系・その他は転送されない
    expect(headers!.get("cookie")).toBeNull();
    expect(headers!.get("authorization")).toBeNull();
    expect(headers!.get("x-api-key")).toBeNull();
    expect(headers!.get("proxy-authorization")).toBeNull();
    expect(headers!.get("x-trace-id")).toBeNull();
  });
});
