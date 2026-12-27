import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createAuth } from "../src/auth";
import type { WorkerEnv } from "../src/env";
import { createApp } from "../src/index";
import type { JobRow } from "../src/jobs/shared";
import { newId } from "../src/settings/members";
import { createHarness, type Harness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const { notifyLiveClearMock } = vi.hoisted(() => ({
  notifyLiveClearMock: vi.fn(async (_env: WorkerEnv, _jobId: string): Promise<void> => {}),
}));

vi.mock("../src/web-sync-notify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/web-sync-notify")>();
  return {
    ...actual,
    notifyLiveClear: notifyLiveClearMock,
  };
});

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
  live_progress_interval_ms?: number;
  session_plan: {
    mode: string;
    provider_session_id: string | null;
    execution_session_id: string | null;
  };
};

function ownership(claim: Claim) {
  return { lease_token: claim.lease_token, attempt_generation: claim.attempt_generation };
}

describe("ライブ進捗直通し 単位B（/sync 拡張・claim 応答・終端 clear）", () => {
  let harness: Harness;
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let clock = initial;

  const iso = () => new Date(clock).toISOString();
  const id = () => newId(clock);

  beforeAll(async () => {
    harness = await createHarness();
    app = createApp({ now: () => clock });
    const email = "live-progress-b-owner@example.com";
    const password = "live-progress-test-password-1234";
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
    notifyLiveClearMock.mockReset();
    notifyLiveClearMock.mockImplementation(async () => {});
  });

  function envWithMode(liveProgressMode: "off" | "shadow" | "on"): WorkerEnv {
    return {
      ...harness.env,
      WEB_SYNC_MODE: "primary",
      LIVE_PROGRESS_MODE: liveProgressMode,
    } as WorkerEnv;
  }

  function post(path: string, body: object, runner: boolean, env: WorkerEnv = harness.env) {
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
      env,
    );
  }

  function get(path: string, env: WorkerEnv = harness.env) {
    return app.request(`${PUBLIC_ORIGIN}${path}`, { headers: { Cookie: cookie } }, env);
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

  async function claimJob(
    fixture: Fixture,
    expectedJob: string,
    env: WorkerEnv = harness.env,
  ): Promise<Claim> {
    const response = await post(
      "/api/v1/runner/jobs/claim",
      {
        runner_id: "runner-test",
        runtime_env_id: "vm-a",
        eligible_provider_ids: [fixture.providerKey],
      },
      true,
      env,
    );
    expect(response.status).toBe(200);
    const result = (await response.json()) as Claim;
    expect(result.job.id).toBe(expectedJob);
    return result;
  }

  async function take(
    fixture: Fixture,
    expectedJob: string,
    env: WorkerEnv = harness.env,
  ): Promise<Claim> {
    const result = await claimJob(fixture, expectedJob, env);
    const started = await post(
      `/api/v1/runner/jobs/${expectedJob}/started`,
      ownership(result),
      true,
      env,
    );
    expect(started.status).toBe(200);
    return result;
  }

  function progress(claim: Claim, body: object, env: WorkerEnv = harness.env) {
    return post(
      `/api/v1/runner/jobs/${claim.job.id}/progress`,
      { ...ownership(claim), ...body },
      true,
      env,
    );
  }

  async function complete(claim: Claim, content_md: string, env: WorkerEnv = harness.env) {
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
    return post(
      `/api/v1/runner/jobs/${claim.job.id}/complete`,
      {
        ...ownership(claim),
        result_id: `${claim.job.id}:${claim.attempt_generation}`,
        payload_hash,
        session_outcome,
        payload: { content_md },
        runtime_env_id: "vm-a",
      },
      true,
      env,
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
    "/sync：現在世代の進捗行がある場合に live_generation・live_seq・job_generation が正しく出る",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);

      const res = await progress(claim, { seq: 4, kind: "public_summary", text: "調査中" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ accepted: true });

      const sync = await syncConversation(fixture.conversation);
      const snapshot = sync.job_snapshot.find((job) => job.job_id === jobId);
      expect(snapshot?.live_generation).toBe(claim.attempt_generation);
      expect(snapshot?.live_seq).toBe(4);
      expect(snapshot?.job_generation).toBe(claim.attempt_generation);
      expect(snapshot?.live_summary).toBe("調査中");
      expect(snapshot?.live_phase).toBeNull();
    },
    testTimeout,
  );

  test(
    "/sync：進捗行が無い場合は live 系が null で job_generation は出る",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const queuedSync = await syncConversation(fixture.conversation);
      const queuedSnapshot = queuedSync.job_snapshot.find((job) => job.job_id === jobId);
      expect(queuedSnapshot?.live_generation).toBeNull();
      expect(queuedSnapshot?.live_seq).toBeNull();
      expect(queuedSnapshot?.live_phase).toBeNull();
      expect(queuedSnapshot?.live_summary).toBeNull();
      expect(queuedSnapshot?.job_generation).toBe(0);

      const claim = await take(fixture, jobId);
      const runningSync = await syncConversation(fixture.conversation);
      const runningSnapshot = runningSync.job_snapshot.find((job) => job.job_id === jobId);
      expect(runningSnapshot?.live_generation).toBeNull();
      expect(runningSnapshot?.live_seq).toBeNull();
      expect(runningSnapshot?.live_phase).toBeNull();
      expect(runningSnapshot?.live_summary).toBeNull();
      expect(runningSnapshot?.job_generation).toBe(claim.attempt_generation);
    },
    testTimeout,
  );

  test(
    "/sync：旧世代の進捗行しかない場合は live 系が null で job_generation は現在世代になる",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);

      const res = await progress(claim, { seq: 7, kind: "phase", phase: "旧世代" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ accepted: true });

      const nextGeneration = claim.attempt_generation + 1;
      await harness.appDb
        .prepare("UPDATE ai_jobs SET attempt_generation = ?, lease_token = ? WHERE id = ?")
        .bind(nextGeneration, "next-lease-b", jobId)
        .run();

      const sync = await syncConversation(fixture.conversation);
      const snapshot = sync.job_snapshot.find((job) => job.job_id === jobId);
      expect(snapshot?.live_generation).toBeNull();
      expect(snapshot?.live_seq).toBeNull();
      expect(snapshot?.live_phase).toBeNull();
      expect(snapshot?.live_summary).toBeNull();
      expect(snapshot?.job_generation).toBe(nextGeneration);
    },
    testTimeout,
  );

  test(
    "/sync：終端ジョブでは live 系が null になり、job_generation は出る",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const claim = await take(fixture, jobId);

      expect(
        await (await progress(claim, { seq: 3, kind: "public_summary", text: "途中" })).json(),
      ).toEqual({ accepted: true });

      const completed = await complete(claim, "確定応答");
      expect(completed.status).toBe(200);

      const sync = await syncConversation(fixture.conversation);
      const snapshot = sync.job_snapshot.find((job) => job.job_id === jobId);
      expect(snapshot?.status).toBe("completed");
      expect(snapshot?.live_generation).toBeNull();
      expect(snapshot?.live_seq).toBeNull();
      expect(snapshot?.live_phase).toBeNull();
      expect(snapshot?.live_summary).toBeNull();
      expect(snapshot?.job_generation).toBe(claim.attempt_generation);
    },
    testTimeout,
  );

  test(
    "claim：mode=on の時だけ live_progress_interval_ms=900 が含まれる（off／shadow では含まれない）",
    async () => {
      const fixtureOff = await seed();
      const { jobId: jobOff } = await accept(fixtureOff);
      const claimOff = await claimJob(fixtureOff, jobOff, envWithMode("off"));
      expect("live_progress_interval_ms" in claimOff).toBe(false);

      const fixtureShadow = await seed();
      const { jobId: jobShadow } = await accept(fixtureShadow);
      const claimShadow = await claimJob(fixtureShadow, jobShadow, envWithMode("shadow"));
      expect("live_progress_interval_ms" in claimShadow).toBe(false);

      const fixtureOn = await seed();
      const { jobId: jobOn } = await accept(fixtureOn);
      const claimOn = await claimJob(fixtureOn, jobOn, envWithMode("on"));
      expect(claimOn.live_progress_interval_ms).toBe(900);
    },
    testTimeout,
  );

  test(
    "終端：complete 確定後に mode=on/shadow で notifyLiveClear が呼ばれ、off では呼ばれない",
    async () => {
      const fixtureOff = await seed();
      const { jobId: jobOff } = await accept(fixtureOff);
      const envOff = envWithMode("off");
      const claimOff = await take(fixtureOff, jobOff, envOff);
      expect((await complete(claimOff, "完了(off)", envOff)).status).toBe(200);
      expect(notifyLiveClearMock).not.toHaveBeenCalled();

      const fixtureShadow = await seed();
      const { jobId: jobShadow } = await accept(fixtureShadow);
      const envShadow = envWithMode("shadow");
      const claimShadow = await take(fixtureShadow, jobShadow, envShadow);
      expect((await complete(claimShadow, "完了(shadow)", envShadow)).status).toBe(200);
      expect(notifyLiveClearMock).toHaveBeenCalledTimes(1);
      expect(notifyLiveClearMock).toHaveBeenLastCalledWith(envShadow, jobShadow);

      notifyLiveClearMock.mockClear();

      const fixtureOn = await seed();
      const { jobId: jobOn } = await accept(fixtureOn);
      const envOn = envWithMode("on");
      const claimOn = await take(fixtureOn, jobOn, envOn);
      expect((await complete(claimOn, "完了(on)", envOn)).status).toBe(200);
      expect(notifyLiveClearMock).toHaveBeenCalledTimes(1);
      expect(notifyLiveClearMock).toHaveBeenLastCalledWith(envOn, jobOn);
    },
    testTimeout,
  );

  test(
    "終端：notifyLiveClear が例外を投げても complete の業務応答は 200 で確定する",
    async () => {
      const fixture = await seed();
      const { jobId } = await accept(fixture);
      const envOn = envWithMode("on");
      const claim = await take(fixture, jobId, envOn);
      notifyLiveClearMock.mockRejectedValueOnce(new Error("live clear boom"));

      const res = await complete(claim, "完了(例外隔離)", envOn);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ committed: true });
      expect(notifyLiveClearMock).toHaveBeenCalledTimes(1);
      expect(notifyLiveClearMock).toHaveBeenLastCalledWith(envOn, jobId);
    },
    testTimeout,
  );

  test(
    "終端：fail（確定／再試行）と cancelled での notifyLiveClear 呼び出し",
    async () => {
      const envOn = envWithMode("on");

      // 再試行可能な fail では呼ばれない
      const fixtureRetry = await seed();
      const { jobId: jobRetry } = await accept(fixtureRetry);
      await harness.appDb
        .prepare("UPDATE ai_jobs SET max_attempts = 2 WHERE id = ?")
        .bind(jobRetry)
        .run();
      const claimRetry = await take(fixtureRetry, jobRetry, envOn);
      const retryRes = await post(
        `/api/v1/runner/jobs/${jobRetry}/fail`,
        { ...ownership(claimRetry), error_code: "TRANSIENT_FAILURE" },
        true,
        envOn,
      );
      expect(retryRes.status).toBe(200);
      expect(await retryRes.json()).toEqual({ status: "running", retry_pending: true });
      expect(notifyLiveClearMock).not.toHaveBeenCalled();

      // 恒久エラーで failed 確定時は呼ばれる
      const fixtureFail = await seed();
      const { jobId: jobFail } = await accept(fixtureFail);
      const claimFail = await take(fixtureFail, jobFail, envOn);
      const failRes = await post(
        `/api/v1/runner/jobs/${jobFail}/fail`,
        { ...ownership(claimFail), error_code: "INPUT_LIMIT_EXCEEDED" },
        true,
        envOn,
      );
      expect(failRes.status).toBe(200);
      expect(await failRes.json()).toEqual({ status: "failed", retry_pending: false });
      expect(notifyLiveClearMock).toHaveBeenCalledTimes(1);
      expect(notifyLiveClearMock).toHaveBeenLastCalledWith(envOn, jobFail);

      notifyLiveClearMock.mockClear();

      // cancelled 確定時は呼ばれる
      const fixtureCancel = await seed();
      const { jobId: jobCancel } = await accept(fixtureCancel);
      const claimCancel = await take(fixtureCancel, jobCancel, envOn);
      await harness.appDb
        .prepare("UPDATE ai_jobs SET cancel_requested = 1 WHERE id = ?")
        .bind(jobCancel)
        .run();
      const cancelRes = await post(
        `/api/v1/runner/jobs/${jobCancel}/cancelled`,
        { ...ownership(claimCancel), partial_content_md: null, outcome_unknown: false },
        true,
        envOn,
      );
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({ status: "cancelled" });
      expect(notifyLiveClearMock).toHaveBeenCalledTimes(1);
      expect(notifyLiveClearMock).toHaveBeenLastCalledWith(envOn, jobCancel);
    },
    testTimeout,
  );
});
