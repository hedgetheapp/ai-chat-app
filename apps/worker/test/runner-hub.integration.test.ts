import { setTimeout as delay } from "node:timers/promises";
import type { WebSocket } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { newId } from "../src/settings/members";
import { createHarness, type Harness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const hookTimeout = 120_000;
const testTimeout = 60_000;
const wsPath = "/api/v1/runner/ws";
const runnerHeaders = { Authorization: `Bearer ${RUNNER_AUTH_TOKEN}` };

type Fixture = { provider: string; providerKey: string; member: string; conversation: string };

function upgrade(harness: Harness, runnerId: string, authenticated = true) {
  return harness.dispatchFetch(`${PUBLIC_ORIGIN}${wsPath}`, {
    headers: {
      Upgrade: "websocket",
      "X-Runner-Id": runnerId,
      ...(authenticated ? runnerHeaders : {}),
    },
  });
}

async function connect(harness: Harness, runnerId: string): Promise<WebSocket> {
  const response = await upgrade(harness, runnerId);
  expect(response.status).toBe(101);
  if (!response.webSocket) throw new Error("Missing WebSocket");
  return response.webSocket;
}

function nextMessage(socket: WebSocket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    socket.addEventListener(
      "message",
      ({ data }) => {
        if (typeof data !== "string") {
          reject(new Error("Expected a text WebSocket frame"));
          return;
        }

        try {
          resolve(JSON.parse(data));
        } catch (error) {
          reject(error);
        }
      },
      { once: true },
    );
  });
}

function nextClose(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    socket.addEventListener("close", ({ code, reason }) => resolve({ code, reason }), {
      once: true,
    });
  });
}

function disconnectAll(harness: Harness, cookie: string) {
  return harness.dispatchFetch(`${PUBLIC_ORIGIN}${wsPath}/disconnect-all`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN },
  });
}

