import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import type { JobRow } from "../src/jobs/shared";
import { newId } from "../src/settings/members";
import { createHarness, type Harness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const initial = Date.parse("2026-01-01T00:00:00.000Z");
const hookTimeout = 120_000;
const testTimeout = 60_000;

type Fixture = {
  provider: string;
  providerKey: string;
  conversation: string;
  members: [string, string];
};

type Claim = {
  job: JobRow & { provider_key: string };
  lease_token: string;
  attempt_generation: number;
  session_plan: {
    mode: string;
    provider_session_id: string | null;
    execution_session_id: string | null;
  };
};

function ownership(claim: Claim) {
  return { lease_token: claim.lease_token, attempt_generation: claim.attempt_generation };
}

describe("考え中表示 U2 進捗の専用口と同期露出", () => {
  let harness: Harness;
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let clock = initial;

  const iso = () => new Date(clock).toISOString();
  const id = () => newId(clock);

  beforeAll(async () => {
    harness = await createHarness();
    app = createApp({ now: () => clock });
    const email = "thinking-display-u2-owner@example.com";
    const password = "thinking-test-password-1234";
    const auth = createAuth(harness.env, { allowSignUp: true });
    const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
    await harness.appDb
      .prepare(
        `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, 'Owner', ?, ?)`,
      )
      .bind(id(), user.id, iso(), iso())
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
    cookie = session.split(";", 1).join("");
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  beforeEach(() => {
    clock = initial;
  });

  function post(path: string, body: object, runner: boolean) {
    return app.request(
      `${PUBLIC_ORIGIN}${path}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(runner
            ? { Authorization: `Bearer ${RUNNER_AUTH_TOKEN}` }
            : { Cookie: cookie, Origin: PUBLIC_ORIGIN }),
        },
        body: JSON.stringify(body),
      },
      harness.env,
    );
  }

  function get(path: string) {
    return app.request(`${PUBLIC_ORIGIN}${path}`, { headers: { Cookie: cookie } }, harness.env);
  }

  async function seed(): Promise<Fixture> {
    const providerUuid = id();
    const providerKey = `runner-${providerUuid}`;
    const conversation = id();
    const members: Fixture["members"] = [id(), id()];
    const db = harness.appDb;
    await db.batch([
      db
        .prepare(
          `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, supports_server_session, created_at, updated_at
         ) VALUES (?, ?, 'Codex', 'codex_exec', 1, ?, ?)`,
        )
        .bind(providerUuid, providerKey, iso(), iso()),
      ...members.map((member) =>
        db
          .prepare(
            `INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
         VALUES (?, 'Member', ?, ?, ?)`,
          )
          .bind(member, providerUuid, iso(), iso()),
      ),
      db
        .prepare(
          `INSERT INTO conversations (id, scope_type, created_at, updated_at) VALUES (?, 'main', ?, ?)`,
        )
        .bind(conversation, iso(), iso()),
    ]);
    return { provider: providerUuid, providerKey, conversation, members };
  }

  async function accept(fixture: Fixture, member = fixture.members[0]) {
    const messageId = id();
    const response = await post(
      `/api/v1/conversations/${fixture.conversation}/messages`,
      {
        message_id: messageId,
        content_md: `投稿 ${messageId}`,
        recipients: [{ member_id: member }],
      },
      false,
    );
    expect(response.status).toBe(200);
    const ack = (await response.json()) as { job_ids: string[] };
    const jobId = ack.job_ids[0];
    if (!jobId) throw new Error("Missing job ID");
    return { jobId, messageId };
  }

  async function take(fixture: Fixture, expectedJob: string): Promise<Claim> {
    const response = await post(
      "/api/v1/runner/jobs/claim",
      {
        runner_id: "runner-test",
        runtime_env_id: "vm-a",
        eligible_provider_ids: [fixture.providerKey],
      },
      true,
    );
    expect(response.status).toBe(200);
    const result = (await response.json()) as Claim;
    expect(result.job.id).toBe(expectedJob);
    // claim 直後は queued のため、started を打って running にする
    const started = await post(
      `/api/v1/runner/jobs/${expectedJob}/started`,
      { lease_token: result.lease_token, attempt_generation: result.attempt_generation },
      true,
    );
    expect(started.status).toBe(200);
    return result;
  }

  function progress(claim: Claim, body: object) {
    return post(
      `/api/v1/runner/jobs/${claim.job.id}/progress`,
      { ...ownership(claim), ...body },
      true,
    );
  }

  async function syncConversation(conversationId: string) {
    const response = await get(`/api/v1/conversations/${conversationId}/sync?after_seq=0`);
    expect(response.status).toBe(200);
    return (await response.json()) as {
      messages: Array<Record<string, unknown>>;
      job_snapshot: Array<Record<string, unknown>>;
    };
  }

  test(
    "phase の進捗が受理され、同期スナップショットの live_phase に出る",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const response = await progress(claim, { seq: 1, kind: "phase", phase: "確認中" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
      const sync = await syncConversation(fixture.conversation);
      const snapshot = sync.job_snapshot.find((job) => job.job_id === jobId);
      expect(snapshot?.live_phase).toBe("確認中");
      expect(snapshot?.live_summary).toBeNull();
    },
    testTimeout,
  );

  test(
    "同期スナップショットに実行席（target_member_id）が出る",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture, fixture.members[1]);
      const sync = await syncConversation(fixture.conversation);
      const snapshot = sync.job_snapshot.find((job) => job.job_id === jobId);
      expect(snapshot?.target_member_id).toBe(fixture.members[1]);
    },
    testTimeout,
  );

  test(
    "public_summary の進捗が live_summary に出て、古い seq は受理されない",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      expect(
        await (await progress(claim, { seq: 5, kind: "public_summary", text: "途中経過" })).json(),
      ).toEqual({ accepted: true });
      expect(
        await (await progress(claim, { seq: 3, kind: "public_summary", text: "古い" })).json(),
      ).toEqual({ accepted: false });
      expect(
        await (await progress(claim, { seq: 5, kind: "public_summary", text: "同値" })).json(),
      ).toEqual({ accepted: false });
      const sync = await syncConversation(fixture.conversation);
      const snapshot = sync.job_snapshot.find((job) => job.job_id === jobId);
      expect(snapshot?.live_summary).toBe("途中経過");
      expect(snapshot?.live_phase).toBeNull();
    },
    testTimeout,
  );

  test(
    "所有権が違えば受理されず、存在しないジョブも静かに false",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const wrong = await post(
        `/api/v1/runner/jobs/${jobId}/progress`,
        {
          lease_token: "wrong-token",
          attempt_generation: claim.attempt_generation,
          seq: 1,
          kind: "phase",
          phase: "x",
        },
        true,
      );
      expect(await wrong.json()).toEqual({ accepted: false });
      const missing = await post(
        `/api/v1/runner/jobs/nonexistent-job/progress`,
        {
          lease_token: claim.lease_token,
          attempt_generation: 1,
          seq: 1,
          kind: "phase",
          phase: "x",
        },
        true,
      );
      expect(missing.status).toBe(200);
      expect(await missing.json()).toEqual({ accepted: false });
    },
    testTimeout,
  );

  test(
    "形の不正は 400（kind 不正、text 超過、本文超過、seq 不正）",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      expect((await progress(claim, { seq: 1, kind: "bogus" })).status).toBe(400);
      expect(
        (await progress(claim, { seq: 1, kind: "public_summary", text: "あ".repeat(200) })).status,
      ).toBe(400);
      expect((await progress(claim, { seq: 0, kind: "phase", phase: "x" })).status).toBe(400);
      const bigBody = await post(
        `/api/v1/runner/jobs/${jobId}/progress`,
        {
          ...ownership(claim),
          seq: 1,
          kind: "phase",
          phase: "x",
          padding: "p".repeat(2000),
        },
        true,
      );
      expect(bigBody.status).toBe(400);
    },
    testTimeout,
  );

  test(
    "終端後の遅着は受理されず、同期のライブ項目は null に戻る",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      expect(
        await (await progress(claim, { seq: 1, kind: "public_summary", text: "途中" })).json(),
      ).toEqual({ accepted: true });
      const content_md = "確定応答";
      const session_outcome = {
        mode: claim.session_plan.mode,
        provider_session_id: claim.session_plan.provider_session_id ?? "provider-session",
        discard_session_id: undefined,
        actual_model: null,
        actual_effort: undefined,
        observed_model: undefined,
        usage: { input_tokens: 3, output_tokens: 2, thinking_tokens: undefined, total_tokens: 5 },
      };
      const payload_hash = await defaultWebCryptoSha256Hex(
        JSON.stringify({ content_md, runtime_env_id: "vm-a", session_outcome }),
      );
      const completed = await post(
        `/api/v1/runner/jobs/${jobId}/complete`,
        {
          ...ownership(claim),
          result_id: `${jobId}:${claim.attempt_generation}`,
          payload_hash,
          session_outcome,
          payload: { content_md },
          runtime_env_id: "vm-a",
        },
        true,
      );
      expect(completed.status).toBe(200);
      expect(
        await (await progress(claim, { seq: 2, kind: "public_summary", text: "遅着" })).json(),
      ).toEqual({ accepted: false });
      const sync = await syncConversation(fixture.conversation);
      const snapshot = sync.job_snapshot.find((job) => job.job_id === jobId);
      expect(snapshot?.status).toBe("completed");
      expect(snapshot?.live_summary).toBeNull();
      expect(snapshot?.live_phase).toBeNull();
    },
    testTimeout,
  );

  test(
    "世代が変われば seq はリセットされて受理される",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      expect(
        await (await progress(claim, { seq: 9, kind: "phase", phase: "旧世代" })).json(),
      ).toEqual({ accepted: true });
      const nextGeneration = claim.attempt_generation + 1;
      await harness.appDb
        .prepare("UPDATE ai_jobs SET attempt_generation = ?, lease_token = ? WHERE id = ?")
        .bind(nextGeneration, "next-lease", jobId)
        .run();
      const response = await post(
        `/api/v1/runner/jobs/${jobId}/progress`,
        {
          lease_token: "next-lease",
          attempt_generation: nextGeneration,
          seq: 1,
          kind: "phase",
          phase: "新世代",
        },
        true,
      );
      expect(await response.json()).toEqual({ accepted: true });
      const row = await harness.appDb
        .prepare("SELECT accepted_seq, phase FROM job_live_progress WHERE job_id = ?")
        .bind(jobId)
        .first<{ accepted_seq: number; phase: string }>();
      expect(row?.accepted_seq).toBe(1);
      expect(row?.phase).toBe("新世代");
    },
    testTimeout,
  );

  test(
    "同期と履歴のメッセージに保存済みステップが付き、無い発言には付かない",
    async () => {
      const fixture = await seed();
      const { jobId, messageId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const content_md = "確定応答";
      const session_outcome = {
        mode: claim.session_plan.mode,
        provider_session_id: claim.session_plan.provider_session_id ?? "provider-session",
        discard_session_id: undefined,
        actual_model: null,
        actual_effort: undefined,
        observed_model: undefined,
        usage: { input_tokens: 3, output_tokens: 2, thinking_tokens: undefined, total_tokens: 5 },
      };
      const public_steps = { v: 1, items: [{ kind: "thought", text: "考え中" }] };
      const payload_hash = await defaultWebCryptoSha256Hex(
        JSON.stringify({ content_md, runtime_env_id: "vm-a", session_outcome, public_steps }),
      );
      const completed = await post(
        `/api/v1/runner/jobs/${jobId}/complete`,
        {
          ...ownership(claim),
          result_id: `${jobId}:${claim.attempt_generation}`,
          payload_hash,
          session_outcome,
          payload: { content_md, public_steps },
          runtime_env_id: "vm-a",
        },
        true,
      );
      expect(completed.status).toBe(200);
      const sync = await syncConversation(fixture.conversation);
      const reply = sync.messages.find((m) => m.sender_type === "ai_member");
      expect(reply?.public_steps).toEqual({
        v: 1,
        items: [{ kind: "thought", text: "考え中" }],
        truncated: false,
      });
      expect(reply).not.toHaveProperty("public_steps_json");
      const origin = sync.messages.find((m) => m.id === messageId);
      expect(origin).not.toHaveProperty("public_steps");

      const historyResponse = await get(
        `/api/v1/conversations/${fixture.conversation}/messages?before_seq=999999`,
      );
      expect(historyResponse.status).toBe(200);
      const history = (await historyResponse.json()) as {
        messages: Array<Record<string, unknown>>;
      };
      const historyReply = history.messages.find((m) => m.sender_type === "ai_member");
      expect(historyReply?.public_steps).toEqual({
        v: 1,
        items: [{ kind: "thought", text: "考え中" }],
        truncated: false,
      });
    },
    testTimeout,
  );

  function createFakeWebSyncHub() {
    const notified: string[] = [];
    const hub = {
      idFromName(name: string) {
        return { toString: () => name } as DurableObjectId;
      },
      get() {
        return {
          async fetch(_input: RequestInfo | URL, init?: RequestInit) {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              conversation_id?: string;
            };
            if (body.conversation_id) {
              notified.push(body.conversation_id);
            }
            return new Response(null, { status: 204 });
          },
        };
      },
    } as unknown as DurableObjectNamespace;
    return { hub, notified };
  }

  function progressWithEnv(claim: Claim, body: object, env: typeof harness.env) {
    return app.request(
      `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claim.job.id}/progress`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${RUNNER_AUTH_TOKEN}`,
        },
        body: JSON.stringify({ ...ownership(claim), ...body }),
      },
      env,
    );
  }

  test(
    "通知は初回と表示内容の変化時だけ発火し、同一内容の大きい seq 再記録では増えない",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const fake = createFakeWebSyncHub();
      const env = { ...harness.env, WEB_SYNC_MODE: "primary", WEB_SYNC_HUB: fake.hub };

      // (a) 初回記録で1回発火する
      expect(
        await (
          await progressWithEnv(claim, { seq: 1, kind: "phase", phase: "確認中" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toEqual([fixture.conversation]);

      // (b) 同一内容をより大きい seq で再記録しても通知は増えない
      expect(
        await (
          await progressWithEnv(claim, { seq: 2, kind: "phase", phase: "確認中" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(1);

      // (c) phase / kind / live_text が変われば発火する
      expect(
        await (
          await progressWithEnv(claim, { seq: 3, kind: "phase", phase: "整理中" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(2);

      expect(
        await (
          await progressWithEnv(claim, { seq: 4, kind: "public_summary", text: "途中経過" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(3);

      // 同一 public_summary の再記録でも増えない
      expect(
        await (
          await progressWithEnv(claim, { seq: 5, kind: "public_summary", text: "途中経過" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(3);

      expect(
        await (
          await progressWithEnv(claim, { seq: 6, kind: "public_summary", text: "更新後" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(4);
    },
    testTimeout,
  );

  test(
    "世代が変われば同一表示内容でも通知され、前行 SELECT 失敗時は受理しても通知しない",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const fake = createFakeWebSyncHub();
      const env = { ...harness.env, WEB_SYNC_MODE: "primary", WEB_SYNC_HUB: fake.hub };

      expect(
        await (
          await progressWithEnv(claim, { seq: 5, kind: "phase", phase: "確認中" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(1);

      // 世代が変われば同一内容でも通知する
      const nextGeneration = claim.attempt_generation + 1;
      await harness.appDb
        .prepare("UPDATE ai_jobs SET attempt_generation = ?, lease_token = ? WHERE id = ?")
        .bind(nextGeneration, "next-lease-notify", jobId)
        .run();
      const nextClaim: Claim = {
        ...claim,
        lease_token: "next-lease-notify",
        attempt_generation: nextGeneration,
      };
      expect(
        await (
          await progressWithEnv(nextClaim, { seq: 1, kind: "phase", phase: "確認中" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(2);

      // 前行 SELECT が例外で失敗した（未確認）ときは受理しても通知しない
      const failingDb = {
        prepare(sql: string) {
          const stmt = harness.appDb.prepare(sql);
          if (sql.includes("FROM job_live_progress")) {
            return {
              bind(...values: unknown[]) {
                stmt.bind(...values);
                return {
                  first: async () => {
                    throw new Error("simulated select failure");
                  },
                };
              },
            };
          }
          return stmt;
        },
      } as unknown as D1Database;
      const failingEnv = { ...env, APP_DB: failingDb };
      const response = await progressWithEnv(
        nextClaim,
        { seq: 2, kind: "phase", phase: "変化後" },
        failingEnv,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(2);
    },
    testTimeout,
  );

  function createInterleavingDb(onAfterSelect: (attempt: number) => Promise<void>) {
    let selectCount = 0;
    const db = {
      prepare(sql: string) {
        const stmt = harness.appDb.prepare(sql);
        if (sql.includes("FROM job_live_progress")) {
          return {
            bind(...values: unknown[]) {
              const bound = stmt.bind(...values);
              return {
                async first<T>() {
                  const row = await bound.first<T>();
                  selectCount += 1;
                  await onAfterSelect(selectCount);
                  return row;
                },
              };
            },
          };
        }
        return stmt;
      },
    } as unknown as D1Database;
    return { db, getSelectCount: () => selectCount };
  }

  test(
    "競合時に別内容が割り込み、直前値と異なるなら再試行して通知する",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const fake = createFakeWebSyncHub();
      const env = { ...harness.env, WEB_SYNC_MODE: "primary", WEB_SYNC_HUB: fake.hub };

      expect(
        await (
          await progressWithEnv(claim, { seq: 1, kind: "phase", phase: "確認中" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(1);

      const race = createInterleavingDb(async (attempt) => {
        if (attempt === 1) {
          const res = await progressWithEnv(claim, { seq: 2, kind: "phase", phase: "整理中" }, env);
          expect(await res.json()).toEqual({ accepted: true });
        }
      });
      const response = await progressWithEnv(
        claim,
        { seq: 3, kind: "phase", phase: "確認中" },
        { ...env, APP_DB: race.db },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
      expect(race.getSelectCount()).toBe(2);
      expect(fake.notified).toHaveLength(3);

      const row = await harness.appDb
        .prepare("SELECT accepted_seq, phase FROM job_live_progress WHERE job_id = ?")
        .bind(jobId)
        .first<{ accepted_seq: number; phase: string }>();
      expect(row).toEqual({ accepted_seq: 3, phase: "確認中" });
    },
    testTimeout,
  );

  test(
    "競合時に同一内容が割り込んだら再試行して重複通知しない",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const fake = createFakeWebSyncHub();
      const env = { ...harness.env, WEB_SYNC_MODE: "primary", WEB_SYNC_HUB: fake.hub };

      expect(
        await (
          await progressWithEnv(claim, { seq: 1, kind: "phase", phase: "確認中" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(1);

      const race = createInterleavingDb(async (attempt) => {
        if (attempt === 1) {
          const res = await progressWithEnv(claim, { seq: 2, kind: "phase", phase: "整理中" }, env);
          expect(await res.json()).toEqual({ accepted: true });
        }
      });
      const response = await progressWithEnv(
        claim,
        { seq: 3, kind: "phase", phase: "整理中" },
        { ...env, APP_DB: race.db },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
      expect(race.getSelectCount()).toBe(2);
      expect(fake.notified).toHaveLength(2);

      const row = await harness.appDb
        .prepare("SELECT accepted_seq, phase FROM job_live_progress WHERE job_id = ?")
        .bind(jobId)
        .first<{ accepted_seq: number; phase: string }>();
      expect(row).toEqual({ accepted_seq: 3, phase: "整理中" });
    },
    testTimeout,
  );

  test(
    "競合時に前行なしと観測した直後に行が出現しても再試行して直前値と比較する",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const fake = createFakeWebSyncHub();
      const env = { ...harness.env, WEB_SYNC_MODE: "primary", WEB_SYNC_HUB: fake.hub };

      const race = createInterleavingDb(async (attempt) => {
        if (attempt === 1) {
          const res = await progressWithEnv(claim, { seq: 1, kind: "phase", phase: "確認中" }, env);
          expect(await res.json()).toEqual({ accepted: true });
        }
      });
      const response = await progressWithEnv(
        claim,
        { seq: 2, kind: "phase", phase: "確認中" },
        { ...env, APP_DB: race.db },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
      expect(race.getSelectCount()).toBe(2);
      expect(fake.notified).toHaveLength(1);

      const row = await harness.appDb
        .prepare("SELECT accepted_seq, phase FROM job_live_progress WHERE job_id = ?")
        .bind(jobId)
        .first<{ accepted_seq: number; phase: string }>();
      expect(row).toEqual({ accepted_seq: 2, phase: "確認中" });
    },
    testTimeout,
  );

  test(
    "null 列を含む競合でも IS で一致判定し、別内容の割り込み後に再試行して通知する",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const fake = createFakeWebSyncHub();
      const env = { ...harness.env, WEB_SYNC_MODE: "primary", WEB_SYNC_HUB: fake.hub };

      expect(
        await (
          await progressWithEnv(claim, { seq: 1, kind: "public_summary", text: "途中経過" }, env)
        ).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(1);

      const race = createInterleavingDb(async (attempt) => {
        if (attempt === 1) {
          const res = await progressWithEnv(
            claim,
            { seq: 2, kind: "public_summary", text: "更新中" },
            env,
          );
          expect(await res.json()).toEqual({ accepted: true });
        }
      });
      const response = await progressWithEnv(
        claim,
        { seq: 3, kind: "public_summary", text: "途中経過" },
        { ...env, APP_DB: race.db },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
      expect(race.getSelectCount()).toBe(2);
      expect(fake.notified).toHaveLength(3);

      const row = await harness.appDb
        .prepare("SELECT accepted_seq, phase, live_text FROM job_live_progress WHERE job_id = ?")
        .bind(jobId)
        .first<{ accepted_seq: number; phase: string | null; live_text: string | null }>();
      expect(row).toEqual({ accepted_seq: 3, phase: null, live_text: "途中経過" });
    },
    testTimeout,
  );

  test(
    "3回連続で競合した場合は accepted が false で通知しない",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const fake = createFakeWebSyncHub();
      const env = { ...harness.env, WEB_SYNC_MODE: "primary", WEB_SYNC_HUB: fake.hub };

      expect(
        await (await progressWithEnv(claim, { seq: 1, kind: "phase", phase: "初期" }, env)).json(),
      ).toEqual({ accepted: true });
      expect(fake.notified).toHaveLength(1);

      const race = createInterleavingDb(async (attempt) => {
        const res = await progressWithEnv(
          claim,
          { seq: 1 + attempt, kind: "phase", phase: `競合${attempt}` },
          env,
        );
        expect(await res.json()).toEqual({ accepted: true });
      });
      const response = await progressWithEnv(
        claim,
        { seq: 10, kind: "phase", phase: "最終" },
        { ...env, APP_DB: race.db },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: false });
      expect(race.getSelectCount()).toBe(3);
      expect(fake.notified).toHaveLength(4);

      const row = await harness.appDb
        .prepare("SELECT accepted_seq, phase FROM job_live_progress WHERE job_id = ?")
        .bind(jobId)
        .first<{ accepted_seq: number; phase: string }>();
      expect(row).toEqual({ accepted_seq: 4, phase: "競合3" });
    },
    testTimeout,
  );
});
