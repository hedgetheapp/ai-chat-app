import { hostname } from "node:os";
import { join } from "node:path";
import { APP_NAME } from "@ai-chat-app/shared";
import type { ProviderAdapter } from "./adapter";
import { ChatGptPlanAdapter } from "./adapter-chatgpt";
import { CodexExecAdapter, type CodexExecAdapterOptions } from "./adapter-codex";
import { CodexAppServerAdapter } from "./adapter-codex-appserver";
import { GeminiAgyAdapter, type GeminiAgyAdapterOptions } from "./adapter-gemini";
import { GeminiAcpAdapter } from "./adapter-gemini-acp";
import { MuseGadgetAdapter } from "./adapter-muse";
import { OpenAiHttpAdapter } from "./adapter-openai-http";
import type { EnvExtraSpec } from "./adapter-runtime";
import { type ChildRecord, ChildrenRegistry, isRecordGone, reapOrphans } from "./children";
import {
  OPENAI_HTTP_DEFAULTS,
  PROXY_ENV_KEYS,
  type ProxyEnvConfig,
  pollPhaseMs,
  type RunnerConfig,
  resolveAdapterConfig,
} from "./config";
import { JobExecutor, type OpsEvent } from "./executor";
import { OpenAiHttpObserver } from "./openai-http-observe";
import { OpenAiHttpStateStore } from "./openai-http-state";
import { createOpCliSecretSource } from "./secret-source";
import { SlotManager } from "./slots";
import { writeHeartbeatFile, writeIdentity } from "./state-files";
import { WorkerApi } from "./worker-api";
import { RunnerWsClient, type WebSocketFactory } from "./ws-client";

// Associate the observer with the actual adapter instance, not a process-global provider name.
const openAiHttpObservers = new WeakMap<ProviderAdapter, OpenAiHttpObserver>();
export function getOpenAiHttpObserver(adapter: ProviderAdapter): OpenAiHttpObserver | undefined {
  return openAiHttpObservers.get(adapter);
}

function buildProxyEnvExtras(proxyEnv: ProxyEnvConfig): EnvExtraSpec[] {
  const extras: EnvExtraSpec[] = [];
  for (const key of PROXY_ENV_KEYS) {
    const value = proxyEnv[key];
    if (value !== undefined) {
      extras.push({
        key,
        value,
        reason: "egress_proxy",
        source: "runner_config",
      });
    }
  }
  return extras;
}

type GeminiDocuments = GeminiAgyAdapterOptions["documents"];
function codexOptions(
  resolved: ReturnType<typeof resolveAdapterConfig>,
  envExtras: EnvExtraSpec[],
  codexDocuments?: CodexExecAdapterOptions["documents"],
): CodexExecAdapterOptions {
  return {
    binaryPath: resolved.codexBin,
    providerHome: join(resolved.providerHomesRoot, "codex_exec"),
    ...(codexDocuments !== undefined ? { documents: codexDocuments } : {}),
    trialRootDir: resolved.trialRootDir,
    timeoutMs: resolved.adapterTimeoutMs,
    envExtras,
  };
}

export function createDefaultAdapters(
  config: RunnerConfig,
  documents?: GeminiDocuments,
  codexDocuments?: CodexExecAdapterOptions["documents"],
): Map<string, ProviderAdapter> {
  return buildAdapters(config, documents, codexDocuments);
}