async function signIn(harness: Harness): Promise<string> {
  const email = "runner-hub-owner@example.com";
  const password = "runner-test-password-1234";
  const auth = createAuth(harness.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
  const now = Date.now();
  const iso = new Date(now).toISOString();
  await harness.appDb
    .prepare(
      `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, 'Owner', ?, ?)`,
    )
    .bind(newId(now), user.id, iso, iso)
    .run();

  const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  const session = response.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Secure-better-auth.session_token="));
  if (!session) throw new Error("Missing Better Auth session cookie");
  return session.split(";", 1).join("");
}

async function seed(harness: Harness): Promise<Fixture> {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const provider = newId(now);
  const providerKey = `runner-${provider}`;
  const member = newId(now);
  const conversation = newId(now);
  const db = harness.appDb;

  await db.batch([
    db
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, supports_server_session, created_at, updated_at
         ) VALUES (?, ?, 'Codex', 'codex_exec', 1, ?, ?)`,
      )
      .bind(provider, providerKey, iso, iso),
    db
      .prepare(
        `INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
         VALUES (?, 'Member', ?, ?, ?)`,
      )
      .bind(member, provider, iso, iso),
    db
      .prepare(
        `INSERT INTO conversations (id, scope_type, created_at, updated_at)
         VALUES (?, 'main', ?, ?)`,
      )
      .bind(conversation, iso, iso),
  ]);
  return { provider, providerKey, member, conversation };
}

async function acceptJob(
  harness: Harness,
  cookie: string,
  fixture: Fixture,
  fixedMessageId?: string,
): Promise<string> {
  const messageId = fixedMessageId ?? newId(Date.now());
  const response = await harness.dispatchFetch(
    `${PUBLIC_ORIGIN}/api/v1/conversations/${fixture.conversation}/messages`,
    {
      method: "POST",
      headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({
        message_id: messageId,
        content_md: `投稿 ${messageId}`,
        recipients: [{ member_id: fixture.member }],
      }),
    },
  );
  expect(response.status).toBe(200);
  const ack = (await response.json()) as { ack: boolean; message_id: string; job_ids: string[] };
  expect(ack).toMatchObject({ ack: true, message_id: messageId });
  expect(ack.job_ids).toHaveLength(1);
  const jobId = ack.job_ids[0];
  if (!jobId) throw new Error("Missing job ID");
  return jobId;
}

describe("T-33 RunnerHub", () => {
  let harness: Harness;
  let cookie: string;

  beforeAll(async () => {
    harness = await createHarness({ runnerHub: {} });
    cookie = await signIn(harness);
  }, hookTimeout);

  afterEach(async () => {
    await disconnectAll(harness, cookie);
  }, testTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  test(
    "認証済みの WebSocket にジョブ受付の起床通知が届く",
    async () => {
      const fixture = await seed(harness);
      const socket = await connect(harness, "runner-wakeup");
      const message = nextMessage(socket);
      socket.accept();

      const jobId = await acceptJob(harness, cookie, fixture);
      expect(await message).toEqual({
        type: "job_wakeup",
        job_id: jobId,
        provider_id: fixture.provider,
      });
    },
    testTimeout,
  );

  test(
    "同じ runner_id の新規接続が旧接続を superseded で閉じる",
    async () => {
      const first = await connect(harness, "runner-reconnect");
      const closed = nextClose(first);
      first.accept();

      const second = await connect(harness, "runner-reconnect");
      second.accept();

      expect(await closed).toEqual({ code: 1000, reason: "superseded" });
      expect(second.readyState).toBe(1);
    },
    testTimeout,
  );

  test(
    "Bearer のない接続を 401 で拒否し、同じ runner_id の既存接続を維持する",
    async () => {
      const socket = await connect(harness, "runner-auth");
      const closed = nextClose(socket);
      socket.accept();

      const response = await upgrade(harness, "runner-auth", false);
      expect(response.status).toBe(401);
      expect(response.webSocket).toBeFalsy();

      const disconnected = await disconnectAll(harness, cookie);
      expect(disconnected.status).toBe(200);
      expect(await disconnected.json()).toEqual({ closed: 1 });
      expect(await closed).toEqual({ code: 1000, reason: "revoked" });
    },
    testTimeout,
  );

  test(
    "接続がなくてもジョブ受付が成功する",
    async () => {
      const disconnected = await disconnectAll(harness, cookie);
      expect(await disconnected.json()).toEqual({ closed: 0 });
      const jobId = await acceptJob(harness, cookie, await seed(harness));
      expect(
        await harness.appDb.prepare("SELECT status FROM ai_jobs WHERE id = ?").bind(jobId).first(),
      ).toEqual({ status: "queued" });
    },
    testTimeout,
  );

  test(
    "running ジョブの UI 取消が確定すると job_cancel が届く",
    async () => {
      const fixture = await seed(harness);
      const jobId = await acceptJob(harness, cookie, fixture);
      const runnerId = "runner-cancel";
      const claim = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
        method: "POST",
        headers: { ...runnerHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          runner_id: runnerId,
          runtime_env_id: "vm-a",
          eligible_provider_ids: [fixture.providerKey],
        }),
      });
      expect(claim.status).toBe(200);
      expect(await claim.json()).toMatchObject({ job: { id: jobId, status: "running" } });

      const socket = await connect(harness, runnerId);
      const message = nextMessage(socket);
      socket.accept();

      const cancel = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/jobs/${jobId}/cancel`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN },
      });
      expect(cancel.status).toBe(200);
      expect(await cancel.json()).toEqual({ status: "running", cancel_requested: true });
      expect(await message).toEqual({ type: "job_cancel", job_id: jobId });
    },
    testTimeout,
  );

  test(
    "期限を過ぎた接続に通知を送らず expired で閉じる",
    async () => {
      const maxConnectionMs = 250;
      const shortLived = await createHarness({ runnerHub: { maxConnectionMs } });
      try {
        const namespace = shortLived.runnerHub;
        if (!namespace) throw new Error("Missing RunnerHub binding");
        const stub = namespace.get(namespace.idFromName("primary-runner-hub"));
        const socket = await connect(shortLived, "runner-expiry");
        const closed = nextClose(socket);
        const frames: unknown[] = [];
        socket.addEventListener("message", ({ data }) => frames.push(data));
        socket.accept();

        // Alarm と通知直前の期限判定のどちらが先に動いてもよい。
        await delay(maxConnectionMs);
        const response = await stub.fetch("https://runner-hub.internal/notify-job-queued", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            job_id: "expired-test-job",
            provider_id: "expired-test-provider",
            queued_at: new Date().toISOString(),
          }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ delivered: 0 });
        expect(await closed).toEqual({ code: 1000, reason: "expired" });
        expect(frames).toEqual([]);
      } finally {
        await shortLived.dispose();
      }
    },
    testTimeout,
  );

  test(
    "disconnect-all がすべての接続を revoked で閉じる",
    async () => {
      const first = await connect(harness, "runner-revoke-a");
      const second = await connect(harness, "runner-revoke-b");
      const closed = Promise.all([nextClose(first), nextClose(second)]);
      first.accept();
      second.accept();

      const response = await disconnectAll(harness, cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ closed: 2 });
      expect(await closed).toEqual([
        { code: 1000, reason: "revoked" },
        { code: 1000, reason: "revoked" },
      ]);
    },
    testTimeout,
  );

  test(
    "disconnect-all は Runner Bearer だけでは拒否され、既存接続は通知を受信し続け、UI セッションでは revoked で閉じる",
    async () => {
      const fixture = await seed(harness);
      const socket = await connect(harness, "runner-disconnect-auth");
      const closed = nextClose(socket);
      socket.accept();

      // Bearer はあるが UI セッションがない要求は拒否される（Origin は正当なものを送る）。
      const rejected = await harness.dispatchFetch(`${PUBLIC_ORIGIN}${wsPath}/disconnect-all`, {
        method: "POST",
        headers: { ...runnerHeaders, Origin: PUBLIC_ORIGIN },
      });
      expect(rejected.status).toBe(401);

      // 拒否の後も既存接続は生きていて、起床通知を受信できる。
      const message = nextMessage(socket);
      const jobId = await acceptJob(harness, cookie, fixture);
      expect(await message).toEqual({
        type: "job_wakeup",
        job_id: jobId,
        provider_id: fixture.provider,
      });

      // UI セッション＋正当な Origin では切断できる。
      const response = await disconnectAll(harness, cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ closed: 1 });
      expect(await closed).toEqual({ code: 1000, reason: "revoked" });
    },
    testTimeout,
  );

  test(
    "Alarm が期限切れ接続を通知なしで expired で閉じる",
    async () => {
      const maxConnectionMs = 250;
      const shortLived = await createHarness({ runnerHub: { maxConnectionMs } });
      try {
        const socket = await connect(shortLived, "runner-alarm-expiry");
        const closed = nextClose(socket);
        socket.accept();

        // 通知もフレームも送らず、Alarm による切断だけを待つ。
        const result = await Promise.race([
          closed,
          delay(30_000).then(() => {
            throw new Error("Alarm による切断が時間内に起きなかった");
          }),
        ]);
        expect(result).toEqual({ code: 1000, reason: "expired" });
      } finally {
        await shortLived.dispose();
      }
    },
    testTimeout,
  );

  test(
    "同じ message_id の冪等再送では起床通知を二重に送らない",
    async () => {
      const fixture = await seed(harness);
      const socket = await connect(harness, "runner-idempotent");
      const frames: unknown[] = [];
      socket.addEventListener("message", ({ data }) => {
        if (typeof data === "string") frames.push(JSON.parse(data));
      });
      socket.accept();

      const messageId = newId(Date.now());
      const jobId = await acceptJob(harness, cookie, fixture, messageId);
      const resentJobId = await acceptJob(harness, cookie, fixture, messageId);
      expect(resentJobId).toBe(jobId);

      await delay(1_500);
      expect(frames).toEqual([
        { type: "job_wakeup", job_id: jobId, provider_id: fixture.provider },
      ]);
    },
    testTimeout,
  );

  // RUNNER_HUB 未設定時の受付成功は既存の b1-acceptance.integration.test.ts が検証する。
});
