import { readFileSync } from "node:fs";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerConfig } from "./config";

let temporaryFileSequence = 0;

export async function writeJsonAtomic(
  stateDir: string,
  tmpDir: string,
  name: string,
  value: unknown,
): Promise<void> {
  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError("Value cannot be written as JSON");
  }

  await Promise.all([mkdir(stateDir, { recursive: true }), mkdir(tmpDir, { recursive: true })]);
  // 一時ファイルは置換先と同じディレクトリに作る。別マウント間の rename（EXDEV）で
  // 初期化が失敗しないよう、同一ファイルシステムであることを配置に依存させない。
  const temporaryPath = join(stateDir, `${name}.tmp-${process.pid}-${++temporaryFileSequence}`);
  const file = await open(temporaryPath, "wx");

  try {
    try {
      await file.writeFile(json, "utf8");
    } finally {
      await file.close();
    }
    await rename(temporaryPath, join(stateDir, name));
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

export async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export type RunnerIdentity = {
  boot_id: string;
  pid: number;
  proc_start_ticks: number;
  started_at: string;
  runner_id: string;
  runtime_env_id: string;
};

export async function readBootId(): Promise<string> {
  try {
    return (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() || "unknown";
  } catch {
    return "unknown";
  }
}

export function readProcStartTicks(pid: number): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;

  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd === -1) return null;

    // 括弧の直後は第3フィールドなので、第22フィールドの添字は19。
    const rawTicks = stat
      .slice(commandEnd + 1)
      .trim()
      .split(/\s+/)[19];
    if (rawTicks === undefined || !/^\d+$/.test(rawTicks)) return null;
    const ticks = Number(rawTicks);
    return Number.isSafeInteger(ticks) ? ticks : null;
  } catch {
    return null;
  }
}

export async function writeIdentity(config: RunnerConfig): Promise<RunnerIdentity> {
  const pid = process.pid;
  const startedAt = new Date(Date.now() - process.uptime() * 1_000).toISOString();
  const identity: RunnerIdentity = {
    boot_id: await readBootId(),
    pid,
    proc_start_ticks: readProcStartTicks(pid) ?? 0,
    started_at: startedAt,
    runner_id: config.runnerId,
    runtime_env_id: config.runtimeEnvId,
  };
  await writeJsonAtomic(config.stateDir, config.tmpDir, "runner.identity.json", identity);
  return identity;
}

export type RunnerHeartbeatFile = {
  ts: string;
  ws_connected: boolean;
  active_jobs_count: number;
  last_claim_at: string | null;
};

export async function writeHeartbeatFile(
  config: RunnerConfig,
  value: RunnerHeartbeatFile,
): Promise<void> {
  await writeJsonAtomic(config.stateDir, config.tmpDir, "runner.heartbeat.json", value);
}
