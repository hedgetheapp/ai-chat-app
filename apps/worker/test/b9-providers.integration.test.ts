import { generateUuidV7 } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import { countJobsForMember, countJobsForProvider } from "../src/settings/jobs-summary";
import type { ConnectionCheckPort } from "../src/settings/providers";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const providersPath = "/api/v1/providers";
const initialTime = "2026-01-01T00:00:00.000Z";
const initialTimeMs = Date.parse(initialTime);
const hookTimeout = 120_000;
const testTimeout = 60_000;

function fixtureId() {
  return generateUuidV7({
    timestampMs: initialTimeMs,
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
}

async function signInOwner(harness: Harness): Promise<string> {
  const email = "b9-owner@example.com";
  const password = "owner-test-password-1234";
  const auth = createAuth(harness.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });

  await harness.appDb
    .prepare(
      `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, 'Owner', ?, ?)`,
    )
    .bind(fixtureId(), user.id, initialTime, initialTime)
    .run();

  const signIn = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: PUBLIC_ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  expect(signIn.status).toBe(200);

  const session = signIn.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith("__Secure-better-auth.session_token="));
  if (!session) {
    throw new Error("Missing Better Auth session cookie");
  }
  return session.split(";", 1).join("");
}

async function seedFixtures(db: D1Database) {
  const providerId = fixtureId();
  const otherProviderId = fixtureId();
  const memberId = fixtureId();
  const archivedMemberId = fixtureId();
  const conversationId = fixtureId();
  const messageId = fixtureId();

  const insertMember = (id: string, name: string, archived: 0 | 1) =>
    db
      .prepare(
        `INSERT INTO ai_members (id, name, provider_id, is_archived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, name, providerId, archived, initialTime, initialTime);

  const insertJob = (targetMemberId: string, status: string) =>
    db
      .prepare(
        `INSERT INTO ai_jobs (
           id, message_id, conversation_id, turn_group_id, turn_seq, target_member_id,
           provider_id, effective_config_hash, job_type, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'chat_reply', ?, ?, ?)`,
      )
      .bind(
        fixtureId(),
        messageId,
        conversationId,
        messageId,
        targetMemberId,
        providerId,
        "0".repeat(64),
        status,
        initialTime,
        initialTime,
      );

  await db.batch([
    db
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, is_enabled,
           supports_model_selection, supports_effort_selection, supports_custom_prompt,
           supports_usage_reporting, supports_server_session, supports_file_injection,
           supports_streaming, observed_model_only, capabilities_meta_json, created_at, updated_at
         ) VALUES (?, 'codex_exec', 'Codex', 'codex_exec', 0,
                   1, 1, 1, 1, 0, 1, 0, 0, ?, ?, ?)`,
      )
      .bind(providerId, '{"history_limit":12}', initialTime, initialTime),
    db
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type,
           observed_model_only, capabilities_meta_json, created_at, updated_at
         ) VALUES (?, 'muse_gadget', 'Muse', 'muse_gadget', 1, ?, ?, ?)`,
      )
      .bind(otherProviderId, "{invalid", initialTime, initialTime),
    db
      .prepare(
        `INSERT INTO ai_provider_models (
           id, provider_id, model_slug, display_name,
           allowed_efforts_json, is_default, is_enabled, sort_order
         ) VALUES (?, ?, 'model-a', 'Model A', ?, 1, 1, 5)`,
      )
      .bind(fixtureId(), providerId, '["low","high"]'),
    insertMember(memberId, "Active member", 0),
    insertMember(archivedMemberId, "Archived member", 1),
    db
      .prepare(
        `INSERT INTO conversations (id, scope_type, created_at, updated_at)
         VALUES (?, 'main', ?, ?)`,
      )
      .bind(conversationId, initialTime, initialTime),
    db
      .prepare(
        `INSERT INTO messages (
           id, conversation_id, server_seq, turn_seq, sender_type, content_md, created_at, updated_at
         ) VALUES (?, ?, 1, 1, 'user', 'Test message', ?, ?)`,
      )
      .bind(messageId, conversationId, initialTime, initialTime),
    insertJob(memberId, "queued"),
    insertJob(memberId, "running"),
    insertJob(archivedMemberId, "queued"),
    insertJob(memberId, "completed"),
  ]);

  return { providerId, otherProviderId, memberId, archivedMemberId };
}

describe("T-08 B9 接続設定とジョブ集計", () => {
  let harness: Harness;
  let cookie: string;
  let fixtures: Awaited<ReturnType<typeof seedFixtures>>;

  beforeAll(async () => {
    harness = await createHarness();
    cookie = await signInOwner(harness);
    fixtures = await seedFixtures(harness.appDb);
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  function createTestApp(now: () => number, connectionCheck?: ConnectionCheckPort) {
    // 設定ルートは createApp に組み込み済み。接続確認ポートは AppOptions 経由で注入する
    // （ルートの二重登録は先勝ちで既定ポートが使われてしまうため、再登録はしない）。
    return createApp({ now, connectionCheckPort: connectionCheck });
  }

  function request(app: ReturnType<typeof createTestApp>, path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    headers.set("Cookie", cookie);
    headers.set("Origin", PUBLIC_ORIGIN);
    return app.request(`${PUBLIC_ORIGIN}${path}`, { ...init, headers }, harness.env);
  }

  function readState() {
    return harness.appDb
      .prepare("SELECT is_enabled, updated_at FROM ai_providers WHERE id = ?")
      .bind(fixtures.providerId)
      .first<{ is_enabled: number; updated_at: string }>();
  }

  async function withRunnerHeartbeats(
    lastHeartbeatTimes: readonly string[],
    verify: (runnerIds: string[]) => Promise<void>,
  ): Promise<void> {
    const db = harness.appDb;
    const rows = lastHeartbeatTimes.map((lastHeartbeatAt) => ({
      runnerId: fixtureId(),
      lastHeartbeatAt,
    }));
    const runnerIds = rows.map(({ runnerId }) => runnerId);
    try {
      await db.batch(
        rows.map(({ runnerId, lastHeartbeatAt }) =>
          db
            .prepare(
              `INSERT INTO runner_heartbeats
                 (runner_id, host_label, boot_id, ws_connected, active_jobs_count, last_heartbeat_at)
               VALUES (?, 'B9 Runner fixture', 'b9-fixture-boot', 0, 0, ?)`,
            )
            .bind(runnerId, lastHeartbeatAt),
        ),
      );
      await verify(runnerIds);
    } finally {
      await db.batch(
        runnerIds.map((runnerId) =>
          db.prepare("DELETE FROM runner_heartbeats WHERE runner_id = ?").bind(runnerId),
        ),
      );
    }
  }

  async function expectDefaultConnectionCheck(
    judgedAtMs: number,
    outcome: "ok" | "failed",
  ): Promise<void> {
    const app = createTestApp(() => judgedAtMs);
    const path = `${providersPath}/${fixtures.providerId}/connection-check`;
    const response = await request(app, path, { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      provider_id: fixtures.providerId,
      outcome,
      reason: outcome === "ok" ? "ok" : "runner_unreachable",
      checked_at: new Date(judgedAtMs).toISOString(),
    });
  }

  test(
    "一覧に能力フラグ、モデル、版、利用メンバー総数、ジョブ件数を返す",
    async () => {
      const app = createTestApp(() => initialTimeMs);
      const response = await request(app, providersPath);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        providers: [
          {
            id: fixtures.providerId,
            provider_key: "codex_exec",
            display_name: "Codex",
            adapter_type: "codex_exec",
            is_enabled: 0,
            supports_model_selection: 1,
            supports_effort_selection: 1,
            supports_custom_prompt: 1,
            supports_usage_reporting: 1,
            supports_server_session: 0,
            supports_file_injection: 1,
            supports_streaming: 0,
            observed_model_only: 0,
            capabilities_meta_json: { history_limit: 12 },
            updated_at: initialTime,
            member_count: 2,
            jobs: { queued: 2, running: 1 },
            models: [
              {
                model_slug: "model-a",
                display_name: "Model A",
                allowed_efforts_json: ["low", "high"],
                is_default: 1,
                is_enabled: 1,
                sort_order: 5,
              },
            ],
          },
          {
            id: fixtures.otherProviderId,
            provider_key: "muse_gadget",
            display_name: "Muse",
            adapter_type: "muse_gadget",
            is_enabled: 1,
            supports_model_selection: 0,
            supports_effort_selection: 0,
            supports_custom_prompt: 0,
            supports_usage_reporting: 0,
            supports_server_session: 0,
            supports_file_injection: 0,
            supports_streaming: 0,
            observed_model_only: 1,
            capabilities_meta_json: null,
            updated_at: initialTime,
            member_count: 0,
            jobs: { queued: 0, running: 0 },
            models: [],
          },
          {
            // migration 0032 の登録形（is_enabled=0）。有効化は段4の別判断
            id: "prov-stencil-glimmer",
            provider_key: "stencil_glimmer",
            display_name: "Stencil Cloud (Glimmer)",
            adapter_type: "openai_http",
            is_enabled: 0,
            supports_model_selection: 1,
            supports_effort_selection: 1,
            supports_custom_prompt: 1,
            supports_usage_reporting: 1,
            supports_server_session: 0,
            supports_file_injection: 0,
            supports_streaming: 0,
            observed_model_only: 0,
            capabilities_meta_json: {
              connection_type: "openai_http",
              wake: "on_assignment",
              progress_reporting: "tool_steps",
              result_fixation: "app_persistence",
            },
            updated_at: "2026-12-27T00:00:00.000Z",
            member_count: 0,
            jobs: { queued: 0, running: 0 },
            models: [
              {
                model_slug: "meta/muse-glimmer-1.5",
                display_name: "Muse Glimmer 1.5",
                allowed_efforts_json: ["low", "medium", "high", "xhigh"],
                is_default: 1,
                is_enabled: 1,
                sort_order: 0,
              },
            ],
          },
        ],
      });
    },
    testTimeout,
  );

  test(
    "無効な接続でも既定ポートと注入ポートで確認でき、状態を保存しない",
    async () => {
      const now = () => initialTimeMs + 1000;
      const path = `${providersPath}/${fixtures.providerId}/connection-check`;
      const before = await readState();
      expect(before).toEqual({ is_enabled: 0, updated_at: initialTime });

      const unavailable = await request(createTestApp(now), path, { method: "POST" });
      expect(unavailable.status).toBe(200);
      expect(await unavailable.json()).toEqual({
        provider_id: fixtures.providerId,
        outcome: "failed",
        reason: "runner_unreachable",
        checked_at: new Date(now()).toISOString(),
      });

      const port: ConnectionCheckPort = {
        async check(provider) {
          expect(provider.id).toBe(fixtures.providerId);
          expect(provider.is_enabled).toBe(0);
          return { outcome: "ok" };
        },
      };
      const available = await request(createTestApp(now, port), path, { method: "POST" });
      expect(available.status).toBe(200);
      expect(await available.json()).toEqual({
        provider_id: fixtures.providerId,
        outcome: "ok",
        reason: "ok",
        checked_at: new Date(now()).toISOString(),
      });
      expect(await readState()).toEqual(before);
    },
    testTimeout,
  );

  test(
    "新鮮な心拍が1件あれば、WebSocket未接続でも未注入の接続確認は成功し状態を保存しない",
    async () => {
      const now = () => initialTimeMs + 60_000;
      const before = await readState();
      expect(before).toEqual({ is_enabled: 0, updated_at: initialTime });
      const staleTime = new Date(initialTimeMs - 200_000).toISOString();

      await withRunnerHeartbeats([staleTime, "not-a-timestamp", initialTime], async () => {
        await expectDefaultConnectionCheck(now(), "ok");

        const port: ConnectionCheckPort = {
          async check() {
            return { outcome: "failed", reason: "auth_failed" };
          },
        };
        const path = `${providersPath}/${fixtures.providerId}/connection-check`;
        const injected = await request(createTestApp(now, port), path, { method: "POST" });
        expect(injected.status).toBe(200);
        expect(await injected.json()).toEqual({
          provider_id: fixtures.providerId,
          outcome: "failed",
          reason: "auth_failed",
          checked_at: new Date(now()).toISOString(),
        });
        expect(await readState()).toEqual(before);
      });
    },
    testTimeout,
  );

  test(
    "心拍が150秒を1ms超えた行だけなら、未注入の接続確認は到達不能",
    async () => {
      await withRunnerHeartbeats([initialTime], async ([runnerId]) => {
        const judgedAtMs = initialTimeMs + 150_001;
        await expectDefaultConnectionCheck(judgedAtMs, "failed");

        const app = createTestApp(() => judgedAtMs);
        const status = await request(app, "/api/v1/runner/status");
        expect(status.status).toBe(200);
        expect(await status.json()).toMatchObject({
          online_window_sec: 150,
          runners: [{ runner_id: runnerId, status: "offline" }],
        });
      });
    },
    testTimeout,
  );

  test(
    "心拍がちょうど150秒なら、未注入の接続確認とRunner状態は共にオンライン",
    async () => {
      await withRunnerHeartbeats([initialTime], async ([runnerId]) => {
        const judgedAtMs = initialTimeMs + 150_000;
        await expectDefaultConnectionCheck(judgedAtMs, "ok");

        const app = createTestApp(() => judgedAtMs);
        const status = await request(app, "/api/v1/runner/status");
        expect(status.status).toBe(200);
        expect(await status.json()).toMatchObject({
          online_window_sec: 150,
          runners: [{ runner_id: runnerId, status: "online" }],
        });
      });
    },
    testTimeout,
  );

  test(
    "読めない時刻の心拍しかなければ、未注入の接続確認は到達不能",
    async () => {
      await withRunnerHeartbeats(["not-a-timestamp"], async () => {
        await expectDefaultConnectionCheck(initialTimeMs, "failed");
      });
    },
    testTimeout,
  );

  test(
    "同じ時刻の状態変更で版が進み、同一本文の再送では版が変わらない",
    async () => {
      const app = createTestApp(() => initialTimeMs);

      const setEnabled = (body: object) =>
        request(app, `${providersPath}/${fixtures.providerId}/enabled`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

      const body = {
        is_enabled: 1,
        expected_is_enabled: 0,
        expected_updated_at: initialTime,
      };
      const enabled = await setEnabled(body);
      const current = { is_enabled: 1, updated_at: new Date(initialTimeMs + 1).toISOString() };
      expect(enabled.status).toBe(200);
      expect(await enabled.json()).toEqual(current);

      const retry = await setEnabled(body);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual(current);

      for (const staleBody of [
        { is_enabled: 0, expected_is_enabled: 0 },
        { is_enabled: 0, expected_is_enabled: 1, expected_updated_at: initialTime },
      ]) {
        const stale = await setEnabled(staleBody);
        expect(stale.status).toBe(409);
        expect(await stale.json()).toEqual({ error: "stale_state", current });
      }

      const missing = await setEnabled({ expected_is_enabled: 1 });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toMatchObject({
        error: "validation_error",
        details: [{ field: "is_enabled" }],
      });
      expect(await readState()).toEqual(current);
    },
    testTimeout,
  );

  test(
    "受付時の接続と対象メンバーで待機中・作業中を個別に数える",
    async () => {
      const { appDb } = harness;
      const { providerId, otherProviderId, memberId, archivedMemberId } = fixtures;
      const providerCounts = { queued: 2, running: 1 };
      const memberCounts = { queued: 1, running: 1 };

      expect(await countJobsForProvider(appDb, providerId)).toEqual(providerCounts);
      expect(await countJobsForMember(appDb, memberId)).toEqual(memberCounts);

      await appDb
        .prepare("UPDATE ai_members SET provider_id = ?, updated_at = ? WHERE id = ?")
        .bind(otherProviderId, new Date(initialTimeMs + 4000).toISOString(), memberId)
        .run();

      expect(await countJobsForProvider(appDb, providerId)).toEqual(providerCounts);
      expect(await countJobsForProvider(appDb, otherProviderId)).toEqual({ queued: 0, running: 0 });
      expect(await countJobsForMember(appDb, memberId)).toEqual(memberCounts);

      const app = createTestApp(() => initialTimeMs + 4000);
      const providers = await request(app, providersPath);
      expect(providers.status).toBe(200);
      expect(await providers.json()).toMatchObject({
        providers: [
          { id: providerId, jobs: providerCounts },
          { id: otherProviderId, jobs: { queued: 0, running: 0 } },
          { id: "prov-stencil-glimmer", jobs: { queued: 0, running: 0 } },
        ],
      });

      const members = await request(app, "/api/v1/members?include_archived=1");
      expect(members.status).toBe(200);
      expect(await members.json()).toMatchObject({
        members: [
          { id: memberId, provider_id: otherProviderId, jobs: memberCounts },
          { id: archivedMemberId, provider_id: providerId, jobs: { queued: 1, running: 0 } },
        ],
      });

      const detail = await request(app, `/api/v1/members/${memberId}`);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({
        id: memberId,
        provider_id: otherProviderId,
        jobs: memberCounts,
      });
    },
    testTimeout,
  );
});
