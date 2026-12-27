import {
  computeHistoryFingerprint,
  defaultWebCryptoSha256Hex,
  type HistoryMessage,
} from "@ai-chat-app/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import { getJobCommitHandler } from "../src/jobs/registry";
import { buildCompleteBatch } from "../src/jobs/runner-api";
import { getJob, type JobRow } from "../src/jobs/shared";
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
  lease_expires_at: string;
  session_plan: {
    mode: string;
    provider_session_id: string | null;
    execution_session_id: string | null;
  };
  confirmed_history: Omit<HistoryMessage, "delivery_status">[];
};

function ownership(claim: Claim) {
  return { lease_token: claim.lease_token, attempt_generation: claim.attempt_generation };
}

describe("T-09 B1 Runner API", () => {
  let harness: Harness;
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let clock = initial;

  const iso = () => new Date(clock).toISOString();
  const id = () => newId(clock);

  beforeAll(async () => {
    harness = await createHarness();
    app = createApp({ now: () => clock });
    const email = "b1-runner-owner@example.com";
    const password = "runner-test-password-1234";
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

  async function expectJson(response: Response, status: number, body: object) {
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(body);
  }

  async function seed(
    providerForm: "uuid" | "legacy" = "uuid",
    providerUuid = id(),
  ): Promise<Fixture> {
    const providerKey = `runner-${providerUuid}`;
    const provider = providerForm === "legacy" ? providerKey : providerUuid;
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
        .bind(provider, providerKey, iso(), iso()),
      ...members.map((member) =>
        db
          .prepare(
            `INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
         VALUES (?, 'Member', ?, ?, ?)`,
          )
          .bind(member, provider, iso(), iso()),
      ),
      db
        .prepare(
          `INSERT INTO conversations (id, scope_type, created_at, updated_at) VALUES (?, 'main', ?, ?)`,
        )
        .bind(conversation, iso(), iso()),
    ]);
    return { provider, providerKey, conversation, members };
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

  async function addSameTurnJob(source: string, member: string, createdOffset: number) {
    const jobId = id();
    await harness.appDb
      .prepare(
        `INSERT INTO ai_jobs (
         id, message_id, conversation_id, turn_group_id, turn_seq, target_member_id,
         provider_id, effective_config_hash, job_type, created_at, updated_at
       )
       SELECT ?, message_id, conversation_id, turn_group_id, turn_seq, ?, provider_id,
              effective_config_hash, job_type, ?, ?
       FROM ai_jobs WHERE id = ?`,
      )
      .bind(jobId, member, new Date(clock + createdOffset).toISOString(), iso(), source)
      .run();
    return jobId;
  }

  function claim(fixture: Fixture, eligibleProviderIds: string[] | null = [fixture.providerKey]) {
    return post(
      "/api/v1/runner/jobs/claim",
      {
        runner_id: "runner-test",
        runtime_env_id: "vm-a",
        ...(eligibleProviderIds === null ? {} : { eligible_provider_ids: eligibleProviderIds }),
      },
      true,
    );
  }

  async function take(fixture: Fixture, expectedJob: string): Promise<Claim> {
    const response = await claim(fixture);
    expect(response.status).toBe(200);
    const result = (await response.json()) as Claim;
    expect(result.job.id).toBe(expectedJob);
    return result;
  }

  function report(claim: Claim, endpoint: string, body: object = {}) {
    return post(
      `/api/v1/runner/jobs/${claim.job.id}/${endpoint}`,
      {
        ...ownership(claim),
        ...body,
      },
      true,
    );
  }

  async function completion(
    claim: Claim,
    {
      runtimeEnvId = "vm-a",
      reportSessionId = true,
      providerSessionId = claim.session_plan.provider_session_id ?? "provider-session",
      discardSessionId,
    }: {
      runtimeEnvId?: string;
      reportSessionId?: boolean;
      providerSessionId?: string;
      discardSessionId?: string;
    } = {},
  ) {
    const content_md = "確定応答";
    const session_outcome = {
      mode: claim.session_plan.mode,
      provider_session_id: reportSessionId ? providerSessionId : undefined,
      discard_session_id: discardSessionId,
      actual_model: null,
      actual_effort: undefined,
      observed_model: undefined,
      usage: { input_tokens: 3, output_tokens: 2, thinking_tokens: undefined, total_tokens: 5 },
    };
    const payload_hash = await defaultWebCryptoSha256Hex(
      JSON.stringify({ content_md, runtime_env_id: runtimeEnvId, session_outcome }),
    );
    return {
      result_id: `${claim.job.id}:${claim.attempt_generation}`,
      payload_hash,
      session_outcome,
      payload: { content_md },
      runtime_env_id: runtimeEnvId,
    };
  }

  async function withObservation(
    running: Claim,
    fields: Record<string, unknown>,
    usageFields: Record<string, unknown>,
  ) {
    const body = await completion(running);
    const session_outcome = {
      ...body.session_outcome,
      usage: { ...body.session_outcome.usage, ...usageFields },
      ...fields,
    };
    const payload_hash = await defaultWebCryptoSha256Hex(
      JSON.stringify({
        content_md: body.payload.content_md,
        runtime_env_id: body.runtime_env_id,
        session_outcome,
      }),
    );
    return { ...body, session_outcome, payload_hash };
  }

  test.each([
    {
      fields: { adapter_start_form: "fresh", adapter_start_reason: "no_record" },
      counts: { cached_tokens: 2 },
      expected: ["fresh", "no_record", 2],
    },
    {
      fields: { adapter_start_form: "continued" },
      counts: { cached_tokens: 0 },
      expected: ["continued", null, 0],
    },
    { fields: { adapter_start_form: "resumed" }, counts: {}, expected: ["resumed", null, null] },
    { fields: {}, counts: {}, expected: [null, null, null] },
  ])(
    "only persists supplied job observations: $expected",
    async ({ fields, counts, expected }) => {
      const fixture = await seed();
      const running = await take(fixture, (await accept(fixture)).jobId);
      const wire = await withObservation(running, fields, counts);
      expect((await report(running, "complete", wire)).status).toBe(200);
      expect((await report(running, "complete", wire)).status).toBe(200);
      expect(
        await harness.appDb
          .prepare(`
      SELECT adapter_start_form AS form, adapter_start_reason AS reason, usage_cached_tokens AS cached,
             usage_input_tokens AS input FROM ai_jobs WHERE id = ?`)
          .bind(running.job.id)
          .first(),
      ).toEqual({ form: expected[0], reason: expected[1], cached: expected[2], input: 3 });
    },
    testTimeout,
  );

  test.each([
    { fields: { typo_form: "fresh" }, counts: {} },
    { fields: {}, counts: { cache_typo: 1 } },
    { fields: { adapter_start_form: "warm" }, counts: {} },
    { fields: { adapter_start_reason: "other" }, counts: {} },
    {
      fields: { adapter_start_form: "resumed", adapter_start_reason: "resume_failed" },
      counts: {},
    },
    { fields: {}, counts: { cached_tokens: -1 } },
    { fields: {}, counts: { cached_tokens: 0.5 } },
    { fields: {}, counts: { cached_tokens: "1" } },
  ])(
    "rejects invalid observation before persisting: $fields $counts",
    async ({ fields, counts }) => {
      const fixture = await seed();
      const running = await take(fixture, (await accept(fixture)).jobId);
      const before = await state(fixture);
      const response = await report(
        running,
        "complete",
        await withObservation(running, fields, counts),
      );
      // Schema rejection, not a hash/generation conflict (409).
      expect([400, 422]).toContain(response.status);
      expect(await state(fixture)).toEqual(before);
    },
    testTimeout,
  );

  function cancel(jobId: string) {
    return post(`/api/v1/jobs/${jobId}/cancel`, {}, false);
  }

  async function history(fixture: Fixture) {
    const { results } = await harness.appDb
      .prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY turn_seq, server_seq")
      .bind(fixture.conversation)
      .all<HistoryMessage>();
    return results;
  }

  async function session(sessionId: string | null) {
    if (sessionId === null) throw new Error("Missing execution session ID");
    return harness.appDb
      .prepare("SELECT * FROM ai_execution_sessions WHERE id = ?")
      .bind(sessionId)
      .first();
  }

  async function state(fixture: Fixture) {
    const [conversation, messages, sessions, jobs] = await Promise.all([
      harness.appDb
        .prepare("SELECT * FROM conversations WHERE id = ?")
        .bind(fixture.conversation)
        .first(),
      history(fixture),
      harness.appDb
        .prepare("SELECT * FROM ai_execution_sessions WHERE conversation_id = ? ORDER BY id")
        .bind(fixture.conversation)
        .all(),
      harness.appDb
        .prepare("SELECT * FROM ai_jobs WHERE conversation_id = ? ORDER BY id")
        .bind(fixture.conversation)
        .all(),
    ]);
    return { conversation, messages, sessions: sessions.results, jobs: jobs.results };
  }

  test(
    "eligible_provider_ids を省略しても claim し、行 ID とキーを返す",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const response = await claim(fixture, null);
      expect(response.status).toBe(200);
      const result = (await response.json()) as Claim;
      expect(result.job).toMatchObject({
        id: jobId,
        provider_id: fixture.provider,
        provider_key: fixture.providerKey,
      });
    },
    testTimeout,
  );

  test.each(["uuid", "legacy"] as const)(
    "プロバイダ行が %s 形式でも、キーで claim して行 ID とキーを保持する",
    async (providerForm) => {
      const fixture = await seed(
        providerForm,
        providerForm === "uuid"
          ? "019b4f0e-f800-7000-8000-000000000080"
          : "019b4f0e-f800-7000-8000-000000000081",
      );
      if (providerForm === "uuid") {
        expect(fixture.provider).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
        expect(fixture.provider).not.toBe(fixture.providerKey);
      } else {
        expect(fixture.provider).toBe(fixture.providerKey);
      }
      const { jobId } = await accept(fixture);
      expect((await claim(fixture, [])).status).toBe(204);
      if (providerForm === "uuid") {
        expect((await claim(fixture, [fixture.provider])).status).toBe(204);
      }
      expect(await getJob(harness.appDb, jobId)).toMatchObject({
        status: "queued",
        lease_token: null,
        provider_id: fixture.provider,
      });
      const result = await take(fixture, jobId);
      expect(result.job).toMatchObject({
        provider_id: fixture.provider,
        provider_key: fixture.providerKey,
      });
      expect(await getJob(harness.appDb, jobId)).toMatchObject({
        status: "running",
        provider_id: fixture.provider,
        lease_token: result.lease_token,
        attempt_generation: result.attempt_generation,
      });
    },
    testTimeout,
  );

  test(
    "claim 後に起点の user メッセージが履歴不適格になった場合は確定しない",
    async () => {
      const fixture = await seed();
      const { jobId, messageId } = await accept(fixture);
      const running = await take(fixture, jobId);
      await harness.appDb
        .prepare(
          "UPDATE messages SET delivery_status = 'completed' WHERE id = ? AND sender_type = 'user'",
        )
        .bind(messageId)
        .run();

      const response = await report(running, "complete", await completion(running));
      await expectJson(response, 409, { error: "origin_message_ineligible" });
      expect(await getJob(harness.appDb, jobId)).toMatchObject({
        status: "running",
        result_id: null,
        result_message_id: null,
      });
    },
    testTimeout,
  );

  test(
    "受付から確定まで進み、先行ターンの確定後に履歴を固定して継続を再利用する",
    async () => {
      const fixture = await seed();
      const first = await accept(fixture);
      const second = await accept(fixture);
      const firstClaim = await take(fixture, first.jobId);
      expect(firstClaim.session_plan.mode).toBe("fresh_initial");
      expect((await claim(fixture)).status).toBe(204);

      const body = await completion(firstClaim);
      const response = await report(firstClaim, "complete", body);
      const saved = await state(fixture);
      const preceding = saved.messages.filter((message) => message.turn_seq === 1);
      const fingerprint = await computeHistoryFingerprint(preceding);
      const ack = {
        result_id: body.result_id,
        server_seq: 3,
        committed: true,
        result_message_id: preceding[1]?.id,
        synced_history_fingerprint: fingerprint,
        synced_through_turn_seq: firstClaim.job.turn_seq,
        synced_through_server_seq: 3,
      };
      await expectJson(response, 200, ack);

      expect(saved.conversation).toMatchObject({ last_server_seq: 3 });
      expect(saved.messages).toHaveLength(3);
      expect(preceding[1]).toMatchObject({
        content_md: body.payload.content_md,
        delivery_status: "completed",
        server_seq: 3,
      });
      const firstJob = await getJob(harness.appDb, first.jobId);
      expect(firstJob).toMatchObject({
        status: "completed",
        result_id: body.result_id,
        result_message_id: preceding[1]?.id,
        usage_total_tokens: 5,
        actual_sec: null,
      });
      expect(saved.sessions).toHaveLength(1);
      expect(saved.sessions[0]).toMatchObject({
        continuity_state: "clean",
        synced_history_fingerprint: fingerprint,
        synced_through_server_seq: 3,
        committed_turn_count: 1,
      });

      await expectJson(await report(firstClaim, "complete", body), 200, ack);

      // 変更後の入力に対応するハッシュを送り、保存済みハッシュとの比較まで通す。
      const changedRuntime = await completion(firstClaim, { runtimeEnvId: "vm-b" });
      await expectJson(await report(firstClaim, "complete", changedRuntime), 409, {
        error: "conflict",
        reason: "result_mismatch",
      });
      await expectJson(await report(firstClaim, "cancelled", { partial_content_md: "途中" }), 200, {
        status: "completed",
      });
      expect(await state(fixture)).toEqual(saved);

      const next = await take(fixture, second.jobId);
      expect(next.job).toMatchObject({
        history_cutoff_turn_seq: 2,
        history_cutoff_server_seq: 3,
        base_history_fingerprint: fingerprint,
      });
      expect(next.confirmed_history.map((message) => message.id)).toEqual([
        first.messageId,
        preceding[1]?.id,
        second.messageId,
      ]);
      expect(next.session_plan).toEqual({
        mode: "reuse_provider_session",
        provider_session_id: "provider-session",
        execution_session_id: firstJob?.execution_session_id,
      });
      expect(await session(next.session_plan.execution_session_id)).toMatchObject({
        in_flight_job_id: second.jobId,
        in_flight_generation: 1,
      });

      expect((await report(next, "complete", await completion(next))).status).toBe(200);
      const third = await accept(fixture);
      await harness.appDb
        .prepare("UPDATE ai_jobs SET effective_config_hash = ? WHERE id = ?")
        .bind("changed-config", third.jobId)
        .run();
      expect((await take(fixture, third.jobId)).session_plan.mode).toBe("fresh_with_history");
    },
    testTimeout,
  );

  test(
    "再利用予約したセッションを discard すると、旧行を失効させて新しい行に確定する",
    async () => {
      const fixture = await seed();
      const first = await take(fixture, (await accept(fixture)).jobId);
      expect((await report(first, "complete", await completion(first))).status).toBe(200);

      const next = await take(fixture, (await accept(fixture)).jobId);
      expect(next.session_plan.mode).toBe("reuse_provider_session");
      const oldSessionId = next.session_plan.execution_session_id;
      if (oldSessionId === null) throw new Error("Missing reserved session ID");
      expect(next.job.execution_session_id).toBe(oldSessionId);
      expect(await session(oldSessionId)).toMatchObject({ in_flight_job_id: next.job.id });

      const body = await completion(next, {
        providerSessionId: "replacement-provider-session",
        discardSessionId: oldSessionId,
      });
      const discardResponse = await report(next, "complete", body);
      const saved = await state(fixture);
      await expectJson(discardResponse, 200, {
        result_id: body.result_id,
        server_seq: 4,
        committed: true,
        result_message_id: saved.messages.find((message) => message.server_seq === 4)?.id,
        synced_history_fingerprint: await computeHistoryFingerprint(saved.messages),
        synced_through_turn_seq: next.job.turn_seq,
        synced_through_server_seq: 4,
      });

      const completed = await getJob(harness.appDb, next.job.id);
      const newSessionId = completed?.execution_session_id ?? null;
      expect(completed?.status).toBe("completed");
      expect(newSessionId).not.toBe(oldSessionId);
      expect(await session(oldSessionId)).toMatchObject({
        continuity_state: "expired",
        provider_session_id: "provider-session",
        last_committed_job_id: first.job.id,
        in_flight_job_id: null,
        in_flight_generation: null,
      });
      expect(saved.sessions).toHaveLength(2);
      expect(await session(newSessionId)).toMatchObject({
        continuity_state: "clean",
        provider_session_id: "replacement-provider-session",
        synced_history_fingerprint: await computeHistoryFingerprint(saved.messages),
        synced_through_turn_seq: next.job.turn_seq,
        synced_through_server_seq: 4,
        last_committed_job_id: next.job.id,
        committed_turn_count: 1,
        in_flight_job_id: null,
        in_flight_generation: null,
      });
    },
    testTimeout,
  );

  test.each([
    { change: "取消要求", update: "cancel_requested = 1" },
    { change: "世代更新", update: "attempt_generation = attempt_generation + 1" },
  ])(
    "$change の前のスナップショットで complete バッチを直接実行しても全書き込みが 0 件になる",
    async ({ update }) => {
      const fixture = await seed();
      const first = await take(fixture, (await accept(fixture)).jobId);
      expect((await report(first, "complete", await completion(first))).status).toBe(200);

      const running = await take(fixture, (await accept(fixture)).jobId);
      expect(running.session_plan.mode).toBe("reuse_provider_session");
      const oldSessionId = running.job.execution_session_id;
      if (oldSessionId === null) throw new Error("Missing reserved session ID");

      const db = harness.appDb;
      const provider = await db
        .prepare("SELECT provider_key, supports_server_session FROM ai_providers WHERE id = ?")
        .bind(fixture.provider)
        .first<{ provider_key: string; supports_server_session: number }>();
      const handler = getJobCommitHandler(running.job.job_type);
      if (!provider || !handler) throw new Error("Missing provider or commit handler");

      const body = await completion(running, {
        providerSessionId: "replacement-provider-session",
        discardSessionId: oldSessionId,
      });
      const updateResult = await db
        .prepare(`UPDATE ai_jobs SET ${update} WHERE id = ?`)
        .bind(running.job.id)
        .run();
      expect(updateResult.meta.changes).toBe(1);
      const before = await state(fixture);
      const messageId = id();
      const fingerprint = await computeHistoryFingerprint([
        ...before.messages,
        {
          id: messageId,
          turn_seq: running.job.turn_seq,
          sender_type: "ai_member",
          sender_member_id: running.job.target_member_id,
          delivery_status: "completed",
          content_md: body.payload.content_md,
        },
      ]);

      // ハンドラの事前判定を経由せず、旧世代または取消前の値を SQL に渡す。
      const statements = await buildCompleteBatch(
        db,
        running.job,
        {
          ownership: { leaseToken: running.lease_token, generation: running.attempt_generation },
          resultId: body.result_id,
          payloadHash: body.payload_hash,
          content: body.payload.content_md,
          outcome: body.session_outcome,
          runtimeEnvId: body.runtime_env_id,
        },
        { provider, handler, messageId, newSessionId: id(), fingerprint, nowIso: iso() },
      );
      const results = await db.batch(statements);
      expect(results.map(({ meta }) => meta.changes)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      expect(await state(fixture)).toEqual(before);
    },
    testTimeout,
  );

  test(
    "継続 ID を省略して complete すると、次ターンは履歴付きの新規セッションになる",
    async () => {
      const fixture = await seed();
      const first = await take(fixture, (await accept(fixture)).jobId);
      const body = await completion(first, { reportSessionId: false });
      expect((await report(first, "complete", body)).status).toBe(200);

      const completed = await getJob(harness.appDb, first.job.id);
      expect(await session(completed?.execution_session_id ?? null)).toMatchObject({
        continuity_state: "clean",
        provider_session_id: null,
      });

      const next = await take(fixture, (await accept(fixture)).jobId);
      expect(next.session_plan).toEqual({
        mode: "fresh_with_history",
        provider_session_id: null,
        execution_session_id: null,
      });
      expect(next.confirmed_history.map(({ id }) => id)).toContain(completed?.result_message_id);
    },
    testTimeout,
  );

  test(
    "同一ターンの同一メンバーを直列化し、別メンバーを並列実行する",
    async () => {
      const fixture = await seed();
      const first = await accept(fixture);
      const duplicate = await addSameTurnJob(first.jobId, fixture.members[0], 1);
      const other = await addSameTurnJob(first.jobId, fixture.members[1], 2);
      const a = await take(fixture, first.jobId);
      const b = await take(fixture, other);
      expect((await claim(fixture)).status).toBe(204);
      expect((await getJob(harness.appDb, duplicate))?.status).toBe("queued");
      expect((await report(a, "complete", await completion(a))).status).toBe(200);
      expect((await report(b, "complete", await completion(b))).status).toBe(200);
      await expectJson(await cancel(duplicate), 200, { status: "cancelled" });

      // A のセッションは、後から確定した B の応答を採録していない。
      const next = await accept(fixture);
      const nextClaim = await take(fixture, next.jobId);
      const firstSession = await session(
        (await getJob(harness.appDb, first.jobId))?.execution_session_id ?? null,
      );
      expect(nextClaim.session_plan.mode).toBe("fresh_with_history");
      expect(nextClaim.job.base_history_fingerprint).not.toEqual(
        firstSession?.synced_history_fingerprint,
      );
      expect(nextClaim.confirmed_history.map((message) => message.sender_member_id)).toContain(
        fixture.members[1],
      );
    },
    testTimeout,
  );

  test(
    "期限切れの再 claim は履歴を維持し、旧セッションを無効化する",
    async () => {
      const fixture = await seed();
      const first = await take(fixture, (await accept(fixture)).jobId);
      expect((await report(first, "complete", await completion(first))).status).toBe(200);
      const next = await take(fixture, (await accept(fixture)).jobId);
      expect(next.session_plan.mode).toBe("reuse_provider_session");

      clock += 60_000;
      const reclaimed = await take(fixture, next.job.id);
      expect(reclaimed.attempt_generation).toBe(next.attempt_generation + 1);
      expect(reclaimed.lease_token).not.toBe(next.lease_token);
      expect(reclaimed.job).toMatchObject({
        history_cutoff_turn_seq: next.job.history_cutoff_turn_seq,
        history_cutoff_server_seq: next.job.history_cutoff_server_seq,
        base_history_fingerprint: next.job.base_history_fingerprint,
      });
      expect(reclaimed.confirmed_history).toEqual(next.confirmed_history);
      expect(reclaimed.session_plan).toEqual({
        mode: "fresh_with_history",
        provider_session_id: null,
        execution_session_id: null,
      });
      expect(await session(next.session_plan.execution_session_id)).toMatchObject({
        continuity_state: "dirty_uncommitted",
        invalidated_reason: "lease_expired_before_commit",
        in_flight_job_id: null,
        in_flight_generation: null,
      });

      const before = await state(fixture);
      await expectJson(await report(next, "complete", await completion(next)), 409, {
        error: "conflict",
        reason: "generation_superseded",
      });
      expect(await state(fixture)).toEqual(before);
    },
    testTimeout,
  );

  test(
    "started は冪等で、heartbeat は取消要求後に延長せず失効後に復活させない",
    async () => {
      const fixture = await seed();
      const running = await take(fixture, (await accept(fixture)).jobId);
      const started = iso();
      await expectJson(await report(running, "started"), 200, { started_at: started });
      clock += 10_000;
      await expectJson(await report(running, "heartbeat", { progress: 10 }), 200, {
        cancel_requested: false,
        lease_expires_at: isoFromExtension(),
      });

      const extended = new Date(clock + 60_000).toISOString();
      await expectJson(await cancel(running.job.id), 200, {
        status: "running",
        cancel_requested: true,
      });
      expect((await getJob(harness.appDb, running.job.id))?.cancel_requested).toBe(1);
      clock += 10_000;
      await expectJson(await report(running, "started"), 200, { started_at: started });
      await expectJson(await report(running, "heartbeat"), 200, {
        cancel_requested: true,
        lease_expires_at: extended,
      });

      const before = await state(fixture);
      await expectJson(await report(running, "complete", await completion(running)), 409, {
        error: "conflict",
        reason: "cancel_requested",
      });
      expect(await state(fixture)).toEqual(before);

      const separate = await seed();
      const expiryJobId = (await accept(separate)).jobId;
      const expiring = await take(separate, expiryJobId);
      clock += 60_000;
      await expectJson(await report(expiring, "heartbeat"), 409, {
        error: "conflict",
        reason: "generation_superseded",
      });
      await expectJson(await report(expiring, "started"), 409, {
        error: "conflict",
        reason: "generation_superseded",
      });
      expect(await getJob(harness.appDb, expiring.job.id)).toMatchObject({
        lease_expires_at: expiring.lease_expires_at,
        started_at: null,
      });
      await expectJson(await report(running, "started"), 200, { started_at: started });

      function isoFromExtension() {
        return new Date(clock + 60_000).toISOString();
      }
    },
    testTimeout,
  );

  test(
    "UI 取消要求の後は初回 started を拒否して started_at を NULL に保つ",
    async () => {
      const fixture = await seed();
      const running = await take(fixture, (await accept(fixture)).jobId);
      await expectJson(await cancel(running.job.id), 200, {
        status: "running",
        cancel_requested: true,
      });
      await expectJson(await report(running, "started"), 409, {
        error: "conflict",
        reason: "cancel_requested",
      });
      expect(await getJob(harness.appDb, running.job.id)).toMatchObject({ started_at: null });
    },
    testTimeout,
  );

  test(
    "再試行可能な失敗を再 claim し、枠消尽で failed に確定する",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      await harness.appDb
        .prepare("UPDATE ai_jobs SET max_attempts = 2 WHERE id = ?")
        .bind(jobId)
        .run();
      const first = await take(fixture, jobId);
      const failure = { error_code: "CLI_TIMEOUT", error_message: "x".repeat(600) };
      await expectJson(await report(first, "fail", failure), 200, {
        status: "running",
        retry_pending: true,
      });
      expect(await getJob(harness.appDb, jobId)).toMatchObject({
        lease_token: null,
        lease_expires_at: new Date(clock + 60_000).toISOString(),
        failure_diagnostic: null,
        execution_session_id: null,
        error_code: "CLI_TIMEOUT",
        // 項目8の契約変更：診断の自由文は保存せず、コードの定型説明だけを保存する。
        error_message: "処理が制限時間内に完了しませんでした。",
      });
      await expectJson(await report(first, "fail", failure), 200, {
        status: "running",
        retry_pending: true,
      });
      const deadline = (await getJob(harness.appDb, jobId))?.lease_expires_at;
      clock += 59_999;
      expect((await claim(fixture)).status).toBe(204);
      await expectJson(await report(first, "fail", failure), 200, {
        status: "running",
        retry_pending: true,
      });
      expect((await getJob(harness.appDb, jobId))?.lease_expires_at).toBe(deadline);
      clock += 1;
      const second = await take(fixture, jobId);
      expect(second.job).not.toHaveProperty("failure_diagnostic");
      expect((await getJob(harness.appDb, jobId))?.failure_diagnostic).toBeNull();
      expect(second.attempt_generation).toBe(2);
      await expectJson(await report(second, "fail", failure), 200, {
        status: "failed",
        retry_pending: false,
      });
      const saved = await state(fixture);
      expect(saved.jobs[0]).toMatchObject({ status: "failed", error_code: "ATTEMPTS_EXHAUSTED" });
      expect((await getJob(harness.appDb, jobId))?.error_message).toContain("CLI_TIMEOUT");
      expect(saved.messages).toHaveLength(2);
      await expectJson(await report(second, "fail", failure), 200, {
        status: "failed",
        retry_pending: false,
      });
      expect(await state(fixture)).toEqual(saved);
    },
    testTimeout,
  );

  test(
    "generation 2 waits five minutes; invalid diagnostic is NULL and terminal does not requeue",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const good = {
        stage: "collect",
        reason: "execution_timeout",
        side_effect: "unknown",
        child: "exited",
      };
      const transient = { error_code: "CLI_TIMEOUT", error_message: JSON.stringify(good) };
      const first = await take(fixture, jobId);
      await expectJson(await report(first, "fail", transient), 200, {
        status: "running",
        retry_pending: true,
      });
      expect((await getJob(harness.appDb, jobId))?.failure_diagnostic).toBe(JSON.stringify(good));
      clock += 60_000;
      const second = await take(fixture, jobId);
      expect((await getJob(harness.appDb, jobId))?.failure_diagnostic).toBeNull();
      await expectJson(
        await report(second, "fail", { ...transient, error_message: "unsafe free text" }),
        200,
        {
          status: "running",
          retry_pending: true,
        },
      );
      expect(await getJob(harness.appDb, jobId)).toMatchObject({
        failure_diagnostic: null,
        lease_expires_at: new Date(clock + 300_000).toISOString(),
      });
      clock += 299_999;
      expect((await claim(fixture)).status).toBe(204);
      clock += 1;
      const third = await take(fixture, jobId);
      await expectJson(await report(third, "fail", transient), 200, {
        status: "failed",
        retry_pending: false,
      });
      expect(await getJob(harness.appDb, jobId)).toMatchObject({
        status: "failed",
        ended_at: iso(),
        failure_diagnostic: JSON.stringify(good),
      });
      expect((await claim(fixture)).status).toBe(204);
      const last = (await history(fixture)).at(-1);
      expect(JSON.stringify(last)).not.toContain("failure_diagnostic");
      expect(JSON.stringify(last)).not.toContain("execution_timeout");
    },
    testTimeout,
  );

  test(
    "再試行可能な fail の後に complete すると前世代のエラーを消す",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const first = await take(fixture, jobId);
      const failure = { error_code: "CLI_TIMEOUT", error_message: "タイムアウト" };
      await expectJson(await report(first, "fail", failure), 200, {
        status: "running",
        retry_pending: true,
      });
      clock += 60_000;
      const second = await take(fixture, jobId);
      expect(second.attempt_generation).toBe(first.attempt_generation + 1);
      // 項目8の契約変更：保存されるのはコードとその定型説明で、報告された自由文ではない。
      expect(await getJob(harness.appDb, jobId)).toMatchObject({
        error_code: "CLI_TIMEOUT",
        error_message: "処理が制限時間内に完了しませんでした。",
      });
      expect((await report(second, "complete", await completion(second))).status).toBe(200);
      expect(await getJob(harness.appDb, jobId)).toMatchObject({
        status: "completed",
        error_code: null,
        error_message: null,
      });
    },
    testTimeout,
  );

  test.each([
    {
      code: "CLI_INCOMPATIBLE",
      outcomeUnknown: undefined,
      expected: "failed",
      stored: "CLI_INCOMPATIBLE",
    },
    {
      code: "SESSION_UNRESUMABLE",
      outcomeUnknown: undefined,
      expected: "unresumable",
      stored: "SESSION_UNRESUMABLE",
    },
    {
      code: "SESSION_UNRESUMABLE",
      outcomeUnknown: true,
      expected: "unresumable",
      stored: "SESSION_UNRESUMABLE",
    },
    {
      code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      outcomeUnknown: undefined,
      expected: "manual_review",
      stored: "EXECUTION_OUTCOME_UNKNOWN",
    },
    {
      code: "CLI_TIMEOUT",
      outcomeUnknown: true,
      expected: "manual_review",
      stored: "EXECUTION_OUTCOME_UNKNOWN",
    },
    {
      code: "CLI_INCOMPATIBLE",
      outcomeUnknown: true,
      expected: "manual_review",
      stored: "EXECUTION_OUTCOME_UNKNOWN",
    },
  ])(
    "$code を outcome_unknown=$outcomeUnknown で $expected に確定する",
    async ({ code, outcomeUnknown, expected, stored }) => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      await harness.appDb
        .prepare("UPDATE ai_jobs SET retry_policy = 'manual_review_on_unknown' WHERE id = ?")
        .bind(jobId)
        .run();
      const running = await take(fixture, jobId);
      const failure = { error_code: code, outcome_unknown: outcomeUnknown };
      const ack = { status: expected, retry_pending: false };
      await expectJson(await report(running, "fail", failure), 200, ack);
      expect(await getJob(harness.appDb, jobId)).toMatchObject({
        status: expected,
        error_code: stored,
      });
      expect((await history(fixture)).at(-1)).toMatchObject({ sender_type: "system" });
      if (expected === "manual_review") {
        expect((await getJob(harness.appDb, jobId))?.error_message).toContain(code);
        await expectJson(await cancel(jobId), 409, {
          error: "manual_review_requires_decision",
          current: { status: "manual_review" },
        });
      }
      const saved = await state(fixture);
      await expectJson(await report(running, "fail", failure), 200, ack);
      expect(await state(fixture)).toEqual(saved);
    },
    testTimeout,
  );

  test(
    "停止報告の途中本文を一度だけ保存し、同一結果 ID の本文や結果不明フラグの差し替えを拒否する",
    async () => {
      const fixture = await seed();
      const running = await take(fixture, (await accept(fixture)).jobId);
      const partial = { partial_content_md: "途中まで" };
      await expectJson(await report(running, "cancelled", partial), 200, { status: "cancelled" });

      const before = await state(fixture);
      expect(before.messages).toHaveLength(2);
      expect(before.messages[1]).toMatchObject({
        delivery_status: "cancelled",
        sender_type: "ai_member",
        content_md: partial.partial_content_md,
      });
      expect(before.jobs[0]).toMatchObject({
        status: "cancelled",
        result_message_id: before.messages[1]?.id,
        result_id: `${running.job.id}:${running.attempt_generation}`,
      });
      await expectJson(await report(running, "cancelled", partial), 200, { status: "cancelled" });
      await expectJson(
        await report(running, "cancelled", { partial_content_md: "違う本文" }),
        409,
        {
          error: "conflict",
          reason: "result_mismatch",
        },
      );
      await expectJson(
        await report(running, "cancelled", { ...partial, outcome_unknown: true }),
        409,
        {
          error: "conflict",
          reason: "result_mismatch",
        },
      );
      expect(await state(fixture)).toEqual(before);
    },
    testTimeout,
  );

  test(
    "結果不明の停止報告は途中本文と manual_review の到達記録を保存する",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      await harness.appDb
        .prepare("UPDATE ai_jobs SET retry_policy = 'manual_review_on_unknown' WHERE id = ?")
        .bind(jobId)
        .run();
      const running = await take(fixture, jobId);
      const body = { outcome_unknown: true, partial_content_md: "途中まで" };
      await expectJson(await report(running, "cancelled", body), 200, { status: "manual_review" });

      const saved = await state(fixture);
      expect(saved.messages).toHaveLength(3);
      expect(saved.messages[1]).toMatchObject({
        content_md: body.partial_content_md,
        delivery_status: "cancelled",
        sender_type: "ai_member",
        server_seq: 2,
      });
      expect(saved.jobs[0]).toMatchObject({
        status: "manual_review",
        error_code: "EXECUTION_OUTCOME_UNKNOWN",
        result_id: `${jobId}:${running.attempt_generation}`,
        result_message_id: saved.messages[1]?.id,
      });
      expect(saved.messages[2]).toMatchObject({ sender_type: "system", server_seq: 3 });
      const actions = await harness.appDb
        .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
        .bind(saved.messages[2]?.id)
        .first<string>("structured_actions_json");
      expect(JSON.parse(actions ?? "null")).toEqual({
        type: "job_state",
        job_id: jobId,
        status: "manual_review",
        error_code: "EXECUTION_OUTCOME_UNKNOWN",
      });

      await expectJson(await report(running, "cancelled", body), 200, { status: "manual_review" });
      expect(await state(fixture)).toEqual(saved);
    },
    testTimeout,
  );

  test(
    "UI 取消は queued と所有者なしの running を即時確定する",
    async () => {
      const fixture = await seed();
      const queued = await accept(fixture);
      await expectJson(await cancel(queued.jobId), 200, { status: "cancelled" });
      const snapshot = await state(fixture);
      await expectJson(await cancel(queued.jobId), 200, { status: "cancelled" });
      expect(await state(fixture)).toEqual(snapshot);
      expect(snapshot.messages).toHaveLength(2);
      expect(snapshot.messages[1]?.sender_type).toBe("system");

      const ownerless = await take(fixture, (await accept(fixture)).jobId);
      await expectJson(
        await report(ownerless, "fail", { error_code: "CLI_RESPONSE_INVALID" }),
        200,
        {
          status: "running",
          retry_pending: true,
        },
      );
      await expectJson(await cancel(ownerless.job.id), 200, { status: "cancelled" });
      expect(await getJob(harness.appDb, ownerless.job.id)).toMatchObject({
        status: "cancelled",
        lease_token: null,
        ended_at: iso(),
      });
      expect((await history(fixture)).at(-1)?.sender_type).toBe("system");
      expect((await claim(fixture)).status).toBe(204);
    },
    testTimeout,
  );
});
