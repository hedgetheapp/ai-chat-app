import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { MockAdapter } from "./adapter";
import { loadConfig, type RunnerConfig } from "./config";
import { type RunnerHandle, startRunner } from "./runner";
import { type RunnerHeartbeatFile, type RunnerIdentity, readJsonFile } from "./state-files";
import type { ClaimResponse } from "./worker-api";

const jobsPath = "/api/v1/runner/jobs";
const statusPath = "/api/v1/runner/heartbeat";

function sendJson(response: ServerResponse, body: object): void {
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

it("claims and completes a job while WS is offline, writes state and stops", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-test-"));
  const calls: string[] = [];
  let claimSent = false;
  let handle: RunnerHandle | undefined;

  const server = createServer((request, response) => {
    request.resume();

    if (request.method === "POST" && request.url === statusPath) {
      sendJson(response, { accepted: true, last_heartbeat_at: new Date().toISOString() });
      return;
    }

    if (request.method === "POST" && request.url === `${jobsPath}/claim`) {
      calls.push("claim");
      if (claimSent) {
        response.writeHead(204).end();
        return;
      }

      claimSent = true;
      const claim: ClaimResponse = {
        job: {
          id: "job-1",
          conversation_id: "conversation-1",
          message_id: "message-1",
          provider_id: "provider-1",
          provider_key: "provider-1",
          target_member_id: "member-1",
          job_type: "reply",
          retry_policy: "at_least_once",
          effective_model: null,
          effective_effort: null,
          effective_custom_prompt: null,
          effective_config_hash: "config-hash",
          turn_seq: 1,
        },
        lease_token: "lease-1",
        attempt_generation: 1,
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        session_plan: {
          mode: "fresh",
          provider_session_id: null,
          execution_session_id: null,
        },
        confirmed_history: [],
      };
      sendJson(response, claim);
      return;
    }

    if (request.method === "POST" && request.url === `${jobsPath}/job-1/started`) {
      calls.push("started");
      sendJson(response, { started_at: new Date().toISOString() });
      return;
    }

    if (request.method === "POST" && request.url === `${jobsPath}/job-1/complete`) {
      calls.push("complete");
      sendJson(response, { server_seq: 1 });
      return;
    }

    response.writeHead(404).end();
  });

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const config: RunnerConfig = {
      workerUrl: `http://127.0.0.1:${port}`,
      authToken: "test-token",
      runnerId: "runner-1",
      runtimeEnvId: "test-env",
      stateDir: join(root, "state"),
      tmpDir: join(root, "tmp"),
      maxSlotsTotal: 1,
      maxSlotsPerProvider: 1,
      pollIntervalMs: 100,
      heartbeatFileIntervalMs: 25,
      jobHeartbeatIntervalMs: 15_000,
      statusReportIntervalMs: 60_000,
      stopGraceMs: 100,
      executionConfirmMs: 100,
      providerCooldownMs: 100,
      reportRetryBaseMs: 25,
      reportRetryMaxMs: 100,
    };

    const adapter = new MockAdapter({
      providerId: "provider-1",
      behavior: () => ({
        outcome: {
          kind: "completed",
          contentMd: "回答",
          sessionOutcome: {
            mode: "fresh",
            provider_session_id: null,
            actual_model: null,
            usage: null,
          },
        },
      }),
    });

    handle = startRunner(config, {
      adapters: new Map([[adapter.providerId, adapter]]),
      webSocketFactory: () => ({
        addEventListener() {},
        send() {},
        close() {},
      }),
    });

    await vi.waitFor(
      async () => {
        expect(calls.slice(0, 4)).toEqual(["claim", "started", "complete", "claim"]);
        const heartbeat = await readJsonFile<RunnerHeartbeatFile>(
          join(config.stateDir, "runner.heartbeat.json"),
        );
        expect(heartbeat).toMatchObject({
          ts: expect.any(String),
          ws_connected: false,
          active_jobs_count: 0,
          last_claim_at: expect.any(String),
        });
      },
      { timeout: 3_000 },
    );

    expect(adapter.starts).toHaveLength(1);
    const identity = await readJsonFile<RunnerIdentity>(
      join(config.stateDir, "runner.identity.json"),
    );
    expect(identity).toMatchObject({
      runner_id: config.runnerId,
      runtime_env_id: config.runtimeEnvId,
    });

    handle.stop();
    await expect(handle.waitUntilStopped()).resolves.toBeUndefined();
  } finally {
    handle?.stop();
    await handle?.waitUntilStopped().catch(() => undefined);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});

