import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ExecutionHandle,
  type ExecutionOutcome,
  MockAdapter,
  type ProviderAdapter,
} from "./adapter";
import { evaluatePreSendMeasurements } from "./adapter-runtime";
import { ChildrenRegistry } from "./children";
import { loadConfig } from "./config";
import { JobExecutor, type OpsEvent } from "./executor";
import { SlotManager } from "./slots";
import {
  type ClaimResponse,
  type SessionOutcome,
  WorkerApi,
  WorkerApiNetworkError,
} from "./worker-api";

type Action = "claim" | "started" | "heartbeat" | "complete" | "fail" | "cancelled" | "progress";
type RequestBody = Record<string, unknown>;
type Script = (body: RequestBody) => Response | Promise<Response>;
type Call = { action: Action; jobId: string | null; body: RequestBody };
/** claim の同時実行数を数えるための観測点（時間ではなくカウンタで数える）。 */
type ClaimState = { latencyMs: number; inFlight: number; maxInFlight: number };

class FakeWorkerApi extends WorkerApi {
  readonly calls: Call[] = [];

  constructor(now: () => number) {
    const calls: Call[] = [];
    const jobs: ClaimResponse[] = [];
    const scripts = new Map<Action, Script[]>();
    const claimState: ClaimState = { latencyMs: 0, inFlight: 0, maxInFlight: 0 };

    function respond(action: Action, body: RequestBody): Response | Promise<Response> {
      const script = scripts.get(action)?.shift();
      if (script) return script(body);

      switch (action) {
        case "claim": {
          const eligible = body.eligible_provider_ids as string[];
          const index = jobs.findIndex(({ job }) => eligible.includes(job.provider_key));
          if (index < 0) return new Response(null, { status: 204 });
          return Response.json(jobs.splice(index, 1)[0]);
        }
        case "started":
          return Response.json({ started_at: new Date(now()).toISOString() });
        case "heartbeat":
          return Response.json({
            cancel_requested: false,
            lease_expires_at: new Date(now() + 60_000).toISOString(),
          });
        case "complete":
          return Response.json({ server_seq: 1 });
        case "fail":
          return Response.json({ status: "failed", retry_pending: false });
        case "cancelled":
          return Response.json({ status: "cancelled" });
        case "progress":
          return Response.json({ accepted: true });
      }
    }

    super({
      baseUrl: "https://worker.invalid",
      authToken: "token",
      async fetchFn(input, init) {
        const path = new URL(String(input)).pathname.split("/");
        const action = path.at(-1) as Action;
        const jobId = action === "claim" ? null : decodeURIComponent(path.at(-2) ?? "");
        const body = JSON.parse(String(init?.body)) as RequestBody;
        calls.push({ action, jobId, body });
        if (action !== "claim") return respond(action, body);

        claimState.inFlight += 1;
        claimState.maxInFlight = Math.max(claimState.maxInFlight, claimState.inFlight);
        try {
          if (claimState.latencyMs > 0) await delay(claimState.latencyMs);
          return await respond(action, body);
        } finally {
          claimState.inFlight -= 1;
        }
      },
    });

    this.calls = calls;
    this.jobs = jobs;
    this.scripts = scripts;
    this.claimState = claimState;
  }

  private readonly jobs: ClaimResponse[];
  private readonly scripts: Map<Action, Script[]>;
  readonly claimState: ClaimState;

  enqueue(claim: ClaimResponse): void {
    this.jobs.push(claim);
  }

  next(action: Action, script: Script): void {
    const scripts = this.scripts.get(action) ?? [];
    scripts.push(script);
    this.scripts.set(action, scripts);
  }

  callsFor(action: Action): Call[] {
    return this.calls.filter((call) => call.action === action);
  }
}

const sessionOutcome: SessionOutcome = {
  usage: { total_tokens: 3, output_tokens: 2, input_tokens: 1 },
  actual_model: "model",
  provider_session_id: null,
  mode: "fresh",
};

const completed: ExecutionOutcome = {
  kind: "completed",
  contentMd: "回答",
  sessionOutcome,
};

