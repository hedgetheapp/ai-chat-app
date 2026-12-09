import type { ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ClaimResponse, SessionOutcome } from "./worker-api";

// プロセスグループに残存するメンバーがいるかを /proc で確認する。
// 停止の終了確認はリーダーだけでなくグループ全体を対象にする（子孫の取り残し防止）。
export function processGroupHasLiveMembers(pgid: number): boolean {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    // /proc が読めない環境ではグループの残存を確認できないため、残存なしとは言わない。
    return true;
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    if (Number(entry) === process.pid) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // fields[0]=state, fields[1]=ppid, fields[2]=pgrp
      if (Number(fields[2]) === pgid) return true;
    } catch {
      // 走査中に終了したプロセスは無視する。
    }
  }
  return false;
}

export type ExecutionInput = {
  jobId: string;
  providerId: string;
  claim: ClaimResponse;
};

export type ExecutionOutcome =
  | {
      kind: "completed";
      contentMd: string;
      sessionOutcome: SessionOutcome;
      partialContentMd?: string | null;
    }
  | {
      kind: "failed";
      errorCode: string;
      errorMessage?: string | null;
      sessionDirty?: boolean;
      outcomeUnknown?: boolean;
      partialContentMd?: string | null;
    };

export interface ExecutionHandle {
  readonly pid?: number;
  readonly pgid?: number;
  readonly completion: Promise<ExecutionOutcome>;
  partialContent(): string | null;
  stop(graceMs: number, confirmMs: number): Promise<"exited" | "unconfirmed">;
}

export interface ProviderAdapter {
  readonly providerId: string;
  start(input: ExecutionInput): ExecutionHandle;
}

export function processExecutionHandle(
  child: ChildProcess,
  completion: Promise<ExecutionOutcome>,
  partialContent: () => string | null,
): ExecutionHandle {
  const pid = child.pid;
  let exited = child.exitCode !== null || child.signalCode !== null;
  let killed = false;
  let stopping: ReturnType<ExecutionHandle["stop"]> | undefined;
  const exitWaiters = new Set<() => void>();
  const exit = new Promise<void>((resolve) => {
    const onError = () => {
      // spawn に失敗した場合は PID が割り当てられていない。
      if (pid === undefined) onExit();
    };
    const onExit = () => {
      exited = true;
      child.off("exit", onExit);
      child.off("error", onError);
      resolve();
      for (const waiter of exitWaiters) waiter();
    };

    child.once("exit", onExit);
    child.on("error", onError);
    if (exited) onExit();
  });

  function waitForExit(ms: number): Promise<boolean> {
    if (exited || ms <= 0) return Promise.resolve(exited);

    return new Promise((resolve) => {
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(exited), ms);

      function finish(confirmed: boolean): void {
        clearTimeout(timer);
        exitWaiters.delete(onExit);
        resolve(confirmed);
      }

      exitWaiters.add(onExit);
    });
  }

  function send(signal: NodeJS.Signals): void {
    if (pid === undefined || exited) return;
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // 終了の判定は exit イベントで行う。
      }
    }
  }

  const groupAlive = () => pid !== undefined && processGroupHasLiveMembers(pid);
  const fullyExited = () => exited && !groupAlive();

  return {
    pid,
    pgid: pid,
    completion: Promise.all([completion, exit]).then(([outcome]) => outcome),
    partialContent,
    stop(graceMs, confirmMs) {
      if (fullyExited()) return Promise.resolve("exited");
      stopping ??= (async () => {
        if (!killed) {
          send("SIGTERM");
          // 猶予内にリーダーが終了しても、グループに子孫が残っていれば KILL へ進む。
          if ((await waitForExit(graceMs)) && !groupAlive()) return "exited";
          send("SIGKILL");
          killed = true;
        }

        // 確認はリーダーの exit とグループの消滅の両方がそろうまで行う。
        const deadline = Date.now() + confirmMs;
        for (;;) {
          if (fullyExited()) return "exited";
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) return "unconfirmed";
          await delay(Math.min(25, remainingMs));
        }
      })().finally(() => {
        stopping = undefined;
      });
      return stopping;
    },
  };
}

type MockBehavior = (input: ExecutionInput) => {
  delayMs?: number;
  outcome: ExecutionOutcome;
  partialContentMd?: string | null;
};

export class MockAdapter implements ProviderAdapter {
  readonly providerId: string;
  readonly starts: ExecutionInput[] = [];
  private readonly behavior: MockBehavior;

  constructor(options: { providerId: string; behavior: MockBehavior }) {
    this.providerId = options.providerId;
    this.behavior = options.behavior;
  }

  start(input: ExecutionInput): ExecutionHandle {
    this.starts.push(input);
    const { delayMs, outcome, partialContentMd } = this.behavior(input);

    function partialContent(): string | null {
      if (partialContentMd !== undefined) return partialContentMd;
      if (outcome.partialContentMd !== undefined) return outcome.partialContentMd;
      return outcome.kind === "completed" ? outcome.contentMd : null;
    }

    let finish!: (outcome: ExecutionOutcome) => void;
    const completion = new Promise<ExecutionOutcome>((resolve) => {
      finish = resolve;
    });
    const timer = setTimeout(() => finish(outcome), delayMs ?? 0);

    return {
      completion,
      partialContent,
      async stop() {
        clearTimeout(timer);
        finish({
          kind: "failed",
          errorCode: "EXECUTION_STOPPED",
          partialContentMd: partialContent(),
        });
        return "exited";
      },
    };
  }
}
