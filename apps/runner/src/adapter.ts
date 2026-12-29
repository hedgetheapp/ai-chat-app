import type { ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { processGroupHasLiveMembers } from "./state-files";
import type { ClaimResponse, HistoryEntry, LimitBreakdown, SessionOutcome } from "./worker-api";

/**
 * 実行中イベントの公開用進捗。phase はプロバイダーが公開する作業段階、
 * public_summary はプロバイダーが公開する要約・思考テキストの断片。
 * stepKind が付いた public_summary は完了時の public_steps として蓄積される。
 * 非公開の生思考・内部識別子・秘密はここに載せない。
 */
export type ProgressEvent = {
  kind: "phase" | "public_summary";
  phase?: string;
  text?: string;
  stepKind?: "thought" | "summary";
};

export type CommittedInfo = {
  jobId: string;
  /** The runner execution session that generated this result, never the provider session. */
  executionSessionId?: string;
  requestMessageId: string;
  resultMessageId: string;
  syncedHistoryFingerprint: string;
  syncedThroughTurnSeq: number;
  syncedThroughServerSeq: number;
};

export type ExecutionContextFetch = {
  fetchFullHistory(): Promise<
    | { kind: "ok"; entries: HistoryEntry[] }
    | { kind: "too_large"; entry: Pick<HistoryEntry, "id" | "turn_seq" | "server_seq"> }
    | { kind: "failed"; reason: string }
  >;
};

export type ExecutionInput = {
  contextFetch?: ExecutionContextFetch;
  jobId: string;
  providerId: string;
  claim: ClaimResponse;
  onProgress?: (event: ProgressEvent) => void;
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
      limitBreakdown?: LimitBreakdown;
    };

export interface ExecutionHandle {
  readonly pid?: number;
  readonly pgid?: number;
  /** At most one delegated job child. A late subscriber receives its identity immediately. */
  onChildStarted?(listener: (pid: number, pgid?: number) => void): void;
  /** Called only after completion: e.g. a locally rejected RPC is not a terminal provider reply. */
  isStopConfirmed?(): boolean;
  /** Snapshot for an accepted cancellation, not a process-liveness observation.
   * Undefined means use the pre-existing completion/stop contract (including --print). */
  cancellationOutcomeUnknown?(): boolean | undefined;
  readonly completion: Promise<ExecutionOutcome>;
  partialContent(): string | null;
  stop(graceMs: number, confirmMs: number): Promise<"exited" | "unconfirmed">;
}

export interface ProviderAdapter {
  readonly providerId: string;
  start(input: ExecutionInput): ExecutionHandle;
  confirmCommitted?(info: CommittedInfo): Promise<void> | void;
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
