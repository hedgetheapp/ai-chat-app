import { APP_NAME } from "@ai-chat-app/shared";
import type { ProviderAdapter } from "./adapter";
import { ChildrenRegistry, reapOrphans } from "./children";
import { pollPhaseMs, type RunnerConfig } from "./config";
import { JobExecutor, type OpsEvent } from "./executor";
import { SlotManager } from "./slots";
import { writeHeartbeatFile, writeIdentity } from "./state-files";
import { WorkerApi } from "./worker-api";
import { RunnerWsClient, type WebSocketFactory } from "./ws-client";

export interface RunnerHandle {
  readonly service: string;
  readonly startedAt: string;
  stop: () => void;
  waitUntilStopped: () => Promise<void>;
}

type RunnerDeps = {
  adapters?: Map<string, ProviderAdapter>;
  fetchFn?: typeof fetch;
  webSocketFactory?: WebSocketFactory;
  notify?: (event: OpsEvent) => void;
};

export function startRunner(config: RunnerConfig, deps: RunnerDeps = {}): RunnerHandle {
  const startedAt = new Date().toISOString();
  let resolveStopped: () => void = () => {};
  let rejectStopped: (error: unknown) => void = () => {};
  const stoppedPromise = new Promise<void>((resolve, reject) => {
    resolveStopped = resolve;
    rejectStopped = reject;
  });
  const stopped = { promise: stoppedPromise, resolve: resolveStopped, reject: rejectStopped };

  let stopping = false;
  let executor: JobExecutor | undefined;
  let ws: RunnerWsClient | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let heartbeatWrite: Promise<void> | undefined;

  const requestClaim = () => executor?.requestClaim();

  function writeHeartbeat(): Promise<void> {
    return writeHeartbeatFile(config, {
      ts: new Date().toISOString(),
      ws_connected: ws?.connected ?? false,
      active_jobs_count: executor?.activeCount() ?? 0,
      last_claim_at: executor?.lastClaimAt ?? null,
    });
  }

  async function initialize(): Promise<void> {
    const children = await ChildrenRegistry.load(config);
    if (stopping) return;

    await reapOrphans(children);
    if (stopping) return;

    await writeIdentity(config);
    if (stopping) return;

    await writeHeartbeat();
    if (stopping) return;

    class RunnerSlots extends SlotManager {
      override release(providerId: string): void {
        const wasActive = this.activeFor(providerId) > 0;
        super.release(providerId);
        if (wasActive) requestClaim();
      }
    }

    executor = new JobExecutor({
      api: new WorkerApi({
        baseUrl: config.workerUrl,
        authToken: config.authToken,
        fetchFn: deps.fetchFn,
      }),
      adapters: deps.adapters ?? new Map<string, ProviderAdapter>(),
      slots: new RunnerSlots({
        maxTotal: config.maxSlotsTotal,
        maxPerProvider: config.maxSlotsPerProvider,
      }),
      config,
      children,
      notify: deps.notify ?? ((event) => console.warn(JSON.stringify(event))),
    });
    await executor.start();
    if (stopping) return;

    ws = new RunnerWsClient({
      workerUrl: config.workerUrl,
      authToken: config.authToken,
      runnerId: config.runnerId,
      webSocketFactory: deps.webSocketFactory,
      events: {
        onOpen: requestClaim,
        onWakeup: requestClaim,
        onCancel: (jobId) => executor?.cancelJob(jobId),
      },
    });
    ws.start();
    requestClaim();

    pollTimer = setTimeout(() => {
      requestClaim();
      pollTimer = setInterval(requestClaim, config.pollIntervalMs).unref();
    }, pollPhaseMs(config.runnerId)).unref();

    heartbeatTimer = setInterval(() => {
      if (heartbeatWrite) return;

      heartbeatWrite = writeHeartbeat()
        .catch((error: unknown) => {
          console.error("Runner heartbeat write failed", error);
        })
        .finally(() => {
          heartbeatWrite = undefined;
        });
    }, config.heartbeatFileIntervalMs).unref();
  }

  const initialized = initialize();

  function stop(): void {
    if (stopping) return;
    stopping = true;

    clearTimeout(pollTimer);
    clearInterval(heartbeatTimer);
    ws?.stop();

    void initialized
      .finally(async () => {
        await Promise.all([executor?.stopAll(), heartbeatWrite]);
      })
      .then(stopped.resolve, stopped.reject);
  }

  void initialized.catch(stop);
  void stopped.promise.catch(() => undefined);

  return {
    service: `${APP_NAME}-runner`,
    startedAt,
    stop,
    waitUntilStopped: () => stopped.promise,
  };
}
