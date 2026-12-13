import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "./config";
import {
  type RunnerHeartbeatFile,
  type RunnerIdentity,
  readJsonFile,
  readProcStartTicks,
  writeHeartbeatFile,
  writeIdentity,
  writeJsonAtomic,
} from "./state-files";

describe("Runner state files", () => {
  let root: string;
  let stateDir: string;
  let tmpDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "runner-state-"));
    stateDir = join(root, "state", "runner");
    tmpDir = join(root, "tmp", "runner");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function config() {
    return loadConfig({
      WORKER_URL: "https://worker.example",
      RUNNER_AUTH_TOKEN: "test-token",
      RUNNER_ID: "runner-1",
      RUNTIME_ENV_ID: "env-1",
      RUNNER_STATE_DIR: stateDir,
      RUNNER_TMP_DIR: tmpDir,
    });
  }

  it("creates the directories and replaces a JSON file", async () => {
    const name = "state.json";
    const path = join(stateDir, name);

    await writeJsonAtomic(stateDir, tmpDir, name, { count: 1 });
    await expect(readJsonFile<{ count: number }>(path)).resolves.toEqual({ count: 1 });

    await writeJsonAtomic(stateDir, tmpDir, name, { count: 2 });
    await expect(readJsonFile<{ count: number }>(path)).resolves.toEqual({ count: 2 });
    await expect(readdir(tmpDir)).resolves.toEqual([]);
  });

  it("writes the process identity and handles unavailable start ticks", async () => {
    const ticks = readProcStartTicks(process.pid);
    if (ticks !== null) {
      expect(Number.isSafeInteger(ticks)).toBe(true);
      expect(ticks).toBeGreaterThanOrEqual(0);
    }
    expect(readProcStartTicks(0)).toBeNull();

    const identity = await writeIdentity(config());
    expect(identity).toEqual({
      boot_id: expect.any(String),
      pid: process.pid,
      proc_start_ticks: ticks ?? 0,
      started_at: expect.any(String),
      runner_id: "runner-1",
      runtime_env_id: "env-1",
    });
    await expect(
      readJsonFile<RunnerIdentity>(join(stateDir, "runner.identity.json")),
    ).resolves.toEqual(identity);
  });

  it("writes the heartbeat under the expected filename", async () => {
    const value: RunnerHeartbeatFile = {
      ts: "2026-12-09T00:00:00.000Z",
      ws_connected: false,
      active_jobs_count: 0,
      last_claim_at: null,
    };

    await writeHeartbeatFile(config(), value);
    await expect(
      readJsonFile<RunnerHeartbeatFile>(join(stateDir, "runner.heartbeat.json")),
    ).resolves.toEqual(value);
  });

  it("returns null for malformed JSON and missing files", async () => {
    const path = join(root, "broken.json");
    await writeFile(path, '{"count":', "utf8");

    await expect(readJsonFile(path)).resolves.toBeNull();
    await expect(readJsonFile(join(root, "missing.json"))).resolves.toBeNull();
  });
});
