import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { expect, expectTypeOf, it } from "vitest";
import {
  type CommittedInfo,
  type ExecutionContextFetch,
  type ExecutionInput,
  type ExecutionOutcome,
  type ProviderAdapter,
  processExecutionHandle,
} from "./adapter";
import type { FullHistoryResult } from "./worker-api";

const outcome: ExecutionOutcome = { kind: "failed", errorCode: "TEST_EXIT" };

async function withChild(
  script: string,
  check: (child: ChildProcess, ready: Promise<unknown>) => Promise<void>,
): Promise<void> {
  const child = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const ready = Promise.race([
    once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
    closed.then(() => {
      throw new Error("Child closed before reporting readiness");
    }),
  ]);
  void ready.catch(() => undefined);

  const onError = () => child.stdout.destroy();
  child.on("error", onError);

  try {
    await check(child, ready);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    child.off("error", onError);
  }
}

it.skipIf(process.platform === "win32")("confirms exit after SIGTERM", async () => {
  await withChild(
    `
      process.once("SIGTERM", () => process.exit(0));
      process.stdout.write("ready");
      setInterval(() => {}, 1_000);
    `,
    async (child, ready) => {
      const handle = processExecutionHandle(child, Promise.resolve(outcome), () => null);
      await ready;

      await expect(handle.stop(1_000, 1_000)).resolves.toBe("exited");
      expect(child.exitCode).toBe(0);
      expect(child.signalCode).toBeNull();
    },
  );
});

it.skipIf(process.platform === "win32")("uses SIGKILL after the SIGTERM grace period", async () => {
  await withChild(
    `
      process.on("SIGTERM", () => {});
      process.stdout.write("ready");
      setInterval(() => {}, 1_000);
    `,
    async (child, ready) => {
      const handle = processExecutionHandle(child, Promise.resolve(outcome), () => null);
      await ready;

      await expect(handle.stop(100, 1_000)).resolves.toBe("exited");
      expect(child.signalCode).toBe("SIGKILL");
    },
  );
});

it.skipIf(process.platform === "win32")(
  "returns exited with zero wait for an exited child",
  async () => {
    await withChild('process.stdout.write("ready");', async (child, ready) => {
      const exited = once(child, "exit");
      await Promise.all([ready, exited]);

      const handle = processExecutionHandle(child, Promise.resolve(outcome), () => null);
      await expect(handle.stop(0, 0)).resolves.toBe("exited");
    });
  },
);

it.skipIf(process.platform === "win32")(
  "escalates to a group SIGKILL when a descendant survives the leader's exit",
  async () => {
    const script = `
      const { spawn } = require("node:child_process");
      const grandchild = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
        { stdio: "ignore" },
      );
      process.once("SIGTERM", () => process.exit(0));
      process.stdout.write(String(grandchild.pid));
      setInterval(() => {}, 1_000);
    `;
    await withChild(script, async (child, ready) => {
      const [chunk] = (await ready) as [Buffer];
      const grandchildPid = Number(chunk.toString("utf8"));
      expect(grandchildPid).toBeGreaterThan(0);
      expect(() => process.kill(grandchildPid, 0)).not.toThrow();

      const handle = processExecutionHandle(child, Promise.resolve(outcome), () => null);
      await expect(handle.stop(1_500, 5_000)).resolves.toBe("exited");
      // リーダーは TERM で終了するのが通常だが、負荷時は SIGKILL 昇格で死ぬ場合もある。
      // 本質は、TERM を無視する孫が（SIGKILL でしか死なないのに）消滅していること。
      expect(child.exitCode === 0 || child.signalCode === "SIGKILL").toBe(true);
      expect(() => process.kill(grandchildPid, 0)).toThrow();
    });
  },
);

it("preserves optional hooks and the worker history result contract", () => {
  expectTypeOf<ExecutionInput["contextFetch"]>().toEqualTypeOf<ExecutionContextFetch | undefined>();
  expectTypeOf<ReturnType<ExecutionContextFetch["fetchFullHistory"]>>().toEqualTypeOf<
    Promise<FullHistoryResult>
  >();
  expectTypeOf<ProviderAdapter["confirmCommitted"]>().toEqualTypeOf<
    ((info: CommittedInfo) => Promise<void> | void) | undefined
  >();
});
