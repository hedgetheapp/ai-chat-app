import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import * as members from "../src/settings/members";
import { createHarness, PUBLIC_ORIGIN, type Harness } from "./harness";

// 束D P-1 実装 S3d（B9 サーバー側配線：b9_revision）の受け入れテスト。
// DeepSeek 切替にあたり実装より先に固定した（fail-before / pass-after の対照を取る）。
// 見るのは次の4点だけ：
// - 新規会話の sync 応答に b9_revision = 0 が出る
// - メッセージ確定（updated_at が動く書き込み）でちょうど +1 され、
//   sync／詳細／一覧の3経路で同じ値が出る
// - 冪等な再送（実変更なし）では増えない
// - 2件目の確定でさらに +1 される

const hookTimeout = 120_000;
const testTimeout = 60_000;
const appUserId = "websync-s3d-app-user";
const conversationId = "websync-s3d-conv";

function fixtureId(): string {
  return members.newId(Date.now());
}

async function signInOwner(h: Harness): Promise<string> {
  const email = "websync-s3d-owner@example.com";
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

describe("web-sync B9 revision wiring (S3d)", () => {
  let h: Harness;
  let cookie: string;
  let memberId: string;
  const app = createApp();
  const firstMessageId = fixtureId();

  function request(path: string, init?: RequestInit) {
    return app.request(
      `${PUBLIC_ORIGIN}${path}`,
      {
        ...init,
        headers: {
          Cookie: cookie,
          Origin: PUBLIC_ORIGIN,
          "Content-Type": "application/json",
          ...(init?.headers ?? {}),
        },
      },
      h.env,
    );
  }

  async function syncRevision(): Promise<unknown> {
    const res = await request(`/api/v1/conversations/${conversationId}/sync`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    return body.b9_revision;
  }

  function postMessage(messageId: string) {
    return request(`/api/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message_id: messageId,
        content_md: "投稿",
        recipients: [{ member_id: memberId }],
      }),
    });
  }

  beforeAll(async () => {
    h = await createHarness();
    cookie = await signInOwner(h);
    ({ memberId } = await seedFixtures(h));
  }, hookTimeout);

  afterAll(async () => {
    await h?.dispose();
  });

  test(
    "R1: 新規会話の sync 応答に b9_revision = 0 が出る",
    async () => {
      expect(await syncRevision()).toBe(0);
    },
    testTimeout,
  );

  test(
    "R2: メッセージ確定で +1 され、sync／詳細／一覧で同じ値が出る",
    async () => {
      const res = await postMessage(firstMessageId);
      expect(res.status).toBe(200);
      expect(await syncRevision()).toBe(1);

      const detail = await request(`/api/v1/conversations/${conversationId}`);
      expect(detail.status).toBe(200);
      expect(((await detail.json()) as Record<string, unknown>).b9_revision).toBe(1);

      const list = await request(`/api/v1/conversations`);
      expect(list.status).toBe(200);
      const items = ((await list.json()) as { items?: Record<string, unknown>[] }).items ?? [];
      const mine = items.find((item) => item.id === conversationId);
      expect(mine?.b9_revision).toBe(1);
    },
    testTimeout,
  );

  test(
    "R3: 冪等な再送（実変更なし）では増えない",
    async () => {
      const res = await postMessage(firstMessageId);
      expect(res.status).toBe(200);
      expect(await syncRevision()).toBe(1);
    },
    testTimeout,
  );

  test(
    "R4: 2件目の確定でさらに +1 される",
    async () => {
      const res = await postMessage(fixtureId());
      expect(res.status).toBe(200);
      expect(await syncRevision()).toBe(2);
    },
    testTimeout,
  );

  test(
    "R5: スレッド会話のアーカイブ切替で b9_revision が +1 され、DB の値と一致する",
    async () => {
      const rootMessageId = fixtureId();
      const postRes = await postMessage(rootMessageId);
      expect(postRes.status).toBe(200);

      const createThreadRes = await request(`/api/v1/conversations/${conversationId}/threads`, {
        method: "POST",
        body: JSON.stringify({ root_message_id: rootMessageId }),
      });
      expect(createThreadRes.status).toBe(201);
      const thread = (await createThreadRes.json()) as {
        id: string;
        is_archived: number;
        b9_revision: number;
      };
      expect(thread.is_archived).toBe(0);
      expect(thread.b9_revision).toBe(0);

      const archiveRes = await request(`/api/v1/conversations/${thread.id}/archive`, {
        method: "POST",
        body: JSON.stringify({ is_archived: true }),
      });
      expect(archiveRes.status).toBe(200);
      const archived = (await archiveRes.json()) as {
        is_archived: number;
        b9_revision: number;
      };
      expect(archived.is_archived).toBe(1);
      expect(archived.b9_revision).toBe(thread.b9_revision + 1);

      const dbRow = await h.appDb
        .prepare("SELECT b9_revision FROM conversations WHERE id = ?")
        .bind(thread.id)
        .first<{ b9_revision: number }>();
      expect(dbRow?.b9_revision).toBe(archived.b9_revision);
    },
    testTimeout,
  );
});
