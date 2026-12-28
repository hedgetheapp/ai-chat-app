import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

export type ProxyEnvKey = (typeof PROXY_ENV_KEYS)[number];
export type ProxyEnvConfig = Partial<Record<ProxyEnvKey, string>>;

export type RunnerConfig = {
  workerUrl: string;
  authToken: string;
  runnerId: string;
  runtimeEnvId: string;
  stateDir: string;
  tmpDir: string;
  maxSlotsTotal: number;
  maxSlotsPerProvider: number;
  pollIntervalMs: number;
  heartbeatFileIntervalMs: number;
  jobHeartbeatIntervalMs: number;
  statusReportIntervalMs: number;
  stopGraceMs: number;
  executionConfirmMs: number;
  providerCooldownMs: number;
  reportRetryBaseMs: number;
  reportRetryMaxMs: number;
  geminiAcpEnabled?: boolean;
  codexAppServerEnabled?: boolean;
  openAiHttpEnabled?: boolean;
  openAiHttpBaseUrl?: string;
  openAiHttpProviderKey?: string;
  openAiHttpKeyVault?: string;
  openAiHttpKeyItem?: string;
  openAiHttpKeyField?: string;
  openAiHttpOpBin?: string;
  openAiHttpOpTokenFile?: string;
  openAiHttpToolMaxRounds?: number;
  providerHomesRoot?: string;
  agyBin?: string;
  codexBin?: string;
  chatgptPlanBin?: string;
  musegadgetBin?: string;
  musegadgetStateDir?: string;
  musegadgetSocketPath?: string;
  musegadgetExpectedNodeId?: string;
  adapterTimeoutMs?: number;
  proxyEnv?: ProxyEnvConfig;
};

export type ResolvedAdapterConfig = {
  providerHomesRoot: string;
  trialRootDir: string;
  agyBin: string;
  codexBin: string;
  chatgptPlanBin: string;
  musegadgetBin: string;
  musegadgetStateDir?: string;
  musegadgetSocketPath?: string;
  musegadgetExpectedNodeId?: string;
  adapterTimeoutMs: number;
  proxyEnv: ProxyEnvConfig;
};

const defaultAgyBin = () => join(homedir(), "workspace", "tools", "antigravity-cli", "bin", "agy");
const defaultCodexBin = () => join(homedir(), "workspace", "tools", "codex", "codex");
const defaultChatgptPlanBin = () =>
  join(
    homedir(),
    "workspace",
    "custom-connectors",
    "custom.chatgpt-plan",
    "bin",
    "chatgpt_plan.py",
  );
const defaultMusegadgetBin = () => "/opt/musegadget/venv/bin/musegadget";
const defaultAdapterTimeoutMs = 300_000;
export const MIN_ADAPTER_TIMEOUT_MS = 1_000;

function extractProxyEnv(raw?: Partial<Record<string, string>>): ProxyEnvConfig {
  const result: ProxyEnvConfig = {};
  if (!raw) return result;
  for (const key of PROXY_ENV_KEYS) {
    const value = raw[key];
    if (typeof value === "string" && value.trim().length > 0) {
      result[key] = value;
    }
  }
  return result;
}

export function resolveAdapterConfig(config: RunnerConfig): ResolvedAdapterConfig {
  const adapterTimeoutMs = config.adapterTimeoutMs ?? defaultAdapterTimeoutMs;
  if (!Number.isSafeInteger(adapterTimeoutMs) || adapterTimeoutMs < MIN_ADAPTER_TIMEOUT_MS) {
    throw new Error(`Invalid adapterTimeoutMs: must be an integer >= ${MIN_ADAPTER_TIMEOUT_MS}`);
  }
  const rawMuseStateDir = config.musegadgetStateDir?.trim();
  const rawMuseSocketPath = config.musegadgetSocketPath?.trim();
  const rawMuseExpectedNodeId = config.musegadgetExpectedNodeId?.trim();
  return {
    providerHomesRoot: resolve(
      config.providerHomesRoot?.trim() || join(config.stateDir, "provider-homes"),
    ),
    trialRootDir: resolve(join(config.tmpDir, "trials")),
    agyBin: resolve(config.agyBin?.trim() || defaultAgyBin()),
    codexBin: resolve(config.codexBin?.trim() || defaultCodexBin()),
    chatgptPlanBin: resolve(config.chatgptPlanBin?.trim() || defaultChatgptPlanBin()),
    musegadgetBin: resolve(config.musegadgetBin?.trim() || defaultMusegadgetBin()),
    ...(rawMuseStateDir ? { musegadgetStateDir: resolve(rawMuseStateDir) } : {}),
    ...(rawMuseSocketPath ? { musegadgetSocketPath: resolve(rawMuseSocketPath) } : {}),
    ...(rawMuseExpectedNodeId ? { musegadgetExpectedNodeId: rawMuseExpectedNodeId } : {}),
    adapterTimeoutMs,
    proxyEnv: extractProxyEnv(config.proxyEnv),
  };
}