it("reports runner status once at startup while idle and WS is offline", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-status-test-"));
  const statusBodies: string[] = [];
  let handle: RunnerHandle | undefined;

  const server = createServer((request, response) => {
    if (request.method === "POST" && request.url === statusPath) {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        statusBodies.push(body);
        sendJson(response, {
          accepted: true,
          last_heartbeat_at: new Date().toISOString(),
        });
      });
      return;
    }

    request.resume();
    if (request.method === "POST" && request.url === `${jobsPath}/claim`) {
      response.writeHead(204).end();
      return;
    }

    response.writeHead(404).end();
  });

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const config = loadConfig({
      WORKER_URL: `http://127.0.0.1:${port}`,
      RUNNER_AUTH_TOKEN: "test-token",
      RUNNER_ID: "runner-status-test",
      RUNTIME_ENV_ID: "test-env",
      RUNNER_STATE_DIR: join(root, "state"),
      RUNNER_TMP_DIR: join(root, "tmp"),
    });

    handle = startRunner(config, {
      webSocketFactory: () => ({
        addEventListener() {},
        send() {},
        close() {},
      }),
    });

    await vi.waitFor(
      () => {
        expect(statusBodies).toHaveLength(1);
      },
      { timeout: 3_000 },
    );

    const identity = await readJsonFile<RunnerIdentity>(
      join(config.stateDir, "runner.identity.json"),
    );
    expect(identity).toMatchObject({ boot_id: expect.any(String) });

    handle.stop();
    await expect(handle.waitUntilStopped()).resolves.toBeUndefined();

    expect(statusBodies.map((body) => JSON.parse(body))).toEqual([
      {
        runner_id: config.runnerId,
        host_label: hostname(),
        boot_id: identity?.boot_id,
        ws_connected: false,
        active_jobs_count: 0,
      },
    ]);
  } finally {
    handle?.stop();
    await handle?.waitUntilStopped().catch(() => undefined);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});