function claim(id: string, now: number): ClaimResponse {
  return {
    job: {
      id,
      conversation_id: "conversation",
      message_id: "message",
      provider_id: "provider",
      provider_key: "provider",
      target_member_id: "member",
      job_type: "reply",
      retry_policy: "at_least_once",
      effective_model: null,
      effective_effort: null,
      effective_custom_prompt: null,
      effective_config_hash: "config-hash",
      turn_seq: 1,
    },
    lease_token: `lease-${id}`,
    attempt_generation: 2,
    lease_expires_at: new Date(now + 60_000).toISOString(),
    session_plan: {
      mode: "fresh",
      provider_session_id: null,
      execution_session_id: null,
    },
    confirmed_history: [],
  };
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(
  options: {
    delayMs?: number;
    heartbeatMs?: number;
    outcome?: ExecutionOutcome;
    providerKey?: string;
    maxTotal?: number;
    maxPerProvider?: number;
    claimLatencyMs?: number;
  } = {},
) {
  const stateDir = await mkdtemp(join(tmpdir(), "runner-executor-"));
  cleanups.push(() => rm(stateDir, { recursive: true, force: true }));

  let offset = 0;
  const now = () => Date.now() + offset;
  const config = loadConfig({
    WORKER_URL: "https://worker.invalid",
    RUNNER_AUTH_TOKEN: "token",
    RUNNER_ID: "runner",
    RUNTIME_ENV_ID: "runtime",
    RUNNER_STATE_DIR: stateDir,
    RUNNER_TMP_DIR: stateDir,
    RUNNER_MAX_SLOTS_TOTAL: String(options.maxTotal ?? 2),
    RUNNER_MAX_SLOTS_PER_PROVIDER: String(options.maxPerProvider ?? 1),
    RUNNER_JOB_HEARTBEAT_INTERVAL_MS: String(options.heartbeatMs ?? 1_000),
    RUNNER_STOP_GRACE_MS: "5",
    RUNNER_EXECUTION_CONFIRM_MS: "10",
    RUNNER_REPORT_RETRY_BASE_MS: "5",
    RUNNER_REPORT_RETRY_MAX_MS: "20",
  });

  const api = new FakeWorkerApi(now);
  api.claimState.latencyMs = options.claimLatencyMs ?? 0;
  const slots = new SlotManager({
    maxTotal: config.maxSlotsTotal,
    maxPerProvider: config.maxSlotsPerProvider,
    now,
  });
  const children = await ChildrenRegistry.load(config);
  const events: OpsEvent[] = [];
  const adapter = new MockAdapter({
    providerId: options.providerKey ?? "provider",
    behavior: () => ({
      delayMs: options.delayMs ?? 0,
      outcome: options.outcome ?? completed,
      partialContentMd: "途中",
    }),
  });
  const deps = {
    api,
    slots,
    config,
    children,
    adapters: new Map<string, ProviderAdapter>([[adapter.providerId, adapter]]),
    notify: (event: OpsEvent) => events.push(event),
    now,
  };

  function createExecutor(): JobExecutor {
    const executor = new JobExecutor(deps);
    cleanups.push(() => executor.stopAll());
    return executor;
  }

  const executor = createExecutor();
  await executor.start();

  return {
    api,
    adapter,
    children,
    events,
    executor,
    createExecutor,
    adapters: deps.adapters,
    stateDir,
    slots,
    now,
    advance(ms: number) {
      offset += ms;
    },
    enqueue(id = "job") {
      api.enqueue(claim(id, now()));
    },
  };
}

describe("JobExecutor", () => {
  it("started の後に実行し、Worker と同じ結果 ID とハッシュで完了を報告する", async () => {
    const { api, children, executor, enqueue } = await setup();
    enqueue();
    executor.requestClaim();

    await vi.waitFor(() => {
      expect(api.callsFor("complete")).toHaveLength(1);
      expect(executor.activeCount()).toBe(0);
    });

    const normalized = {
      mode: "fresh",
      provider_session_id: null,
      actual_model: "model",
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    };
    const expectedHash = createHash("sha256")
      .update(
        JSON.stringify({
          content_md: "回答",
          runtime_env_id: "runtime",
          session_outcome: normalized,
        }),
      )
      .digest("hex");

    expect(api.calls.map(({ action }) => action)).toEqual(["claim", "started", "complete"]);
    expect(api.callsFor("complete")[0]?.body).toEqual({
      lease_token: "lease-job",
      attempt_generation: 2,
      result_id: "job:2",
      payload_hash: expectedHash,
      payload: { content_md: "回答" },
      session_outcome: normalized,
      runtime_env_id: "runtime",
    });
    expect(children.list()).toEqual([]);
  });

  it("進捗を専用口へ送り、蓄積ステップを complete の payload とハッシュに含める", async () => {
    const { api, adapter, executor, enqueue } = await setup();
    const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementation((input) => {
      input.onProgress?.({ kind: "phase", phase: "考え中" });
      input.onProgress?.({ kind: "public_summary", text: "思考1", stepKind: "thought" });
      input.onProgress?.({ kind: "public_summary", text: "要約2", stepKind: "summary" });
      return start(input);
    });

    enqueue();
    executor.requestClaim();

    await vi.waitFor(() => {
      expect(api.callsFor("complete")).toHaveLength(1);
      expect(executor.activeCount()).toBe(0);
    });

    // ライブ送信は最初の変化が即時。残りは最小間隔（4秒）内なので保持されたまま
    // 完了時に捨てられ、蓄積ステップとして complete に同梱される。
    const progressCalls = api.callsFor("progress");
    expect(progressCalls.map((call) => call.body)).toEqual([
      {
        lease_token: "lease-job",
        attempt_generation: 2,
        seq: 1,
        kind: "phase",
        phase: "考え中",
      },
    ]);
    expect(api.calls.map(({ action }) => action)).toEqual([
      "claim",
      "started",
      "progress",
      "complete",
    ]);

    // 蓄積ステップはライブ送信で落ちた分も含め全件が保存対象になる。
    const publicSteps = {
      v: 1,
      items: [
        { kind: "thought", text: "思考1" },
        { kind: "summary", text: "要約2" },
      ],
    };
    const normalized = {
      mode: "fresh",
      provider_session_id: null,
      actual_model: "model",
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    };
    const expectedHash = createHash("sha256")
      .update(
        JSON.stringify({
          content_md: "回答",
          runtime_env_id: "runtime",
          session_outcome: normalized,
          public_steps: publicSteps,
        }),
      )
      .digest("hex");
    expect(api.callsFor("complete")[0]?.body).toEqual({
      lease_token: "lease-job",
      attempt_generation: 2,
      result_id: "job:2",
      payload_hash: expectedHash,
      payload: { content_md: "回答", public_steps: publicSteps },
      session_outcome: normalized,
      runtime_env_id: "runtime",
    });
  });

  it("進捗送信が保留したままでも complete を待たせず、蓄積ステップを同梱する", async () => {
    const { api, adapter, executor, enqueue } = await setup();
    const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementation((input) => {
      input.onProgress?.({ kind: "public_summary", text: "思考1", stepKind: "thought" });
      return start(input);
    });

    // 進捗 POST は応答が返らないまま（送信が保留したまま）にする。
    let progressSettled = false;
    let releaseProgress: ((response: Response) => void) | undefined;
    api.next("progress", () =>
      new Promise<Response>((resolve) => {
        releaseProgress = resolve;
      }).finally(() => {
        progressSettled = true;
      }),
    );

    enqueue();
    executor.requestClaim();

    await vi.waitFor(() => expect(api.callsFor("progress")).toHaveLength(1));
    // 保留中の進捗送信を待つ実装では 1000ms 待たされるため、
    // それより十分短い上限で「待たずに complete へ進む」ことを判定する。
    await vi.waitFor(() => expect(api.callsFor("complete")).toHaveLength(1), {
      timeout: 600,
      interval: 10,
    });

    expect(progressSettled).toBe(false);
    expect(api.calls.map(({ action }) => action)).toEqual([
      "claim",
      "started",
      "progress",
      "complete",
    ]);
    expect(api.callsFor("complete")[0]?.body.payload).toEqual({
      content_md: "回答",
      public_steps: { v: 1, items: [{ kind: "thought", text: "思考1" }] },
    });

    await vi.waitFor(() => expect(executor.activeCount()).toBe(0));
    releaseProgress?.(Response.json({ accepted: true }));
  });

  it("失敗時はステップを保存せず complete を送らない", async () => {
    const failed: ExecutionOutcome = {
      kind: "failed",
      errorCode: "CLI_ERROR",
      errorMessage: "boom",
      sessionDirty: true,
      outcomeUnknown: false,
      partialContentMd: null,
    };
    const { api, adapter, executor, enqueue } = await setup({ outcome: failed });
    const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementation((input) => {
      input.onProgress?.({ kind: "public_summary", text: "思考", stepKind: "thought" });
      return start(input);
    });

    enqueue();
    executor.requestClaim();

    await vi.waitFor(() => {
      expect(api.callsFor("fail")).toHaveLength(1);
      expect(executor.activeCount()).toBe(0);
    });
    expect(api.callsFor("complete")).toHaveLength(0);
  });

  it("行 ID が UUIDv7 でもキーでアダプタを選び、完了後に同じキーの枠を返す", async () => {
    const providerKey = "codex_exec";
    const providerRowId = "019b4f0e-f800-7000-8000-000000000080";
    const { api, adapter, executor, now, slots } = await setup({ providerKey });
    const release = vi.spyOn(slots, "release");
    const response = claim("uuid-provider", now());
    response.job.provider_id = providerRowId;
    response.job.provider_key = providerKey;
    api.enqueue(response);
    executor.requestClaim();

    await vi.waitFor(() => {
      expect(api.callsFor("complete")).toHaveLength(1);
      expect(executor.activeCount()).toBe(0);
    });
    expect(api.callsFor("claim")[0]?.body.eligible_provider_ids).toEqual([providerKey]);
    expect(adapter.starts).toHaveLength(1);
    expect(adapter.starts[0]).toMatchObject({
      providerId: providerKey,
      claim: { job: { provider_id: providerRowId, provider_key: providerKey } },
    });
    expect(api.callsFor("started")[0]?.body).toMatchObject({
      lease_token: response.lease_token,
      attempt_generation: response.attempt_generation,
    });
    expect(api.callsFor("complete")[0]?.body).toMatchObject({
      lease_token: response.lease_token,
      attempt_generation: response.attempt_generation,
    });
    expect(release).toHaveBeenCalledExactlyOnceWith(providerKey);
  });

  it("行 ID が UUIDv7 でも起動失敗時のクールダウンと枠解放をキーに結び付ける", async () => {
    const providerKey = "codex_exec";
    const { api, adapter, events, executor, now, slots } = await setup({ providerKey });
    const setCooldown = vi.spyOn(slots, "setCooldown");
    const release = vi.spyOn(slots, "release");
    vi.spyOn(adapter, "start").mockImplementationOnce(() => {
      throw new Error("synthetic adapter start failure");
    });
    const response = claim("uuid-provider-failure", now());
    response.job.provider_id = "019b4f0e-f800-7000-8000-000000000080";
    response.job.provider_key = providerKey;
    api.enqueue(response);
    executor.requestClaim();

    await vi.waitFor(() => {
      expect(api.callsFor("fail")).toHaveLength(1);
      expect(executor.activeCount()).toBe(0);
    });
    expect(api.callsFor("fail")[0]?.body.error_code).toBe("ADAPTER_START_FAILED");
    expect(setCooldown).toHaveBeenCalledExactlyOnceWith(providerKey, expect.any(Number));
    expect(release).toHaveBeenCalledExactlyOnceWith(providerKey);
    expect(events).toContainEqual({ type: "provider_cooldown", providerId: providerKey });
    expect(api.callsFor("complete")).toHaveLength(0);
  });

  it("接続の枠を使用中は同じ接続の次のジョブを claim しない", async () => {
    const { api, adapter, executor, enqueue } = await setup({ delayMs: 60_000 });
    enqueue("one");
    enqueue("two");
    executor.requestClaim();
    await vi.waitFor(() => expect(adapter.starts).toHaveLength(1));

    executor.requestClaim();
    expect(api.callsFor("claim")).toHaveLength(1);
    expect(api.callsFor("claim")[0]?.body.eligible_provider_ids).toEqual(["provider"]);

    executor.cancelJob("one");
    await vi.waitFor(() => expect(executor.activeCount()).toBe(0));
    executor.requestClaim();
    await vi.waitFor(() =>
      expect(adapter.starts.map(({ jobId }) => jobId)).toEqual(["one", "two"]),
    );
  });

  it("started の応答が失われた場合はアダプタを起動せず枠を解放する", async () => {
    const { api, adapter, executor, enqueue } = await setup();
    api.next("started", () => {
      throw new WorkerApiNetworkError(new Error("connection lost"));
    });
    enqueue();
    executor.requestClaim();

    await vi.waitFor(() => {
      expect(api.callsFor("started")).toHaveLength(1);
      expect(executor.activeCount()).toBe(0);
    });
    expect(adapter.starts).toEqual([]);
    expect(api.calls.map(({ action }) => action)).toEqual(["claim", "started"]);
  });

  it("heartbeat のキャンセル要求を受けて停止し、途中本文を報告する", async () => {
    const { api, adapter, executor, enqueue, now } = await setup({
      delayMs: 60_000,
      heartbeatMs: 10,
    });
    const start = adapter.start.bind(adapter);
    const stopped = vi.fn();
    vi.spyOn(adapter, "start").mockImplementation((input) => {
      const handle = start(input);
      return {
        ...handle,
        stop: (grace, confirm) => {
          stopped();
          return handle.stop(grace, confirm);
        },
      };
    });
    api.next("heartbeat", () =>
      Response.json({
        cancel_requested: true,
        lease_expires_at: new Date(now() + 60_000).toISOString(),
      }),
    );

    enqueue();
    executor.requestClaim();
    await vi.waitFor(() => {
      expect(api.callsFor("cancelled")).toHaveLength(1);
      expect(executor.activeCount()).toBe(0);
    });
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(api.callsFor("cancelled")[0]?.body.partial_content_md).toBe("途中");
  });

  it("heartbeat の 409 で停止し、結果報告を送らない", async () => {
    const { api, adapter, executor, enqueue } = await setup({
      delayMs: 60_000,
      heartbeatMs: 10,
    });
    const start = adapter.start.bind(adapter);
    const stop = vi.fn<ExecutionHandle["stop"]>();
    vi.spyOn(adapter, "start").mockImplementation((input) => {
      const handle = start(input);
      stop.mockImplementation(handle.stop);
      return { ...handle, stop };
    });
    api.next("heartbeat", () => Response.json({ reason: "cancel_requested" }, { status: 409 }));

    enqueue();
    executor.requestClaim();
    await vi.waitFor(() => {
      expect(stop).toHaveBeenCalledTimes(1);
      expect(executor.activeCount()).toBe(0);
    });
    expect(api.calls.map(({ action }) => action)).toEqual(["claim", "started", "heartbeat"]);
  });

  it("budget_exhausted の本文を永続化し、再起動後に同じ本文を再送する", async () => {
    const { api, executor, createExecutor, enqueue, stateDir, advance, events } = await setup();
    const path = join(stateDir, "runner.pending-reports.json");
    const readPending = async () => JSON.parse(await readFile(path, "utf8"));

    api.next("complete", () =>
      Response.json({ error: "budget_exhausted", retry_after_sec: 30 }, { status: 503 }),
    );
    enqueue();
    executor.requestClaim();

    await vi.waitFor(async () => {
      expect(executor.activeCount()).toBe(0);
      expect(events).toContainEqual({ type: "report_deferred", jobId: "job" });
      expect(await readPending()).toMatchObject({
        version: 1,
        reports: [
          {
            jobId: "job",
            ownership: { leaseToken: "lease-job", generation: 2 },
            retryAfterSec: 30,
            body: { result_id: "job:2" },
          },
        ],
      });
    });

    await executor.stopAll();
    const earlyRestart = createExecutor();
    await earlyRestart.start();
    expect(api.callsFor("complete")).toHaveLength(1);
    await earlyRestart.stopAll();

    advance(31_000);
    await createExecutor().start();
    await vi.waitFor(async () => {
      expect(api.callsFor("complete")).toHaveLength(2);
      expect(await readPending()).toEqual({ version: 1, reports: [] });
    });
    const [first, second] = api.callsFor("complete");
    expect(second?.body).toEqual(first?.body);
  });

  it("complete が cancel_requested を返すと cancelled に切り替える", async () => {
    const { api, executor, enqueue } = await setup();
    api.next("complete", () => Response.json({ reason: "cancel_requested" }, { status: 409 }));
    enqueue();
    executor.requestClaim();

    await vi.waitFor(() => {
      expect(api.callsFor("cancelled")).toHaveLength(1);
      expect(executor.activeCount()).toBe(0);
    });
    expect(api.calls.map(({ action }) => action)).toEqual([
      "claim",
      "started",
      "complete",
      "cancelled",
    ]);
  });

  it("終了未確認の子は枠と記録を保持し、後から終了を確認すると解放する", async () => {
    const { api, adapter, children, events, executor, enqueue } = await setup();
    const pid = 2_147_483_647;
    let exited = false;
    let finish!: (outcome: ExecutionOutcome) => void;
    const completion = new Promise<ExecutionOutcome>((resolve) => {
      finish = resolve;
    });
    const handle: ExecutionHandle = {
      pid,
      pgid: pid,
      completion,
      partialContent: () => "途中",
      async stop() {
        return exited ? "exited" : "unconfirmed";
      },
    };
    vi.spyOn(adapter, "start").mockReturnValue(handle);

    try {
      enqueue();
      executor.requestClaim();
      await vi.waitFor(() => expect(children.list()).toMatchObject([{ pid, job_id: "job" }]));
      executor.cancelJob("job");

      await vi.waitFor(() => {
        expect(events).toContainEqual({ type: "execution_unconfirmed", jobId: "job" });
        expect(api.callsFor("cancelled")).toHaveLength(1);
      });
      expect(executor.activeCount()).toBe(1);
      expect(children.list()).toMatchObject([{ pid, job_id: "job" }]);
      expect(api.callsFor("cancelled")[0]?.body.outcome_unknown).toBe(true);
    } finally {
      exited = true;
      finish({ kind: "failed", errorCode: "EXECUTION_STOPPED" });
      await vi.waitFor(() => {
        expect(executor.activeCount()).toBe(0);
        expect(children.list()).toEqual([]);
      });
    }
  });

  it("401 の後は60秒間 claim を控え、探査成功時に回復を通知する", async () => {
    const { api, events, executor, advance } = await setup();
    api.next("claim", () => Response.json({ error: "unauthorized" }, { status: 401 }));

    executor.requestClaim();
    await vi.waitFor(() => expect(events).toEqual([{ type: "auth_failed" }]));
    executor.requestClaim();
    executor.requestClaim();
    expect(api.callsFor("claim")).toHaveLength(1);

    advance(60_000);
    executor.requestClaim();
    await vi.waitFor(() =>
      expect(events).toEqual([{ type: "auth_failed" }, { type: "auth_recovered" }]),
    );
    expect(api.callsFor("claim")).toHaveLength(2);
  });

  it("子の登録が保留中でも heartbeat の 409 で先に停止し、登録完了後に消し込む", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "runner-executor-reg-"));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));
    const now = () => Date.now();
    const config = loadConfig({
      WORKER_URL: "https://worker.invalid",
      RUNNER_AUTH_TOKEN: "token",
      RUNNER_ID: "runner",
      RUNTIME_ENV_ID: "runtime",
      RUNNER_STATE_DIR: stateDir,
      RUNNER_TMP_DIR: stateDir,
      RUNNER_JOB_HEARTBEAT_INTERVAL_MS: "10",
      RUNNER_STOP_GRACE_MS: "5",
      RUNNER_EXECUTION_CONFIRM_MS: "10",
      RUNNER_REPORT_RETRY_BASE_MS: "5",
      RUNNER_REPORT_RETRY_MAX_MS: "20",
    });
    const api = new FakeWorkerApi(now);
    api.enqueue(claim("job", now()));
    api.next("heartbeat", () =>
      Response.json({ error: "conflict", reason: "generation_superseded" }, { status: 409 }),
    );

    const order: string[] = [];
    let resolveRegister!: () => void;
    const registerGate = new Promise<void>((resolve) => {
      resolveRegister = resolve;
    });
    const children = {
      register: () => {
        order.push("register:start");
        return registerGate;
      },
      unregister: (pid: number) => {
        order.push(`unregister:${pid}`);
        return Promise.resolve();
      },
      list: () => [],
    } as unknown as ChildrenRegistry;

    let finish!: (outcome: ExecutionOutcome) => void;
    const completion = new Promise<ExecutionOutcome>((resolve) => {
      finish = resolve;
    });
    const handle: ExecutionHandle = {
      pid: 424_242,
      pgid: 424_242,
      completion,
      partialContent: () => "途中",
      stop: () => {
        order.push("stop");
        finish({ kind: "failed", errorCode: "EXECUTION_STOPPED" });
        return Promise.resolve("exited" as const);
      },
    };
    const adapter: ProviderAdapter = {
      providerId: "provider",
      start: () => handle,
    };
    const slots = new SlotManager({
      maxTotal: config.maxSlotsTotal,
      maxPerProvider: config.maxSlotsPerProvider,
      now,
    });
    const executor = new JobExecutor({
      api,
      slots,
      config,
      children,
      adapters: new Map([[adapter.providerId, adapter]]),
      now,
    });
    cleanups.push(() => executor.stopAll());
    await executor.start();
    executor.requestClaim();

    // 登録が未完了のまま停止が走り、消し込みはまだ行われない。
    await vi.waitFor(() => expect(order).toContain("stop"));
    expect(order.indexOf("register:start")).toBeLessThan(order.indexOf("stop"));
    expect(order).not.toContain("unregister:424242");
    expect(api.callsFor("complete")).toHaveLength(0);
    expect(api.callsFor("fail")).toHaveLength(0);
    expect(api.callsFor("cancelled")).toHaveLength(0);

    resolveRegister();
    await vi.waitFor(() => expect(order).toContain("unregister:424242"));
    expect(executor.activeCount()).toBe(0);
  });

  it("取消時に停止確認が残り lease を使い切っても outcome_unknown で停止報告を開始する", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "runner-executor-cancel-"));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));
    // 実行開始には最低20秒の lease が要るため、時計のオフセットで残り時間を縮める。
    let offset = 0;
    const now = () => Date.now() + offset;
    const config = loadConfig({
      WORKER_URL: "https://worker.invalid",
      RUNNER_AUTH_TOKEN: "token",
      RUNNER_ID: "runner",
      RUNTIME_ENV_ID: "runtime",
      RUNNER_STATE_DIR: stateDir,
      RUNNER_TMP_DIR: stateDir,
      RUNNER_JOB_HEARTBEAT_INTERVAL_MS: "50",
      RUNNER_STOP_GRACE_MS: "10000",
      RUNNER_EXECUTION_CONFIRM_MS: "5000",
      RUNNER_REPORT_RETRY_BASE_MS: "5",
      RUNNER_REPORT_RETRY_MAX_MS: "20",
    });
    const api = new FakeWorkerApi(now);
    const leaseMs = 21_000;
    const jobClaim = {
      ...claim("job", now()),
      lease_expires_at: new Date(now() + leaseMs).toISOString(),
    };
    api.enqueue(jobClaim);
    // 起動前チェックが2回（started の前後）走るため、取消は3回目の heartbeat で届ける。
    // 3回目はテスト側の合図まで保留し、残り lease を縮めた状態で取消を届ける。
    let allowCancel = false;
    api.next("heartbeat", () =>
      Response.json({
        cancel_requested: false,
        lease_expires_at: jobClaim.lease_expires_at,
      }),
    );
    api.next("heartbeat", () =>
      Response.json({
        cancel_requested: false,
        lease_expires_at: jobClaim.lease_expires_at,
      }),
    );
    api.next("heartbeat", async () => {
      while (!allowCancel) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return Response.json({
        cancel_requested: true,
        lease_expires_at: jobClaim.lease_expires_at,
      });
    });

    const stopArgs: { grace: number; confirm: number }[] = [];
    let stopCalls = 0;
    const handle: ExecutionHandle = {
      completion: new Promise<ExecutionOutcome>(() => {}),
      partialContent: () => "途中",
      stop: async (grace, confirm) => {
        stopArgs.push({ grace, confirm });
        stopCalls += 1;
        // 1回目だけ、残り lease を使い切るまで終了を確認できない状態を再現する。
        if (stopCalls === 1) {
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        }
        return "unconfirmed" as const;
      },
    };
    let adapterStarted = false;
    const adapter: ProviderAdapter = {
      providerId: "provider",
      start: () => {
        adapterStarted = true;
        return handle;
      },
    };
    const slots = new SlotManager({
      maxTotal: config.maxSlotsTotal,
      maxPerProvider: config.maxSlotsPerProvider,
      now,
    });
    const children = await ChildrenRegistry.load(config);
    const events: OpsEvent[] = [];
    const executor = new JobExecutor({
      api,
      slots,
      config,
      children,
      adapters: new Map([[adapter.providerId, adapter]]),
      notify: (event: OpsEvent) => events.push(event),
      now,
    });
    cleanups.push(() => executor.stopAll());
    await executor.start();
    executor.requestClaim();

    await vi.waitFor(() => expect(adapterStarted).toBe(true));
    // 時計を進めて残り lease を約2秒まで縮め、その状態で取消を届ける。
    offset += 19_000;
    allowCancel = true;

    await vi.waitFor(() => expect(api.callsFor("cancelled")).toHaveLength(1), {
      timeout: 15_000,
    });
    expect(api.callsFor("cancelled")[0]?.body).toMatchObject({
      partial_content_md: "途中",
      outcome_unknown: true,
    });
    // 停止には報告の開始予算（1秒）を差し引いた分だけが配られている。
    expect(stopArgs[0]?.grace).toBe(0);
    expect(stopArgs[0]?.confirm).toBeLessThanOrEqual(1_000);
    expect(events).toContainEqual({ type: "execution_unconfirmed", jobId: "job" });
    // 終了未確認のため枠は保持されたまま。
    expect(executor.activeCount()).toBe(1);
  }, 20_000);

  it("保留した complete が再送時に cancel_requested なら停止報告へ切り替える", async () => {
    const { api, executor, createExecutor, enqueue, stateDir } = await setup();
    const path = join(stateDir, "runner.pending-reports.json");
    const readPending = async () => JSON.parse(await readFile(path, "utf8"));

    api.next("complete", () =>
      Response.json({ error: "budget_exhausted", retry_after_sec: 0 }, { status: 503 }),
    );
    enqueue();
    executor.requestClaim();
    await vi.waitFor(async () => {
      expect(executor.activeCount()).toBe(0);
      expect(await readPending()).toMatchObject({ reports: [{ jobId: "job" }] });
    });

    await executor.stopAll();
    api.next("complete", () =>
      Response.json({ error: "conflict", reason: "cancel_requested" }, { status: 409 }),
    );
    await createExecutor().start();

    await vi.waitFor(() => expect(api.callsFor("cancelled")).toHaveLength(1));
    expect(api.callsFor("cancelled")[0]?.body).toMatchObject({
      partial_content_md: "回答",
      outcome_unknown: false,
    });
    await vi.waitFor(async () => {
      expect(await readPending()).toEqual({ version: 1, reports: [] });
    });
  });

  it("C-03: 計測で内訳が生成された fail outcome から fail 本体に limit_breakdown を載せる", async () => {
    const measurement = evaluatePreSendMeasurements({
      historyBytes: 40_000,
      auxiliaryBytes: 30_000,
      historyLimitBytes: 65_536,
      checkHistory: true,
      currentTurnBytes: 100,
      currentTurnLimitBytes: 65_536,
      totalBudgetBytes: 70_100,
      totalBudgetLimitBytes: 262_144,
      transportBytes: 70_100,
      transportLimitBytes: 1_048_576,
    });
    expect(measurement.ok).toBe(false);
    if (measurement.ok) return;

    const { api, executor, enqueue } = await setup({ outcome: measurement.outcome });
    enqueue("job-limit");
    executor.requestClaim();

    await vi.waitFor(() => expect(api.callsFor("fail")).toHaveLength(1));
    expect(api.callsFor("fail")[0]?.body).toMatchObject({
      error_code: "SESSION_UNRESUMABLE",
      limit_breakdown: {
        history: 40_000,
        auxiliary: 30_000,
        limit: 65_536,
        unit: "utf8_bytes",
      },
    });
  });

  it("C-04: 補助あり claim の complete 本体では provider_session_id を null にし、補助なしでは送る", async () => {
    const { api, executor, now } = await setup({
      outcome: {
        kind: "completed",
        contentMd: "回答",
        sessionOutcome: {
          mode: "fresh",
          provider_session_id: "sess-reuse-candidate",
          actual_model: "model",
          usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
        },
      },
    });

    const auxClaim: ClaimResponse = {
      ...claim("job-with-aux", now()),
      auxiliary_context: {
        root_message: {
          id: "root-1",
          sender_type: "user",
          sender_member_id: null,
          content_md: "分岐元",
        },
      },
    };
    const plainClaim = claim("job-plain", now());
    api.enqueue(auxClaim);
    api.enqueue(plainClaim);
    executor.requestClaim();

    await vi.waitFor(() => {
      expect(api.callsFor("complete")).toHaveLength(1);
      expect(executor.activeCount()).toBe(0);
    });
    executor.requestClaim();

    await vi.waitFor(() => expect(api.callsFor("complete")).toHaveLength(2));
    const auxCall = api.callsFor("complete").find((call) => call.jobId === "job-with-aux");
    const plainCall = api.callsFor("complete").find((call) => call.jobId === "job-plain");

    expect(auxCall?.body.session_outcome).toMatchObject({
      provider_session_id: null,
    });
    expect(plainCall?.body.session_outcome).toMatchObject({
      provider_session_id: "sess-reuse-candidate",
    });
  });

  it("claim の live_progress_interval_ms が 900 の時だけ短縮間隔と liveProgress を有効化する", async () => {
    const { api, adapter, executor, now } = await setup({ delayMs: 6_500 });
    const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementation((input) => {
      input.onProgress?.({ kind: "phase", phase: "1件目" });
      input.onProgress?.({ kind: "public_summary", text: "2件目" });
      return start(input);
    });

    api.enqueue({ ...claim("job-live", now()), live_progress_interval_ms: 900 });
    executor.requestClaim();

    // 900ms 間隔で 2 件目が届き、応答に snapshot 識別子が無いので 5 秒後に resend: true が飛ぶ。
    await vi.waitFor(() => expect(api.callsFor("progress")).toHaveLength(2), { timeout: 2_500 });
    expect(api.callsFor("progress").map((c) => c.body)).toEqual([
      {
        lease_token: "lease-job-live",
        attempt_generation: 2,
        seq: 1,
        kind: "phase",
        phase: "1件目",
      },
      {
        lease_token: "lease-job-live",
        attempt_generation: 2,
        seq: 2,
        kind: "public_summary",
        text: "2件目",
      },
    ]);

    await vi.waitFor(() => expect(api.callsFor("progress")).toHaveLength(3), { timeout: 6_000 });
    expect(api.callsFor("progress")[2]?.body).toEqual({
      lease_token: "lease-job-live",
      attempt_generation: 2,
      seq: 2,
      kind: "public_summary",
      text: "2件目",
      resend: true,
    });
  }, 15_000);

  it("claim の live_progress_interval_ms が 900 以外の場合は liveProgress を有効化しない", async () => {
    const { api, adapter, executor, now } = await setup({ delayMs: 2_000 });
    const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementation((input) => {
      input.onProgress?.({ kind: "phase", phase: "1件目" });
      input.onProgress?.({ kind: "public_summary", text: "2件目" });
      return start(input);
    });

    api.enqueue({ ...claim("job-default-interval", now()), live_progress_interval_ms: 4000 });
    executor.requestClaim();

    await vi.waitFor(() => expect(api.callsFor("progress")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(api.callsFor("progress")).toHaveLength(1);
    await vi.waitFor(() => expect(api.callsFor("complete")).toHaveLength(1), { timeout: 3_000 });
    // B-1 により完了時は discard で保持中の 2 件目を送らずに捨てる。
    expect(api.callsFor("progress").map((c) => c.body.seq)).toEqual([1]);
  }, 10_000);

  it("B-3: 空き枠が複数なら claim を並列に投げ、待ち行列のジョブをすべて起動する", async () => {
    const { api, adapter, executor, enqueue } = await setup({
      maxTotal: 4,
      maxPerProvider: 2,
      claimLatencyMs: 20,
    });
    for (const id of ["job-1", "job-2", "job-3", "job-4"]) enqueue(id);
    executor.requestClaim();

    // 時間ではなく同時実行カウンタで数える（逐次実装では 1 のままなのでここで落ちる）。
    await vi.waitFor(() => expect(api.claimState.maxInFlight).toBeGreaterThanOrEqual(2));
    await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
    await vi.waitFor(() => expect(api.callsFor("complete")).toHaveLength(2));

    executor.requestClaim();
    await vi.waitFor(() => expect(api.callsFor("complete")).toHaveLength(4));
    expect(adapter.starts.map(({ jobId }) => jobId).sort()).toEqual([
      "job-1",
      "job-2",
      "job-3",
      "job-4",
    ]);
    expect(api.claimState.maxInFlight).toBeGreaterThanOrEqual(2);
    expect(executor.activeCount()).toBe(0);
  });

  it("B-3: provider 別の枠が 1 なら同じ provider のジョブを並列取得せず、起動できる分しか claim しない", async () => {
    const { api, adapter, executor, enqueue, slots } = await setup({
      maxTotal: 4,
      maxPerProvider: 1,
    });
    // 完了を外から制御して、枠の観察を時間に依存させない。
    const finishes: (() => void)[] = [];
    let running = 0;
    let maxRunning = 0;
    const start = adapter.start.bind(adapter);
    vi.spyOn(adapter, "start").mockImplementation((input) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      const handle = start(input);
      const completion = new Promise<ExecutionOutcome>((resolve) => {
        finishes.push(() => {
          running -= 1;
          resolve(completed);
        });
      });
      return { ...handle, completion };
    });

    for (const id of ["one", "two", "three"]) enqueue(id);
    executor.requestClaim();

    await vi.waitFor(() => expect(adapter.starts).toHaveLength(1));
    await delay(20);
    // 枠が埋まった後に追加の claim を投げない（起動できない job を抱え込まない）。
    expect(api.callsFor("claim")).toHaveLength(1);
    expect(api.claimState.maxInFlight).toBe(1);
    expect(slots.activeFor("provider")).toBe(1);
    expect(maxRunning).toBe(1);

    finishes.shift()?.();
    await vi.waitFor(() => expect(api.callsFor("complete")).toHaveLength(1));
    await vi.waitFor(() => expect(executor.activeCount()).toBe(0));
    expect(api.callsFor("claim")).toHaveLength(1);
    expect(adapter.starts).toHaveLength(1);

    executor.requestClaim();
    await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
    await delay(20);
    expect(api.callsFor("claim")).toHaveLength(2);
    expect(api.claimState.maxInFlight).toBe(1);
    expect(maxRunning).toBe(1);
    expect(slots.activeFor("provider")).toBe(1);

    finishes.shift()?.();
    await vi.waitFor(() => expect(api.callsFor("complete")).toHaveLength(2));
    await vi.waitFor(() => expect(executor.activeCount()).toBe(0));
  });

  it("B-3: 待ち行列が空なら空応答で claim を止め、繰り返し投げない", async () => {
    const { api, executor } = await setup({ maxTotal: 4, maxPerProvider: 2 });

    executor.requestClaim();
    await vi.waitFor(() => expect(api.callsFor("claim")).toHaveLength(2));
    await delay(50);
    expect(api.callsFor("claim")).toHaveLength(2);

    executor.requestClaim();
    await vi.waitFor(() => expect(api.callsFor("claim")).toHaveLength(4));
    await delay(50);
    expect(api.callsFor("claim")).toHaveLength(4);
    expect(executor.activeCount()).toBe(0);
  });

  it("B-3: conflict と空応答が混ざったら conflict の再試行をせずラウンドを終える", async () => {
    const { api, executor } = await setup({ maxTotal: 4, maxPerProvider: 2 });
    // 空き枠 2 なので 1 ラウンドは 2 件。1 件目は conflict、2 件目は空応答（待ち行列が空）。
    api.next("claim", () => Response.json({ error: "conflict" }, { status: 409 }));

    executor.requestClaim();
    await vi.waitFor(() => expect(api.callsFor("claim")).toHaveLength(2));
    // conflict の遅延（claimConflictDelayMs）を十分に超えて待っても再試行しない。
    await delay(200);
    expect(api.callsFor("claim")).toHaveLength(2);
    expect(executor.activeCount()).toBe(0);
  });

  it("B-3: conflict と起動できた job が混ざったら job を起動しつつ遅延後に再試行する", async () => {
    const { api, adapter, executor, enqueue } = await setup({
      maxTotal: 4,
      maxPerProvider: 2,
      delayMs: 60_000,
    });
    const claimTimes: number[] = [];
    const realClaim = api.claim.bind(api);
    vi.spyOn(api, "claim").mockImplementation((input) => {
      claimTimes.push(Date.now());
      return realClaim(input);
    });
    api.next("claim", () => Response.json({ error: "conflict" }, { status: 409 }));
    enqueue("job-1");

    executor.requestClaim();
    await vi.waitFor(() => expect(adapter.starts).toHaveLength(1));
    expect(adapter.starts[0]?.jobId).toBe("job-1");

    // 起動できた job が枠を 1 つ使うので、再試行の同時数は 1（合計 3 件目で止まる）。
    await vi.waitFor(() => expect(api.callsFor("claim")).toHaveLength(3));
    await delay(50);
    expect(api.callsFor("claim")).toHaveLength(3);
    // 再試行は conflict の遅延を挟んで投げられる（即時の連投ではない）。
    const firstBatchAt = claimTimes[0] ?? Number.POSITIVE_INFINITY;
    const retryAt = claimTimes[2] ?? 0;
    expect(retryAt - firstBatchAt).toBeGreaterThanOrEqual(80);
    expect(executor.activeCount()).toBe(1);
  });

  it("B-3: 飛行中に provider のクールダウンが入ると、枠に入れなかった job を Worker に返す", async () => {
    const { api, adapter, events, executor, now } = await setup({
      maxTotal: 4,
      maxPerProvider: 2,
    });

    // 1 件目: started の応答を止めておき、アダプタ起動失敗（＝クールダウン）を
    // 2 件目の claim 応答の処理より後に確定させる。
    let releaseStarted!: () => void;
    const startedGate = new Promise<void>((resolve) => {
      releaseStarted = resolve;
    });
    api.next("started", async () => {
      await startedGate;
      return Response.json({ started_at: new Date(now()).toISOString() });
    });
    const startSpy = vi.spyOn(adapter, "start");
    startSpy.mockImplementationOnce(() => {
      throw new Error("synthetic adapter start failure");
    });

    api.enqueue(claim("first", now()));
    executor.requestClaim();
    await vi.waitFor(() => expect(api.callsFor("started")).toHaveLength(1));

    // 2 件目: claim の応答を止めておき、クールダウンが確定してから返す。
    let releaseClaim!: () => void;
    const claimGate = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    const second = claim("second", now());
    api.next("claim", async () => {
      await claimGate;
      return Response.json(second);
    });
    executor.requestClaim();
    await vi.waitFor(() => expect(api.callsFor("claim")).toHaveLength(3));

    releaseStarted();
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: "provider_cooldown", providerId: "provider" }),
    );
    releaseClaim();

    await vi.waitFor(() =>
      expect(api.callsFor("fail").filter(({ jobId }) => jobId === "second")).toHaveLength(1),
    );
    const reported = api.callsFor("fail").filter(({ jobId }) => jobId === "second")[0];
    expect(reported?.body).toMatchObject({
      lease_token: second.lease_token,
      attempt_generation: second.attempt_generation,
      error_code: "ADAPTER_START_FAILED",
    });
    // 2 件目は起動していない（started も投げていない）。
    expect(startSpy.mock.calls.map(([input]) => input.jobId)).toEqual(["first"]);
    expect(api.callsFor("started").map(({ jobId }) => jobId)).toEqual(["first"]);
  });
});

