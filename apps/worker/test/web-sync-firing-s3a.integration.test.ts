import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import * as members from "../src/settings/members";
import { createHarness, PUBLIC_ORIGIN, type Harness } from "./harness";

// 束D P-1 実装 S3a（発火点：メッセージ確定系）の受け入れテスト。
// DeepSeek 切替にあたり実装より先に固定した（fail-before / pass-after の対照を取る）。
// 経路：モード primary で WS を張り購読したうえで、実 API の書き込みを行い、
// 購読側に changed が届くかで発火の成否を見る。
// 注意：harness.env には WEB_SYNC_HUB が含まれないため、app.request には
// 明示的に束ね直した env を渡す（本番では wrangler が束ねる）。

const hookTimeout = 120_000;
const testTimeout = 60_000;
const wsUrl = `${PUBLIC_ORIGIN}/api/v1/web-sync/ws`;
const appUserId = "websync-s3a-app-user";
const conversationId = "websync-s3a-conv";

function fixtureId(): string {
  return members.newId(Date.now());
}

async function signInOwner(h: Harness): Promise<string> {
  const email = "websync-s3a-owner@example.com";
  const password = "owner-test-password-1234";
  const auth = createAuth(h.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
  const now = new Date().toISOString();
  await h.appDb
    .prepare(
      "INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at) VALUES (?, ?, 'Owner', ?, ?)",
    )
    .bind(appUserId, user.id, now, now)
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

async function seedFixtures(h: Harness): Promise<{ memberId: string }> {
  const now = new Date().toISOString();
  const providerId = fixtureId();
  const memberId = fixtureId();
  await h.appDb.batch([
    h.appDb
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, is_enabled, supports_model_selection,
           supports_effort_selection, supports_custom_prompt, created_at, updated_at
         ) VALUES (?, ?, 'Codex', 'codex_exec', 1, 1, 1, 1, ?, ?)`,
      )
      .bind(providerId, `test-${providerId}`, now, now),
    h.appDb
      .prepare(
        `INSERT INTO ai_provider_models (
           id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled
         ) VALUES (?, ?, 'model-a', 'Model A', ?, 1, 1)`,
      )
      .bind(fixtureId(), providerId, '["low","high"]'),
    h.appDb
      .prepare(
        `INSERT INTO ai_members (
           id, name, provider_id, default_model, default_effort, default_custom_prompt,
           created_at, updated_at
         ) VALUES (?, 'Member', ?, 'model-a', 'high', 'Member prompt', ?, ?)`,
      )
      .bind(memberId, providerId, now, now),
    h.appDb
      .prepare(
        "INSERT INTO conversations (id, scope_type, project_id, created_at, updated_at) VALUES (?, 'main', NULL, ?, ?)",
      )
      .bind(conversationId, now, now),
  ]);
  return { memberId };
}

type Frame = { type?: string; conversation_id?: string };

class WsClient {
  frames: Frame[] = [];
  private ws: any;

  static async connect(h: Harness, cookie: string): Promise<WsClient> {
    const client = new WsClient();
    const r = await h.dispatchFetch(wsUrl, {
      headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, Upgrade: "websocket" },
    });
    expect(r.status).toBe(101);
    if (!r.webSocket) throw new Error("Missing WebSocket");
    client.ws = r.webSocket;
    client.ws.accept();
    client.ws.addEventListener("message", (e: any) => {
      try {
        client.frames.push(JSON.parse(e.data) as Frame);
      } catch {
        // ping/pong 等の非 JSON は無視する
      }
    });
    return client;
  }

  async subscribe(conversation: string): Promise<void> {
    const ack = this.waitFor(
      (f) => f.type === "subscribed" && f.conversation_id === conversation,
      15_000,
    );
    this.ws.send(
      JSON.stringify({
        v: 1,
        type: "subscribe",
        request_id: randomUUID(),
        conversation_id: conversation,
      }),
    );
    await ack;
  }

  changedFor(conversation: string): Frame[] {
    return this.frames.filter(
      (f) => f.type === "changed" && f.conversation_id === conversation,
    );
  }

  async waitFor(pred: (f: Frame) => boolean, timeoutMs: number): Promise<Frame> {
    const started = Date.now();
    for (;;) {
      const hit = this.frames.find(pred);
      if (hit) return hit;
      if (Date.now() - started > timeoutMs) {
        throw new Error(`frame timeout after ${timeoutMs}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async waitChanged(conversation: string, timeoutMs = 20_000): Promise<Frame> {
    return this.waitFor(
      (f) => f.type === "changed" && f.conversation_id === conversation,
      timeoutMs,
    );
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

describe("web-sync firing points S3a (message acceptance family)", () => {
  let h: Harness;
  let cookie: string;
  let memberId: string;
  let client: WsClient;
  let threadId: string;
  const rootMessageId = fixtureId();

  const app = createApp();
  const env = () => ({ ...h.env, WEB_SYNC_HUB: h.webSyncHub });

  function post(convId: string, body: object) {
    return app.request(
      `${PUBLIC_ORIGIN}/api/v1/conversations/${convId}/messages`,
      {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: PUBLIC_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
      env(),
    );
  }

  beforeAll(async () => {
    h = await createHarness({ webSyncHub: { mode: "primary" } });
    cookie = await signInOwner(h);
    ({ memberId } = await seedFixtures(h));
    client = await WsClient.connect(h, cookie);
    await client.subscribe(conversationId);
  }, hookTimeout);

  afterAll(async () => {
    client?.close();
    await h?.dispose();
  });

  test(
    "F1: 通常会話への投稿が確定すると、その会話の changed が1回だけ届く",
    async () => {
      const res = await post(conversationId, {
        message_id: rootMessageId,
        content_md: "最初の投稿",
        recipients: [{ member_id: memberId }],
      });
      expect(res.status).toBe(200);
      await client.waitChanged(conversationId);
      // 集約窓（1秒）を越えて待っても2回目は来ない
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(client.changedFor(conversationId)).toHaveLength(1);
    },
    testTimeout,
  );

  test(
    "F2: スレッド作成が確定すると、親会話の changed が届く",
    async () => {
      const before = client.changedFor(conversationId).length;
      const res = await app.request(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${conversationId}/threads`,
        {
          method: "POST",
          headers: {
            Cookie: cookie,
            Origin: PUBLIC_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ root_message_id: rootMessageId }),
        },
        env(),
      );
      expect(res.status).toBe(201);
      const detail = (await res.json()) as { id: string };
      threadId = detail.id;
      expect(threadId).toBeTruthy();
      await client.waitFor(
        (f) =>
          f.type === "changed" &&
          f.conversation_id === conversationId &&
          client.changedFor(conversationId).length > before,
        20_000,
      );
    },
    testTimeout,
  );

  test(
    "F3: スレッド子への投稿が確定すると、子と親の両方に changed が届く",
    async () => {
      await client.subscribe(threadId);
      const res = await post(threadId, {
        message_id: fixtureId(),
        content_md: "スレッド内の投稿",
        recipients: [{ member_id: memberId }],
      });
      expect(res.status).toBe(200);
      await client.waitChanged(threadId);
      await client.waitChanged(conversationId);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(client.changedFor(threadId)).toHaveLength(1);
    },
    testTimeout,
  );

  test(
    "F4: 冪等な再送（同一 message_id）は成功しても changed を増やさない",
    async () => {
      const before = client.changedFor(conversationId).length;
      const res = await post(conversationId, {
        message_id: rootMessageId,
        content_md: "最初の投稿",
        recipients: [{ member_id: memberId }],
      });
      expect(res.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(client.changedFor(conversationId)).toHaveLength(before);
    },
    testTimeout,
  );

  test(
    "F5: WEB_SYNC_HUB の idFromName が同期的に例外を投げても、メッセージ投稿は通常成功し業務レコードが DB に存在する",
    async () => {
      const messageId = fixtureId();
      let idFromNameCalls = 0;
      const throwingHub = {
        idFromName() {
          idFromNameCalls += 1;
          throw new Error("boom: idFromName failed");
        },
        get() {
          throw new Error("should not be called");
        },
      } as unknown as DurableObjectNamespace;

      const res = await app.request(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${conversationId}/messages`,
        {
          method: "POST",
          headers: {
            Cookie: cookie,
            Origin: PUBLIC_ORIGIN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            message_id: messageId,
            content_md: "通知失敗時も確定する投稿",
            recipients: [{ member_id: memberId }],
          }),
        },
        { ...h.env, WEB_SYNC_HUB: throwingHub },
      );

      expect(res.status).toBe(200);
      expect(idFromNameCalls).toBe(1);
      const body = (await res.json()) as {
        ack: boolean;
        message_id: string;
        job_ids: string[];
      };
      expect(body.ack).toBe(true);
      expect(body.message_id).toBe(messageId);
      expect(body.job_ids).toHaveLength(1);

      const message = await h.appDb
        .prepare("SELECT id, content_md, delivery_status FROM messages WHERE id = ?")
        .bind(messageId)
        .first<{ id: string; content_md: string; delivery_status: string }>();
      expect(message).toEqual({
        id: messageId,
        content_md: "通知失敗時も確定する投稿",
        delivery_status: "accepted",
      });

      const job = await h.appDb
        .prepare("SELECT id, message_id, status FROM ai_jobs WHERE id = ?")
        .bind(body.job_ids[0])
        .first<{ id: string; message_id: string; status: string }>();
      expect(job).toEqual({
        id: body.job_ids[0],
        message_id: messageId,
        status: "queued",
      });
    },
    testTimeout,
  );
});
