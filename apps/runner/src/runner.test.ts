import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { MockAdapter } from "./adapter";
import type { RunnerConfig } from "./config";
import { type RunnerHandle, startRunner } from "./runner";
import { type RunnerHeartbeatFile, type RunnerIdentity, readJsonFile } from "./state-files";
import type { ClaimResponse } from "./worker-api";

const jobsPath = "/api/v1/runner/jobs";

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