function buildAdapters(
  config: RunnerConfig,
  documents?: GeminiDocuments,
  codexDocuments?: CodexExecAdapterOptions["documents"],
  preparedHost?: CodexAppServerAdapter,
): Map<string, ProviderAdapter> {
  const resolved = resolveAdapterConfig(config);
  const envExtras = buildProxyEnvExtras(resolved.proxyEnv);
  const adapters = new Map<string, ProviderAdapter>();
  const GeminiAdapter = config.geminiAcpEnabled ? GeminiAcpAdapter : GeminiAgyAdapter;
  const gemini = new GeminiAdapter({
    binaryPath: resolved.agyBin,
    providerHome: join(resolved.providerHomesRoot, "gemini_agy"),
    trialRootDir: resolved.trialRootDir,
    timeoutMs: resolved.adapterTimeoutMs,
    envExtras,
    ...(documents !== undefined ? { documents } : {}),
  });
  const CodexAdapter = config.codexAppServerEnabled ? CodexAppServerAdapter : CodexExecAdapter;
  const codex = preparedHost ?? new CodexAdapter(codexOptions(resolved, envExtras, codexDocuments));
  const chatgpt = new ChatGptPlanAdapter({
    binaryPath: resolved.chatgptPlanBin,
    providerHome: join(resolved.providerHomesRoot, "chatgpt_plan"),
    trialRootDir: resolved.trialRootDir,
    timeoutMs: resolved.adapterTimeoutMs,
    envExtras,
  });
  const muse = new MuseGadgetAdapter({
    binaryPath: resolved.musegadgetBin,
    providerHome: join(resolved.providerHomesRoot, "muse_gadget"),
    trialRootDir: resolved.trialRootDir,
    timeoutMs: resolved.adapterTimeoutMs,
    dedicatedStateDir: resolved.musegadgetStateDir,
    dedicatedSocketPath: resolved.musegadgetSocketPath,
    expectedNodeId: resolved.musegadgetExpectedNodeId,
    envExtras,
  });
  adapters.set(gemini.providerId, gemini);
  adapters.set(codex.providerId, codex);
  adapters.set(chatgpt.providerId, chatgpt);
  adapters.set(muse.providerId, muse);
  if (config.openAiHttpEnabled) {
    const defaults = OPENAI_HTTP_DEFAULTS;
    const providerId = config.openAiHttpProviderKey ?? defaults.providerKey;
    if (adapters.has(providerId)) throw new Error("duplicate_openai_http_provider_key");
    const baseUrl = config.openAiHttpBaseUrl ?? defaults.baseUrl;
    // The initial model slug is the fixed deployment value from the contract.
    const modelId = "meta/muse-glimmer-1.5";
    const secret = createOpCliSecretSource({
      opBin: config.openAiHttpOpBin ?? defaults.opBin,
      tokenFile: config.openAiHttpOpTokenFile ?? defaults.tokenFile,
      vault: config.openAiHttpKeyVault ?? defaults.vault,
      item: config.openAiHttpKeyItem ?? defaults.item,
      field: config.openAiHttpKeyField ?? defaults.field,
    });
    const apiKeySource = () => secret.get();
    const stateStore = new OpenAiHttpStateStore();
    const observer = new OpenAiHttpObserver({ baseUrl, modelId, apiKeySource });
    const contextApi = new WorkerApi({ baseUrl: config.workerUrl, authToken: config.authToken });
    const adapter = new OpenAiHttpAdapter({
      providerId,
      baseUrl,
      modelId,
      apiKeySource,
      stateStore,
      timeoutMs: resolved.adapterTimeoutMs,
      maxToolRounds: config.openAiHttpToolMaxRounds ?? defaults.toolMaxRounds,
      contextFetcherFactory: ({ jobId, leaseToken, generation, signal }) => {
        const ownership = { leaseToken, generation };
        return (request) => contextApi.fetchContext(jobId, ownership, request, signal);
      },
    });
    openAiHttpObservers.set(adapter, observer);
    adapters.set(providerId, adapter);
  }
  return adapters;
}

export interface RunnerHandle {
  readonly service: string;
  readonly startedAt: string;
  stop: () => void;
  waitUntilStopped: () => Promise<void>;
}