it("reports runner status periodically after startup and stops after shutdown (L-04)", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-status-periodic-"));
  let statusStarted = 0;
  let statusCompleted = 0;
  const pendingFetches = new Set<Promise<unknown>>();
  let handle: RunnerHandle | undefined;

  const server = createServer((request, response) => {
    request.resume();
    if (request.method === "POST" && request.url === statusPath) {
      sendJson(response, { accepted: true, last_heartbeat_at: new Date().toISOString() });
      return;
    }
    if (request.method === "POST" && request.url === `${jobsPath}/claim`) {
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  });

  const trackingFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const isStatus = url.endsWith(statusPath);
    if (isStatus) statusStarted += 1;
    const promise = fetch(input, init).finally(() => {
      pendingFetches.delete(promise);
      if (isStatus) statusCompleted += 1;
    });
    pendingFetches.add(promise);
    return promise;
  };

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const config: RunnerConfig = {
      ...loadConfig({
        WORKER_URL: `http://127.0.0.1:${port}`,
        RUNNER_AUTH_TOKEN: "test-token",
        RUNNER_ID: "runner-periodic-test",
        RUNTIME_ENV_ID: "test-env",
        RUNNER_STATE_DIR: join(root, "state"),
        RUNNER_TMP_DIR: join(root, "tmp"),
      }),
      statusReportIntervalMs: 40,
    };

    handle = startRunner(config, {
      fetchFn: trackingFetch,
      webSocketFactory: () => ({
        addEventListener() {},
        send() {},
        close() {},
      }),
    });

    await vi.waitFor(
      () => {
        expect(statusCompleted).toBeGreaterThanOrEqual(2);
      },
      { timeout: 3_000 },
    );

    handle.stop();
    const startedAtStop = statusStarted;
    await expect(handle.waitUntilStopped()).resolves.toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(statusStarted).toBe(startedAtStop);
  } finally {
    handle?.stop();
    await handle?.waitUntilStopped().catch(() => undefined);
    await Promise.allSettled(pendingFetches);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps running and retries status report on the next interval after 503 (L-04)", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-status-503-"));
  const responseStatuses: number[] = [];
  const pendingFetches = new Set<Promise<unknown>>();
  let handle: RunnerHandle | undefined;
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  const server = createServer((request, response) => {
    request.resume();
    if (request.method === "POST" && request.url === statusPath) {
      if (responseStatuses.length === 0) {
        responseStatuses.push(503);
        response.writeHead(503, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      responseStatuses.push(200);
      sendJson(response, { accepted: true, last_heartbeat_at: new Date().toISOString() });
      return;
    }
    if (request.method === "POST" && request.url === `${jobsPath}/claim`) {
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  });

  const trackingFetch: typeof fetch = (input, init) => {
    const promise = fetch(input, init).finally(() => {
      pendingFetches.delete(promise);
    });
    pendingFetches.add(promise);
    return promise;
  };

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const config: RunnerConfig = {
      ...loadConfig({
        WORKER_URL: `http://127.0.0.1:${port}`,
        RUNNER_AUTH_TOKEN: "test-token",
        RUNNER_ID: "runner-503-test",
        RUNTIME_ENV_ID: "test-env",
        RUNNER_STATE_DIR: join(root, "state"),
        RUNNER_TMP_DIR: join(root, "tmp"),
      }),
      statusReportIntervalMs: 40,
    };

    handle = startRunner(config, {
      fetchFn: trackingFetch,
      webSocketFactory: () => ({
        addEventListener() {},
        send() {},
        close() {},
      }),
    });

    await vi.waitFor(
      () => {
        expect(responseStatuses.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 3_000 },
    );

    expect(responseStatuses[0]).toBe(503);
    expect(responseStatuses[1]).toBe(200);

    handle.stop();
    await expect(handle.waitUntilStopped()).resolves.toBeUndefined();
  } finally {
    handle?.stop();
    await handle?.waitUntilStopped().catch(() => undefined);
    await Promise.allSettled(pendingFetches);
    errorSpy.mockRestore();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});

it("does not overlap status reports while a slow report is still in flight (L-04)", async () => {
  const root = await mkdtemp(join(tmpdir(), "runner-status-inflight-"));
  let statusCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseFirst: (() => void) | undefined;
  const pendingFetches = new Set<Promise<unknown>>();
  let handle: RunnerHandle | undefined;

  const server = createServer((request, response) => {
    request.resume();
    if (request.method === "POST" && request.url === statusPath) {
      statusCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);

      const finish = () => {
        inFlight -= 1;
        sendJson(response, { accepted: true, last_heartbeat_at: new Date().toISOString() });
      };

      if (statusCalls === 1) {
        releaseFirst = () => {
          releaseFirst = undefined;
          finish();
        };
        return;
      }

      finish();
      return;
    }
    if (request.method === "POST" && request.url === `${jobsPath}/claim`) {
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  });

  const trackingFetch: typeof fetch = (input, init) => {
    const promise = fetch(input, init).finally(() => {
      pendingFetches.delete(promise);
    });
    pendingFetches.add(promise);
    return promise;
  };

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const config: RunnerConfig = {
      ...loadConfig({
        WORKER_URL: `http://127.0.0.1:${port}`,
        RUNNER_AUTH_TOKEN: "test-token",
        RUNNER_ID: "runner-inflight-test",
        RUNTIME_ENV_ID: "test-env",
        RUNNER_STATE_DIR: join(root, "state"),
        RUNNER_TMP_DIR: join(root, "tmp"),
      }),
      statusReportIntervalMs: 40,
    };

    handle = startRunner(config, {
      fetchFn: trackingFetch,
      webSocketFactory: () => ({
        addEventListener() {},
        send() {},
        close() {},
      }),
    });

    await vi.waitFor(
      () => {
        expect(statusCalls).toBe(1);
        expect(releaseFirst).toBeDefined();
      },
      { timeout: 3_000 },
    );

    // Wait across multiple intervals while the first request is still pending.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(statusCalls).toBe(1);
    expect(maxInFlight).toBe(1);

    releaseFirst?.();

    await vi.waitFor(
      () => {
        expect(statusCalls).toBeGreaterThanOrEqual(2);
      },
      { timeout: 3_000 },
    );
    expect(maxInFlight).toBe(1);

    handle.stop();
    await expect(handle.waitUntilStopped()).resolves.toBeUndefined();
  } finally {
    releaseFirst?.();
    handle?.stop();
    await handle?.waitUntilStopped().catch(() => undefined);
    await Promise.allSettled(pendingFetches);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});
