import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

// 束D P-1 実装 S1b（入口・登録・配置）の受け入れテスト。実装より先に固定した。
// 経路は GET /api/v1/web-sync/ws。モードは Worker 環境変数 WEB_SYNC_MODE。

const hookTimeout = 120_000;
const testTimeout = 60_000;
const wsUrl = `${PUBLIC_ORIGIN}/api/v1/web-sync/ws`;
const convId = "websync-entry-conv";

async function signInOwner(h: Harness): Promise<string> {
  const email = "websync-entry-owner@example.com";
  const password = "owner-test-password-1234";
  const auth = createAuth(h.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
  const now = new Date().toISOString();
  await h.appDb
    .prepare(
      "INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at) VALUES (?, ?, 'Owner', ?, ?)",
    )
    .bind("websync-entry-app-user", user.id, now, now)
    .run();
  await h.appDb
    .prepare(
      "INSERT INTO conversations (id, scope_type, title, created_at, updated_at) VALUES (?, 'main', '', ?, ?)",
    )
    .bind(convId, now, now)
    .run();
  const response = await h.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: PUBLIC_ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  const session = response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith("__Secure-better-auth.session_token="));
  if (!session) throw new Error("Missing Better Auth session cookie");
  return session.split(";", 1).join("");
}

describe("web-sync entry, mode off (S1b)", () => {
  let h: Harness;
  let cookie: string;
  beforeAll(async () => {
    h = await createHarness({ webSyncHub: {} });
    cookie = await signInOwner(h);
  }, hookTimeout);
  afterAll(async () => {
    await h.dispose();
  });

  test(
    "E1: モード off では通常の入口として存在しない（404）",
    async () => {
      const r = await h.dispatchFetch(wsUrl, {
        headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, Upgrade: "websocket" },
      });
      expect(r.status).toBe(404);
      expect(r.webSocket).toBeFalsy();
    },
    testTimeout,
  );
});

describe("web-sync entry, mode primary (S1b)", () => {
  let h: Harness;
  let cookie: string;
  beforeAll(async () => {
    h = await createHarness({ webSyncHub: { mode: "primary" } });
    cookie = await signInOwner(h);
  }, hookTimeout);
  afterAll(async () => {
    await h.dispose();
  });

  test(
    "E2: 未認証は 401",
    async () => {
      const r = await h.dispatchFetch(wsUrl, {
        headers: { Origin: PUBLIC_ORIGIN, Upgrade: "websocket" },
      });
      expect(r.status).toBe(401);
      expect(r.webSocket).toBeFalsy();
    },
    testTimeout,
  );

  test(
    "E3: Origin 不一致は 403、Origin 欠落も 403",
    async () => {
      const wrong = await h.dispatchFetch(wsUrl, {
        headers: { Cookie: cookie, Origin: "https://evil.example.com", Upgrade: "websocket" },
      });
      expect(wrong.status).toBe(403);
      const missing = await h.dispatchFetch(wsUrl, {
        headers: { Cookie: cookie, Upgrade: "websocket" },
      });
      expect(missing.status).toBe(403);
    },
    testTimeout,
  );

  test(
    "E4: アップグレードでない GET は 426",
    async () => {
      const r = await h.dispatchFetch(wsUrl, {
        headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN },
      });
      expect(r.status).toBe(426);
      expect(r.webSocket).toBeFalsy();
    },
    testTimeout,
  );

  test(
    "E5: 正規のアップグレードは 101 で、購読 ack まで通る（転送ヘッダとハッシュの実証）",
    async () => {
      const r = await h.dispatchFetch(wsUrl, {
        headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, Upgrade: "websocket" },
      });
      expect(r.status).toBe(101);
      if (!r.webSocket) throw new Error("Missing WebSocket");
      const ws: any = r.webSocket;
      ws.accept();
      const ack = new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("ack timeout")), 15_000);
        ws.addEventListener("message", (e: any) => {
          const parsed = JSON.parse(e.data);
          if (parsed.type === "subscribed") {
            clearTimeout(timer);
            resolve(parsed);
          }
        });
      });
      ws.send(
        JSON.stringify({
          v: 1,
          type: "subscribe",
          request_id: "11111111-1111-4111-8111-111111111111",
          conversation_id: convId,
        }),
      );
      const frame = await ack;
      expect(frame.conversation_id).toBe(convId);
      expect(frame.subscriptions).toEqual([convId]);
      ws.close();
    },
    testTimeout,
  );
});

describe("web-sync placement in wrangler.jsonc (S1b)", () => {
  test(
    "E6: WEB_SYNC_HUB が全環境セクションにあり、新規マイグレーション v2 がある",
    async () => {
      const raw = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
      const occurrences = raw.split("WEB_SYNC_HUB").length - 1;
      expect(occurrences).toBeGreaterThanOrEqual(3);
      expect(raw).toContain("WebSyncHub");
      expect(raw).toContain('"v2"');
    },
    testTimeout,
  );
});