type RunnerDeps = {
  geminiDocuments?: GeminiDocuments;
  codexDocuments?: CodexExecAdapterOptions["documents"];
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
  let acp: GeminiAcpAdapter | undefined;
  let codexHost: CodexAppServerAdapter | undefined;
  let ws: RunnerWsClient | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let heartbeatWrite: Promise<void> | undefined;
  let statusReportTimer: NodeJS.Timeout | undefined;
  let foreignChildren: ChildRecord[] = [];
  let foreignTimer: NodeJS.Timeout | undefined;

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
    const notify = deps.notify ?? ((event: OpsEvent) => console.warn(JSON.stringify(event)));
    // Register the Codex owner before the first await, but within initialize so
    // construction failures still reject initialized and reach initialized.catch(stop).
    if (config.codexAppServerEnabled) {
      const supplied = deps.adapters?.get("codex_exec");
      if (supplied instanceof CodexAppServerAdapter) {
        codexHost = supplied;
      } else {
        const resolved = resolveAdapterConfig(config);
        codexHost = new CodexAppServerAdapter(
          codexOptions(resolved, buildProxyEnvExtras(resolved.proxyEnv), deps.codexDocuments),
        );
      }
    }
    const children = await ChildrenRegistry.load(config);
    if (stopping) return;

    // 孤児回収はここでのみ行う。終了を確認できない旧子が残る間は claim を解禁しない。
    const reap = await reapOrphans(children, undefined, {
      confirmMs: config.executionConfirmMs,
    });
    for (const record of reap.unverifiable) {
      notify({ type: "orphan_unverifiable", jobId: record.job_id });
    }
    foreignChildren = reap.unconfirmed;
    for (const record of foreignChildren) {
      notify({ type: "orphan_unconfirmed", jobId: record.job_id });
    }
    if (stopping) return;

    const identity = await writeIdentity(config);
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

    const api = new WorkerApi({
      baseUrl: config.workerUrl,
      authToken: config.authToken,
      fetchFn: deps.fetchFn,
    });
    const adapters =
      deps.adapters ?? buildAdapters(config, deps.geminiDocuments, deps.codexDocuments, codexHost);
    const gemini = adapters.get("gemini_agy");
    if (gemini instanceof GeminiAcpAdapter) acp = gemini;
    const codex = adapters.get("codex_exec");
    if (codex instanceof CodexAppServerAdapter) codexHost = codex;
    executor = new JobExecutor({
      api,
      adapters,
      slots: new RunnerSlots({
        maxTotal: config.maxSlotsTotal,
        maxPerProvider: config.maxSlotsPerProvider,
      }),
      config,
      children,
      notify,
      canClaimExtra: () => foreignChildren.length === 0,
    });
    await executor.start();
    if (stopping) return;

    // D-3 稼働報告：起動直後に1回、その後はアイドル時も含め周期で送る。
    // 失敗してもデーモンは止めず、次の周期で再試行する。
    let statusReportInFlight = false;
    const reportStatus = async (): Promise<void> => {
      if (stopping || statusReportInFlight) return;
      statusReportInFlight = true;
      try {
        const healthEntries: [string, unknown][] = [];
        for (const adapter of adapters.values()) {
          if ("healthSnapshot" in adapter && typeof adapter.healthSnapshot === "function") {
            healthEntries.push([adapter.providerId, adapter.healthSnapshot()]);
          }
        }
        await api.reportStatus({
          runnerId: config.runnerId,
          hostLabel: hostname(),
          bootId: identity.boot_id,
          wsConnected: ws?.connected ?? false,
          activeJobsCount: executor?.activeCount() ?? 0,
          ...(healthEntries.length > 0
            ? { providerHealth: Object.fromEntries(healthEntries) }
            : {}),
        });
      } catch (error) {
        console.error("Runner status report failed", error);
      } finally {
        statusReportInFlight = false;
      }
    };
    statusReportTimer = setInterval(() => {
      void reportStatus();
    }, config.statusReportIntervalMs).unref();
    void reportStatus();

    if (foreignChildren.length > 0) {
      foreignTimer = setInterval(() => {
        void (async () => {
          const remaining: ChildRecord[] = [];
          for (const record of foreignChildren) {
            if (isRecordGone(record)) {
              await children.unregister(record.pid).catch(() => undefined);
            } else {
              remaining.push(record);
            }
          }
          foreignChildren = remaining;
          if (remaining.length === 0) {
            if (foreignTimer) clearInterval(foreignTimer);
            foreignTimer = undefined;
            executor?.requestClaim();
          }
        })();
      }, 5_000).unref();
    }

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
    clearInterval(statusReportTimer);
    if (foreignTimer) clearInterval(foreignTimer);
    ws?.stop();

    void initialized
      .finally(async () => {
        let bodyFailure: { reason: unknown } | undefined;
        try {
          await Promise.all([executor?.stopAll(), heartbeatWrite]);
        } catch (reason) {
          bodyFailure = { reason };
        }
        const ended = await Promise.allSettled([acp?.shutdown(), codexHost?.shutdown()]);
        for (const entry of ended) {
          if (entry.status === "rejected") throw entry.reason;
        }
        if (bodyFailure) throw bodyFailure.reason;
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
