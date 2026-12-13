import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChildrenRegistry, reapOrphans } from "./children";
import { loadConfig } from "./config";
import { readProcStartTicks } from "./state-files";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setupRegistry() {
  const stateDir = await mkdtemp(join(tmpdir(), "runner-children-"));
  cleanups.push(() => rm(stateDir, { recursive: true, force: true }));
  const config = loadConfig({
    WORKER_URL: "https://worker.invalid",
    RUNNER_AUTH_TOKEN: "token",
    RUNNER_ID: "runner",
    RUNTIME_ENV_ID: "runtime",
    RUNNER_STATE_DIR: stateDir,
    RUNNER_TMP_DIR: stateDir,
  });
  return ChildrenRegistry.load(config);
}

describe("reapOrphans", () => {
  it("開始時刻を照合できない記録にはシグナルを送らず、照合不能として返す", async () => {
    const registry = await setupRegistry();
    await registry.register({
      pid: process.pid,
      pgid: process.pid,
      proc_start_ticks: null,
      job_id: "job-unverifiable",
      started_at: new Date().toISOString(),
    });
    const killFn = vi.fn();

    const result = await reapOrphans(registry, killFn, { confirmMs: 50, pollMs: 10 });

    expect(killFn).not.toHaveBeenCalled();
    expect(result.unverifiable.map((record) => record.job_id)).toEqual(["job-unverifiable"]);
    expect(result.reaped).toBe(0);
    expect(registry.list()).toEqual([]);
  });

  it("開始時刻が食い違う記録（PID 再利用）にはシグナルを送らない", async () => {
    const registry = await setupRegistry();
    // グループが残っていないことを決定的にするため、pgid には終了済みプロセスを使う。
    const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(dead, "exit");
    await registry.register({
      pid: process.pid,
      pgid: dead.pid as number,
      proc_start_ticks: 1,
      job_id: "job-reused",
      started_at: new Date().toISOString(),
    });
    const killFn = vi.fn();

    const result = await reapOrphans(registry, killFn, { confirmMs: 50, pollMs: 10 });

    expect(killFn).not.toHaveBeenCalled();
    expect(result.unverifiable).toEqual([]);
    expect(result.reaped).toBe(0);
    expect(registry.list()).toEqual([]);
  });

  it("照合が一致しても終了を確認できなければ記録を保持し、未確認として返す", async () => {
    const registry = await setupRegistry();
    const ticks = readProcStartTicks(process.pid);
    expect(ticks).not.toBeNull();
    await registry.register({
      pid: process.pid,
      pgid: process.pid,
      proc_start_ticks: ticks,
      job_id: "job-alive",
      started_at: new Date().toISOString(),
    });
    // シグナルを送っても実際には終了しない killFn（自分自身は殺せない）。
    const killFn = vi.fn();

    const result = await reapOrphans(registry, killFn, { confirmMs: 100, pollMs: 10 });

    expect(killFn).toHaveBeenCalledTimes(1);
    expect(result.unconfirmed.map((record) => record.job_id)).toEqual(["job-alive"]);
    expect(result.reaped).toBe(0);
    expect(registry.list()).toHaveLength(1);
  });

  it("既に消えているプロセスの記録は静かに消す", async () => {
    const registry = await setupRegistry();
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(child, "exit");
    const deadPid = child.pid;
    expect(deadPid).toBeTypeOf("number");
    await registry.register({
      pid: deadPid as number,
      pgid: deadPid as number,
      proc_start_ticks: 123,
      job_id: "job-gone",
      started_at: new Date().toISOString(),
    });
    const killFn = vi.fn();

    const result = await reapOrphans(registry, killFn, { confirmMs: 50, pollMs: 10 });

    expect(killFn).not.toHaveBeenCalled();
    expect(result).toEqual({ reaped: 0, unverifiable: [], unconfirmed: [] });
    expect(registry.list()).toEqual([]);
  });

  it("リーダーが消えてもグループに子孫が残れば記録を保持し、消滅後に消す", async () => {
    const registry = await setupRegistry();
    const leader = spawn(
      process.execPath,
      [
        "-e",
        `
          const { spawn } = require("node:child_process");
          const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            stdio: "ignore",
          });
          grandchild.unref();
          process.stdout.write("ready");
          setTimeout(() => process.exit(0), 50);
        `,
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    const leaderPid = leader.pid as number;
    await once(leader.stdout, "data");
    await once(leader, "exit");
    await registry.register({
      pid: leaderPid,
      pgid: leaderPid,
      proc_start_ticks: 42,
      job_id: "job-group",
      started_at: new Date().toISOString(),
    });
    const killFn = vi.fn();

    const first = await reapOrphans(registry, killFn, { confirmMs: 50, pollMs: 10 });
    expect(killFn).not.toHaveBeenCalled();
    expect(first.unconfirmed.map((record) => record.job_id)).toEqual(["job-group"]);
    expect(registry.list()).toHaveLength(1);

    process.kill(-leaderPid, "SIGKILL");
    // ゾンビの回収は環境（init の応答速度）に依存するため、待ち時間に余裕を持たせる。
    await vi.waitFor(
      async () => {
        await reapOrphans(registry, killFn, { confirmMs: 50, pollMs: 10 });
        expect(registry.list()).toEqual([]);
      },
      { timeout: 10_000, interval: 100 },
    );
  });
});
