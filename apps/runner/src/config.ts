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
};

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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const missing = requiredKeys.filter((key) => !env[key]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const required = env as Record<(typeof requiredKeys)[number], string>;
  const heartbeatFileIntervalMs = positiveInteger(env.RUNNER_HEARTBEAT_FILE_INTERVAL_MS, 3_000);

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
  };
}

export function pollPhaseMs(runnerId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < runnerId.length; index += 1) {
    hash = Math.imul(hash ^ runnerId.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0) % 15_001;
}