const requiredKeys = [
  "WORKER_URL",
  "RUNNER_AUTH_TOKEN",
  "RUNNER_ID",
  "RUNTIME_ENV_ID",
  "RUNNER_STATE_DIR",
  "RUNNER_TMP_DIR",
] as const;

function positiveInteger(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function toolMaxRounds(raw: string | undefined): number {
  return raw?.trim() === "0" ? 0 : positiveInteger(raw, OPENAI_HTTP_DEFAULTS.toolMaxRounds);
}

export const OPENAI_HTTP_DEFAULTS = {
  baseUrl: "https://cloud.stencil.so/v1",
  providerKey: "stencil_glimmer",
  vault: "Muse",
  item: "Stencil",
  field: "api_key",
  opBin: join(homedir(), "workspace", "tools", "1password-cli", "op"),
  tokenFile: join(homedir(), ".config", "muse", "op-service-account-token"),
  toolMaxRounds: 8,
} as const;

function configuredPath(value: string | undefined, fallback: string): string {
  const path = value?.trim() || fallback;
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(path);
}

function isOpenAiHttpEnabled(env: NodeJS.ProcessEnv, root: string): boolean {
  if (env.RUNNER_OPENAI_HTTP === "1" || env.RUNNER_OPENAI_HTTP === "true") return true;
  try {
    return existsSync(join(resolve(root), "openai_http", "enabled.flag"));
  } catch {
    return false;
  }
}

function isGeminiAcpEnabled(env: NodeJS.ProcessEnv, root: string): boolean {
  if (env.RUNNER_GEMINI_ACP === "1" || env.RUNNER_GEMINI_ACP === "true") return true;
  try {
    return existsSync(join(resolve(root), "gemini_agy", "acp-enabled.flag"));
  } catch {
    return false;
  }
}

function isCodexAppServerEnabled(env: NodeJS.ProcessEnv, root: string): boolean {
  if (env.RUNNER_CODEX_APPSERVER === "1" || env.RUNNER_CODEX_APPSERVER === "true") return true;
  try {
    return existsSync(join(resolve(root), "codex_exec", "appserver-enabled.flag"));
  } catch {
    return false;
  }
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
): RunnerConfig & { geminiAcpEnabled: boolean; codexAppServerEnabled: boolean } {
  const missing = requiredKeys.filter((key) => !env[key]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const required = env as Record<(typeof requiredKeys)[number], string>;
  const heartbeatFileIntervalMs = positiveInteger(env.RUNNER_HEARTBEAT_FILE_INTERVAL_MS, 3_000);
  const rawAdapterTimeout = env.RUNNER_ADAPTER_TIMEOUT_MS?.trim();
  let adapterTimeoutMs = defaultAdapterTimeoutMs;
  if (rawAdapterTimeout !== undefined && rawAdapterTimeout.length > 0) {
    const parsed = Number(rawAdapterTimeout);
    if (!Number.isSafeInteger(parsed) || parsed < MIN_ADAPTER_TIMEOUT_MS) {
      throw new Error(
        `Invalid RUNNER_ADAPTER_TIMEOUT_MS: must be an integer >= ${MIN_ADAPTER_TIMEOUT_MS}`,
      );
    }
    adapterTimeoutMs = parsed;
  }

  const providerHomesRoot =
    env.RUNNER_PROVIDER_HOMES_ROOT?.trim() || join(required.RUNNER_STATE_DIR, "provider-homes");
  return {
    workerUrl: required.WORKER_URL.trim().replace(/\/+$/, ""),
    authToken: required.RUNNER_AUTH_TOKEN,
    runnerId: required.RUNNER_ID,
    runtimeEnvId: required.RUNTIME_ENV_ID,
    stateDir: required.RUNNER_STATE_DIR,
    tmpDir: required.RUNNER_TMP_DIR,
    maxSlotsTotal: positiveInteger(env.RUNNER_MAX_SLOTS_TOTAL, 2),
    maxSlotsPerProvider: positiveInteger(env.RUNNER_MAX_SLOTS_PER_PROVIDER, 1),
    pollIntervalMs: positiveInteger(env.RUNNER_POLL_INTERVAL_MS, 60_000),
    heartbeatFileIntervalMs: Math.min(5_000, Math.max(2_000, heartbeatFileIntervalMs)),
    jobHeartbeatIntervalMs: positiveInteger(env.RUNNER_JOB_HEARTBEAT_INTERVAL_MS, 15_000),
    statusReportIntervalMs: positiveInteger(env.RUNNER_STATUS_REPORT_INTERVAL_MS, 60_000),
    stopGraceMs: positiveInteger(env.RUNNER_STOP_GRACE_MS, 10_000),
    executionConfirmMs: positiveInteger(env.RUNNER_EXECUTION_CONFIRM_MS, 5_000),
    providerCooldownMs: positiveInteger(env.RUNNER_PROVIDER_COOLDOWN_MS, 30_000),
    reportRetryBaseMs: positiveInteger(env.RUNNER_REPORT_RETRY_BASE_MS, 1_000),
    reportRetryMaxMs: positiveInteger(env.RUNNER_REPORT_RETRY_MAX_MS, 60_000),
    providerHomesRoot,
    geminiAcpEnabled: isGeminiAcpEnabled(env, providerHomesRoot),
    codexAppServerEnabled: isCodexAppServerEnabled(env, providerHomesRoot),
    openAiHttpEnabled: isOpenAiHttpEnabled(env, providerHomesRoot),
    openAiHttpBaseUrl: env.RUNNER_OPENAI_HTTP_BASE_URL?.trim() || OPENAI_HTTP_DEFAULTS.baseUrl,
    openAiHttpProviderKey:
      env.RUNNER_OPENAI_HTTP_PROVIDER_KEY?.trim() || OPENAI_HTTP_DEFAULTS.providerKey,
    openAiHttpKeyVault: env.RUNNER_OPENAI_HTTP_KEY_VAULT?.trim() || OPENAI_HTTP_DEFAULTS.vault,
    openAiHttpKeyItem: env.RUNNER_OPENAI_HTTP_KEY_ITEM?.trim() || OPENAI_HTTP_DEFAULTS.item,
    openAiHttpKeyField: env.RUNNER_OPENAI_HTTP_KEY_FIELD?.trim() || OPENAI_HTTP_DEFAULTS.field,
    openAiHttpOpBin: configuredPath(env.RUNNER_OPENAI_HTTP_OP_BIN, OPENAI_HTTP_DEFAULTS.opBin),
    openAiHttpOpTokenFile: configuredPath(
      env.RUNNER_OPENAI_HTTP_OP_TOKEN_FILE,
      OPENAI_HTTP_DEFAULTS.tokenFile,
    ),
    openAiHttpToolMaxRounds: toolMaxRounds(env.RUNNER_OPENAI_HTTP_TOOL_MAX_ROUNDS),
    agyBin: env.AGY_BIN?.trim() || defaultAgyBin(),
    codexBin: env.CODEX_BIN?.trim() || defaultCodexBin(),
    chatgptPlanBin: env.CHATGPT_PLAN_BIN?.trim() || defaultChatgptPlanBin(),
    musegadgetBin: env.MUSEGADGET_BIN?.trim() || defaultMusegadgetBin(),
    ...(env.RUNNER_MUSEGADGET_STATE_DIR?.trim()
      ? { musegadgetStateDir: env.RUNNER_MUSEGADGET_STATE_DIR.trim() }
      : {}),
    ...(env.RUNNER_MUSEGADGET_SOCKET_PATH?.trim()
      ? { musegadgetSocketPath: env.RUNNER_MUSEGADGET_SOCKET_PATH.trim() }
      : {}),
    ...(env.RUNNER_MUSEGADGET_EXPECTED_NODE_ID?.trim()
      ? { musegadgetExpectedNodeId: env.RUNNER_MUSEGADGET_EXPECTED_NODE_ID.trim() }
      : {}),
    adapterTimeoutMs,
    proxyEnv: extractProxyEnv(env),
  };
}

export function pollPhaseMs(runnerId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < runnerId.length; index += 1) {
    hash = Math.imul(hash ^ runnerId.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0) % 15_001;
}