describe("context transfer wiring", () => {
  const sync = {
    result_message_id: "reply-from-worker",
    synced_history_fingerprint: "worker-fingerprint",
    synced_through_turn_seq: 0,
    synced_through_server_seq: 73,
  };
  const expected = {
    jobId: "job",
    requestMessageId: "original-message",
    executionSessionId: "claim-session-42",
    resultMessageId: sync.result_message_id,
    syncedHistoryFingerprint: sync.synced_history_fingerprint,
    syncedThroughTurnSeq: 0,
    syncedThroughServerSeq: 73,
  };
  const { executionSessionId: _knownSession, ...withoutSession } = expected;
  function original(now: number, session: string | null = "claim-session-42") {
    const c = claim("job", now);
    c.session_plan = { mode: "fresh", provider_session_id: null, execution_session_id: session };
    c.job.message_id = "original-message";
    c.job.provider_id = "worker-provider-row-id"; // not the local registration key
    return c;
  }

  // Offline stand-ins at the registry boundary; no provider binaries are launched.
  class GeminiAcpAdapter extends MockAdapter {}
  class GeminiAgyAdapter extends MockAdapter {}
  class CodexAppServerAdapter extends MockAdapter {}
  class CodexExecAdapter extends MockAdapter {}
  it.each([
    [GeminiAcpAdapter, CodexAppServerAdapter, "append", "append"],
    [GeminiAgyAdapter, CodexExecAdapter, "empty_only", "empty_only"],
    [GeminiAcpAdapter, CodexExecAdapter, "append", "empty_only"],
  ] as const)("negotiates concrete adapter modes (%s / %s)", async (G, C, g, c) => {
    const { api, adapters, executor } = await setup();
    adapters.clear();
    const options = (providerId: string) => ({
      providerId,
      behavior: () => ({ outcome: completed }),
    });
    adapters.set("gemini_agy", new G(options("gemini_agy")));
    adapters.set("codex_exec", new C(options("codex_exec")));
    for (const key of ["chatgpt_plan", "muse_gadget"]) adapters.set(key, new G(options(key)));
    executor.requestClaim();
    await vi.waitFor(() => expect(api.callsFor("claim").length).toBeGreaterThan(0));
    for (const { body } of api.callsFor("claim"))
      expect(body.capabilities).toEqual({
        context_fetch_v1: true,
        history_delta_v1: { gemini_agy: g, codex_exec: c },
      });
  });

  it("does not infer capabilities from provider keys, unknown or absent implementations", async () => {
    const { api, adapters, adapter, executor } = await setup();
    adapters.clear();
    adapters.set("codex_exec", adapter);
    executor.requestClaim();
    await vi.waitFor(() =>
      expect(api.callsFor("claim")[0]?.body.capabilities).toEqual({
        context_fetch_v1: true,
        history_delta_v1: {},
      }),
    );
  });

  it("binds each context fetch to its own claim and returns the API result", async () => {
    const { api, adapter, executor, now } = await setup({ maxPerProvider: 2 });
    const failed = { kind: "failed", reason: "lease_lost" } as const;
    const get = vi.spyOn(api, "fetchFullHistory").mockResolvedValue(failed);
    const a = claim("first", now()),
      b = claim("second", now());
    b.attempt_generation = 7;
    for (const c of [a, b]) api.enqueue(c);
    executor.requestClaim();
    await vi.waitFor(() => expect(adapter.starts).toHaveLength(2));
    for (const input of adapter.starts) {
      expect(input.contextFetch).toBeDefined();
      await expect(input.contextFetch!.fetchFullHistory()).resolves.toBe(failed);
    }
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledWith("first", { leaseToken: "lease-first", generation: 2 });
    expect(get).toHaveBeenCalledWith("second", { leaseToken: "lease-second", generation: 7 });
  });

  it.each(["ok", "throw", "reject"] as const)(
    "isolates immediate committed callback: %s",
    async (mode) => {
      const { api, adapter, executor, now } = await setup();
      const hook = vi.fn(() => {
        if (mode === "throw") throw Error("local sync failed");
        if (mode === "reject") return Promise.reject(Error("local sync failed"));
        return undefined;
      });
      Object.assign(adapter, { confirmCommitted: hook });
      api.next("complete", () => Response.json({ server_seq: 1234, ...sync }));
      api.enqueue(original(now()));
      executor.requestClaim();
      await vi.waitFor(() => {
        expect(hook).toHaveBeenCalledExactlyOnceWith(expected);
        expect(executor.activeCount()).toBe(0);
      });
      expect(api.callsFor("complete")).toHaveLength(1);
      expect(api.callsFor("fail")).toEqual([]);
      expect(api.callsFor("cancelled")).toEqual([]);
    },
  );

  it("passes a fresh null-session commit without inventing an execution ID", async () => {
    const { api, adapter, executor, now } = await setup();
    const hook = vi.fn();
    Object.assign(adapter, { confirmCommitted: hook });
    api.next("complete", () => Response.json({ server_seq: 1234, ...sync }));
    api.enqueue(original(now(), null));
    executor.requestClaim();
    await vi.waitFor(() => {
      expect(hook).toHaveBeenCalledExactlyOnceWith(withoutSession);
      expect(executor.activeCount()).toBe(0);
    });
    expect(hook.mock.calls[0]?.[0]).not.toHaveProperty("executionSessionId");
    expect(api.callsFor("complete")).toHaveLength(1);
    expect(api.callsFor("fail")).toEqual([]);
  });

  it.each(Object.keys(sync) as (keyof typeof sync)[])(
    "skips partial committed snapshots without %s",
    async (field) => {
      const { api, adapter, executor, now } = await setup();
      const hook = vi.fn();
      Object.assign(adapter, { confirmCommitted: hook });
      const partial: Partial<typeof sync> = { ...sync };
      delete partial[field];
      api.next("complete", () => Response.json({ server_seq: 1234, ...partial }));
      api.enqueue(original(now()));
      executor.requestClaim();
      await vi.waitFor(() => {
        expect(api.callsFor("complete")).toHaveLength(1);
        expect(executor.activeCount()).toBe(0);
      });
      expect(hook).not.toHaveBeenCalled();
    },
  );

  it.each(["replay", "fresh", "legacy", "legacy-no-session", "partial", "conflict"] as const)(
    "replays the identical complete body; only confirmed and attributable replay notifies: %s",
    async (mode) => {
      const { api, adapter, executor, createExecutor, advance, events, stateDir, now } =
        await setup();
      const path = join(stateDir, "runner.pending-reports.json");
      const read = async () => JSON.parse(await readFile(path, "utf8"));
      const hook = vi.fn().mockRejectedValue(Error("local sync failed"));
      Object.assign(adapter, { confirmCommitted: hook });
      api.next("complete", () =>
        Response.json({ error: "budget_exhausted", retry_after_sec: 40 }, { status: 503 }),
      );
      api.enqueue(original(now(), mode === "fresh" ? null : "claim-session-42"));
      executor.requestClaim();
      await vi.waitFor(() =>
        expect(events).toContainEqual({ type: "report_deferred", jobId: "job" }),
      );
      await executor.stopAll();
      expect(hook).not.toHaveBeenCalled();
      const file = await read();
      expect(file.reports[0]).toMatchObject({
        providerKey: "provider",
        requestMessageId: "original-message",
      });
      if (mode === "replay") expect(file.reports[0].executionSessionId).toBe("claim-session-42");
      if (mode === "fresh") expect(file.reports[0]).not.toHaveProperty("executionSessionId");
      if (mode === "legacy-no-session") {
        // Intermediate v1 format: both other source fields exist; only the session is missing.
        delete file.reports[0].executionSessionId;
        await writeFile(path, JSON.stringify(file));
      }
      if (mode === "legacy") {
        delete file.reports[0].providerKey;
        delete file.reports[0].requestMessageId;
        await writeFile(path, JSON.stringify(file));
      }
      api.next("complete", () =>
        mode === "conflict"
          ? Response.json({ reason: "stale_attempt" }, { status: 409 })
          : Response.json(
              mode === "partial" ? { server_seq: 1234 } : { server_seq: 1234, ...sync },
            ),
      );
      advance(41_000);
      await createExecutor().start();
      await vi.waitFor(async () => expect((await read()).reports).toEqual([]));
      if (mode === "replay") expect(hook).toHaveBeenCalledExactlyOnceWith(expected);
      else if (mode === "fresh" || mode === "legacy-no-session") {
        expect(hook).toHaveBeenCalledExactlyOnceWith(withoutSession);
        expect(hook.mock.calls[0]?.[0]).not.toHaveProperty("executionSessionId");
      } else expect(hook).not.toHaveBeenCalled();
      const calls = api.callsFor("complete");
      expect(calls).toHaveLength(2);
      expect(calls[1]?.body).toEqual(calls[0]?.body);
      expect(JSON.stringify(calls[0]?.body)).not.toContain("claim-session-42");
      expect(api.callsFor("fail")).toEqual([]);
    },
  );
});
