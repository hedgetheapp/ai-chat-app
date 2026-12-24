import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import type { JobRow } from "../src/jobs/shared";
import { getJob } from "../src/jobs/shared";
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

describe("考え中表示 U1 保存基盤", () => {
  let harness: Harness;
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let clock = initial;

  const iso = () => new Date(clock).toISOString();
  const id = () => newId(clock);

  beforeAll(async () => {
    harness = await createHarness();
    app = createApp({ now: () => clock });
    const email = "thinking-display-owner@example.com";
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
    return result;
  }

  function report(claim: Claim, endpoint: string, body: object = {}) {
    return post(
      `/api/v1/runner/jobs/${claim.job.id}/${endpoint}`,
      { ...ownership(claim), ...body },
      true,
    );
  }

  async function completion(
    claim: Claim,
    publicSteps?: { v: 1; items: { kind: string; text: string }[] },
    { includeStepsInHash = true }: { includeStepsInHash?: boolean } = {},
  ) {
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
    const hashInput: Record<string, unknown> = {
      content_md,
      runtime_env_id: "vm-a",
      session_outcome,
    };
    if (publicSteps !== undefined && includeStepsInHash) {
      hashInput.public_steps = publicSteps;
    }
    const payload_hash = await defaultWebCryptoSha256Hex(JSON.stringify(hashInput));
    return {
      result_id: `${claim.job.id}:${claim.attempt_generation}`,
      payload_hash,
      session_outcome,
      payload: {
        content_md,
        ...(publicSteps !== undefined ? { public_steps: publicSteps } : {}),
      },
      runtime_env_id: "vm-a",
    };
  }

  async function stepsRow(messageId: string | null | undefined) {
    if (!messageId) throw new Error("Missing result message ID");
    return harness.appDb
      .prepare("SELECT message_id, steps_json FROM message_public_steps WHERE message_id = ?")
      .bind(messageId)
      .first<{ message_id: string; steps_json: string }>();
  }

  test(
    "public_steps つきで complete すると、正規化した保存形が結果メッセージに紐づいて保存される",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const steps = {
        v: 1 as const,
        items: [
          { kind: "thought", text: "履歴を確認している" },
          { kind: "thought", text: "履歴を確認している" },
          { kind: "summary", text: "Building the case" },
        ],
      };
      const response = await report(claim, "complete", await completion(claim, steps));
      expect(response.status).toBe(200);
      const job = await getJob(harness.appDb, jobId);
      const row = await stepsRow(job?.result_message_id);
      expect(row).not.toBeNull();
      expect(JSON.parse(row?.steps_json ?? "null")).toEqual({
        v: 1,
        items: [
          { kind: "thought", text: "履歴を確認している" },
          { kind: "summary", text: "Building the case" },
        ],
        truncated: false,
      });
    },
    testTimeout,
  );

  test(
    "同じ完了を再送しても子行は1件のままで、内容は変わらない",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const steps = { v: 1 as const, items: [{ kind: "thought", text: "考え中" }] };
      const body = await completion(claim, steps);
      expect((await report(claim, "complete", body)).status).toBe(200);
      expect((await report(claim, "complete", body)).status).toBe(200);
      const job = await getJob(harness.appDb, jobId);
      const { results } = await harness.appDb
        .prepare("SELECT steps_json FROM message_public_steps WHERE message_id = ?")
        .bind(job?.result_message_id)
        .all<{ steps_json: string }>();
      expect(results).toHaveLength(1);
      expect(JSON.parse(results[0]?.steps_json ?? "null")).toEqual({
        v: 1,
        items: [{ kind: "thought", text: "考え中" }],
        truncated: false,
      });
    },
    testTimeout,
  );

  test(
    "public_steps をハッシュに含めないと result_mismatch で弾かれる",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const steps = { v: 1 as const, items: [{ kind: "thought", text: "考え中" }] };
      const body = await completion(claim, steps, { includeStepsInHash: false });
      const response = await report(claim, "complete", body);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "conflict", reason: "result_mismatch" });
    },
    testTimeout,
  );

  test(
    "形の不正な public_steps は 400 で弾き、ジョブは running のまま残る",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const bad = { v: 1 as const, items: [{ kind: "phase", text: "x" }] };
      const response = await report(claim, "complete", await completion(claim, bad));
      expect(response.status).toBe(400);
      const job = await getJob(harness.appDb, jobId);
      expect(job?.status).toBe("running");
    },
    testTimeout,
  );

  test(
    "public_steps の無い完了は従来どおりで、子行は作られない",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      expect((await report(claim, "complete", await completion(claim))).status).toBe(200);
      const job = await getJob(harness.appDb, jobId);
      expect(await stepsRow(job?.result_message_id)).toBeNull();
    },
    testTimeout,
  );

  test(
    "空の items は保存されず、ハッシュにも影響しない",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const steps = { v: 1 as const, items: [] as { kind: string; text: string }[] };
      // ハッシュに含めない形（items が空なら従来ハッシュと一致するはず）
      const body = await completion(claim, steps, { includeStepsInHash: false });
      expect((await report(claim, "complete", body)).status).toBe(200);
      const job = await getJob(harness.appDb, jobId);
      expect(await stepsRow(job?.result_message_id)).toBeNull();
    },
    testTimeout,
  );

  test(
    "上限を超える項目列は切詰めて保存される（17件→16件、truncated=true）",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const steps = {
        v: 1 as const,
        items: Array.from({ length: 17 }, (_, i) => ({ kind: "thought", text: `step-${i}` })),
      };
      expect((await report(claim, "complete", await completion(claim, steps))).status).toBe(200);
      const job = await getJob(harness.appDb, jobId);
      const row = await stepsRow(job?.result_message_id);
      const parsed = JSON.parse(row?.steps_json ?? "null") as {
        items: unknown[];
        truncated: boolean;
      };
      expect(parsed.items).toHaveLength(16);
      expect(parsed.truncated).toBe(true);
    },
    testTimeout,
  );

  test(
    "fail では public_steps は保存されない",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);
      const response = await report(claim, "fail", {
        error_code: "PROVIDER_CONFIG_INVALID",
        error_message: "boom",
        session_outcome: {
          mode: claim.session_plan.mode,
          provider_session_id: null,
          discard_session_id: null,
          actual_model: null,
          actual_effort: null,
          observed_model: null,
          usage: null,
        },
      });
      expect(response.status).toBe(200);
      const { results } = await harness.appDb
        .prepare(
          `SELECT ps.message_id FROM message_public_steps ps
           JOIN messages m ON m.id = ps.message_id
           WHERE m.conversation_id = ?`,
        )
        .bind(fixture.conversation)
        .all<{ message_id: string }>();
      expect(results).toHaveLength(0);
    },
    testTimeout,
  );
});
