import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import * as members from "../src/settings/members";
import { createHarness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN, type Harness } from "./harness";

// 束D P-1 実装 S3d（B9 サーバー側配線：b9_revision）の受け入れテスト。
// 設計 design-p1.md §8.2／§14（S3d）に合わせ、b9_revision が +1 されるのは
// 既配信メッセージ行の書き換え（structured_actions_json の UPDATE：
// runner-api.ts の task_organize claim 経路／registry.ts の task_organize complete 経路）の2か所だけであることを確認する。
// - R1: 新規会話の sync 応答に b9_revision = 0 が出る
// - R2: 通常の新規メッセージ確定では増えず、sync／詳細／一覧の3経路で同じ値（0）が出る
// - R3: 冪等な再送（実変更なし）では増えない
// - R4: 2件目の通常メッセージ確定でも増えない
// - R5: スレッド会話のアーカイブ切替では増えず、DB の値と一致する
// - R6: task_organize 受付では増えず、claim（runner-api.ts）で +1、complete（registry.ts）でさらに +1 される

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

async function seedOrganizeFixtures(
  h: Harness,
): Promise<{ providerKey: string; memberId: string; conversationId: string }> {
  const now = new Date().toISOString();
  const providerId = fixtureId();
  const providerKey = `test-org-${providerId}`;
  const memberId = fixtureId();
  const orgConversationId = fixtureId();
  await h.appDb.batch([
    h.appDb
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, is_enabled, supports_model_selection,
           supports_effort_selection, supports_custom_prompt, created_at, updated_at
         ) VALUES (?, ?, 'Codex Organize', 'codex_exec', 1, 1, 1, 1, ?, ?)`,
      )
      .bind(providerId, providerKey, now, now),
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
         ) VALUES (?, 'Organizer', ?, 'model-a', 'high', 'Organize prompt', ?, ?)`,
      )
      .bind(memberId, providerId, now, now),
    h.appDb
      .prepare(
        "INSERT INTO conversations (id, scope_type, project_id, created_at, updated_at) VALUES (?, 'main', NULL, ?, ?)",
      )
      .bind(orgConversationId, now, now),
  ]);
  return { providerKey, memberId, conversationId: orgConversationId };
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

  async function syncRevision(targetConversationId = conversationId): Promise<unknown> {
    const res = await request(`/api/v1/conversations/${targetConversationId}/sync`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    return body.b9_revision;
  }

  function runnerRequest(path: string, body: unknown) {
    return app.request(
      `${PUBLIC_ORIGIN}${path}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${RUNNER_AUTH_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
      h.env,
    );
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
    "R2: 通常メッセージ確定では増えず、sync／詳細／一覧で同じ値（0）が出る",
    async () => {
      const res = await postMessage(firstMessageId);
      expect(res.status).toBe(200);
      expect(await syncRevision()).toBe(0);

      const detail = await request(`/api/v1/conversations/${conversationId}`);
      expect(detail.status).toBe(200);
      expect(((await detail.json()) as Record<string, unknown>).b9_revision).toBe(0);

      const list = await request(`/api/v1/conversations`);
      expect(list.status).toBe(200);
      const items = ((await list.json()) as { items?: Record<string, unknown>[] }).items ?? [];
      const mine = items.find((item) => item.id === conversationId);
      expect(mine?.b9_revision).toBe(0);
    },
    testTimeout,
  );

  test(
    "R3: 冪等な再送（実変更なし）では増えない",
    async () => {
      const res = await postMessage(firstMessageId);
      expect(res.status).toBe(200);
      expect(await syncRevision()).toBe(0);
    },
    testTimeout,
  );

  test(
    "R4: 2件目の通常メッセージ確定でも増えない",
    async () => {
      const res = await postMessage(fixtureId());
      expect(res.status).toBe(200);
      expect(await syncRevision()).toBe(0);
    },
    testTimeout,
  );

  test(
    "R5: スレッド会話のアーカイブ切替では b9_revision は増えず、DB の値と一致する",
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
      expect(archived.b9_revision).toBe(thread.b9_revision);

      const dbRow = await h.appDb
        .prepare("SELECT b9_revision FROM conversations WHERE id = ?")
        .bind(thread.id)
        .first<{ b9_revision: number }>();
      expect(dbRow?.b9_revision).toBe(archived.b9_revision);
    },
    testTimeout,
  );

  test(
    "R6: 既配信行の structured_actions_json 更新（task_organize claim／complete）でのみ b9_revision が +1 される",
    async () => {
      const org = await seedOrganizeFixtures(h);
      expect(await syncRevision(org.conversationId)).toBe(0);

      // 1) task_organize の新規受付（新規行の追加）では b9_revision は増えない
      const acceptRes = await request(`/api/v1/conversations/${org.conversationId}/messages`, {
        method: "POST",
        body: JSON.stringify({
          message_id: fixtureId(),
          content_md: "タスクを整理して",
          job_type: "task_organize",
          recipients: [{ member_id: org.memberId }],
        }),
      });
      expect(acceptRes.status).toBe(200);
      const accepted = (await acceptRes.json()) as { job_ids: string[] };
      const jobId = accepted.job_ids[0];
      expect(jobId).toBeDefined();
      expect(await syncRevision(org.conversationId)).toBe(0);

      // 2) task_organize claim（runner-api.ts での structured_actions_json UPDATE）で 0 -> 1
      const claimRes = await runnerRequest("/api/v1/runner/jobs/claim", {
        runner_id: "runner-s3d",
        eligible_provider_ids: [org.providerKey],
      });
      expect(claimRes.status).toBe(200);
      const claimed = (await claimRes.json()) as {
        job: { id: string };
        lease_token: string;
        attempt_generation: number;
      };
      expect(claimed.job.id).toBe(jobId);
      expect(await syncRevision(org.conversationId)).toBe(1);

      const detailAfterClaim = await request(`/api/v1/conversations/${org.conversationId}`);
      expect(detailAfterClaim.status).toBe(200);
      expect(((await detailAfterClaim.json()) as Record<string, unknown>).b9_revision).toBe(1);

      // 3) task_organize complete（registry.ts での structured_actions_json UPDATE）で 1 -> 2
      const structuredActions = {
        add_user_tasks: [{ item_key: "add-1", title: "追加タスク" }],
        reorder_user_tasks: [],
        delegate_ai_tasks: [],
        link_documents: [],
      };
      const sessionOutcome = {
        mode: "fresh_initial",
        provider_session_id: null,
        discard_session_id: null,
        actual_model: "model-a",
        actual_effort: "high",
        observed_model: null,
        usage: null,
      };
      const payloadHash = await defaultWebCryptoSha256Hex(
        JSON.stringify({
          content_md: "整理案です",
          runtime_env_id: null,
          session_outcome: sessionOutcome,
          structured_actions: structuredActions,
        }),
      );
      const completeRes = await runnerRequest(`/api/v1/runner/jobs/${claimed.job.id}/complete`, {
        lease_token: claimed.lease_token,
        attempt_generation: claimed.attempt_generation,
        result_id: `${claimed.job.id}:${claimed.attempt_generation}`,
        payload_hash: payloadHash,
        payload: {
          content_md: "整理案です",
          structured_actions: structuredActions,
        },
        session_outcome: sessionOutcome,
        runtime_env_id: null,
      });
      expect(completeRes.status).toBe(200);
      expect(await syncRevision(org.conversationId)).toBe(2);

      const dbRow = await h.appDb
        .prepare("SELECT b9_revision FROM conversations WHERE id = ?")
        .bind(org.conversationId)
        .first<{ b9_revision: number }>();
      expect(dbRow?.b9_revision).toBe(2);
    },
    testTimeout,
  );
});
