import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExecutionHandle, ExecutionOutcome, ProviderAdapter } from "./adapter";
import type { ChildrenRegistry } from "./children";
import type { RunnerConfig } from "./config";
import { ProgressPipeline, type PublicStep } from "./progress";
import type { SlotManager } from "./slots";
import { readProcStartTicks, writeJsonAtomic } from "./state-files";
import {
  type CancelledBody,
  type ClaimCapabilities,
  type ClaimResponse,
  type CompleteBody,
  type FailBody,
  type LimitBreakdown,
  type Ownership,
  type PublicStepsPayload,
  type WorkerApi,
  WorkerApiError,
  WorkerApiNetworkError,
} from "./worker-api";

export type OpsEvent =
  | { type: "auth_failed" }
  | { type: "auth_recovered" }
  | { type: "execution_unconfirmed"; jobId: string }
  | { type: "report_deferred"; jobId: string }
  | { type: "provider_cooldown"; providerId: string }
  | { type: "orphan_unverifiable"; jobId: string }
  | { type: "orphan_unconfirmed"; jobId: string };

export type ExecutorDeps = {
  api: WorkerApi;
  adapters: Map<string, ProviderAdapter>;
  slots: SlotManager;
  config: RunnerConfig;
  children: ChildrenRegistry;
  notify?: (event: OpsEvent) => void;
  now?: () => number;
  // 起動時の孤児回収が終わるまで claim を解禁しないための追加ゲート（runner.ts が供給）。
  canClaimExtra?: () => boolean;
};

type PendingReport = {
  jobId: string;
  // Older v1 records may lack local attribution. Replay the wire body, never infer its source.
  providerKey?: string;
  requestMessageId?: string;
  executionSessionId?: string;
  ownership: Ownership;
  body: CompleteBody;
  retryAfterSec: number | null;
  savedAt: string;
};

type PendingFile = { version: 1; reports: PendingReport[] };

type StopReason = "cancel" | "ownership_lost" | "shutdown" | "local_error";

type ActiveJob = {
  claim: ClaimResponse;
  ownership: Ownership;
  leaseUntil: number;
  interrupted: AbortController;
  revoked: AbortController;
  reason?: StopReason;
  handle?: ExecutionHandle;
  childTracking?: () => Promise<void>;
  exited: boolean;
  outcome?: ExecutionOutcome;
  leaseTimer?: NodeJS.Timeout;
  heartbeatTimer?: NodeJS.Timeout;
  heartbeatInFlight: boolean;
  done?: Promise<void>;
};

/** One job owns at most one --print process; the ACP host belongs to the adapter. */
export function trackExecutionChild(
  handle: ExecutionHandle,
  children: ChildrenRegistry,
  id: string,
  startedAt: string,
): () => Promise<void> {
  let registeredPid: number | undefined;
  let registration: Promise<void> | undefined;
  let released = false;
  const record = (pid: number, pgid?: number) => {
    if (released || registeredPid !== undefined) return;
    registeredPid = pid;
    // Capture ticks synchronously at notification, not after the registry I/O.
    registration = children
      .register({
        pid,
        pgid: pgid ?? 0,
        proc_start_ticks: readProcStartTicks(pid),
        job_id: id,
        started_at: startedAt,
      })
      .catch((error: unknown) => {
        console.error("Runner child registration failed", id, error);
      });
  };
  if (handle.pid !== undefined) record(handle.pid, handle.pgid);
  else handle.onChildStarted?.(record);
  return async () => {
    released = true;
    await registration;
    if (registeredPid !== undefined) await children.unregister(registeredPid);
  };
}

const pendingFilename = "runner.pending-reports.json";
const pendingIntervalMs = 5_000;
// 取消時の停止では、報告を開始するための予算を残り lease から先に差し引く。
const reportReserveMs = 1_000;
const authProbeMs = 60_000;
const claimBackoffBaseMs = 15_000;
const claimBackoffMaxMs = 60_000;
const claimConflictDelayMs = 100;
const minimumStartBudgetMs = 20_000;

function isAuthError(error: unknown): boolean {
  return error instanceof WorkerApiError && (error.status === 401 || error.status === 403);
}

function isTransient(error: unknown): boolean {
  return (
    error instanceof WorkerApiNetworkError ||
    (error instanceof WorkerApiError && error.status >= 500 && error.status <= 599)
  );
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();

    void work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** This Node runner owns the adapter registry. Match only the documented concrete
 * class at the matching key, never configuration intent or the key by itself.
 * A wrapper/unknown or renamed build does not negotiate a delta mode. */
function claimCapabilities(adapters: ReadonlyMap<string, ProviderAdapter>): ClaimCapabilities {
  const delta: Record<string, "append" | "empty_only"> = {};
  for (const [key, resident, spawn] of [
    ["gemini_agy", "GeminiAcpAdapter", "GeminiAgyAdapter"],
    ["codex_exec", "CodexAppServerAdapter", "CodexExecAdapter"],
  ] as const) {
    const adapter = adapters.get(key);
    if (!adapter) continue;
    const concrete: string | undefined = Object.getPrototypeOf(adapter)?.constructor?.name;
    if (concrete === resident) delta[key] = "append";
    else if (concrete === spawn) delta[key] = "empty_only";
  }
  return { context_fetch_v1: true, history_delta_v1: delta };
}

type CompleteReply = Awaited<ReturnType<WorkerApi["complete"]>>;

async function notifyCommitted(
  adapter: ProviderAdapter | undefined,
  jobId: string,
  requestMessageId: string | undefined,
  executionSessionId: string | undefined,
  reply: CompleteReply,
): Promise<void> {
  if (
    !adapter ||
    typeof requestMessageId !== "string" ||
    !requestMessageId ||
    reply.kind !== "committed"
  )
    return;
  // A fresh claim has no session ID yet. Leave binding to the adapter; never invent one.
  if (executionSessionId != null && (typeof executionSessionId !== "string" || !executionSessionId))
    return;
  const {
    resultMessageId,
    syncedHistoryFingerprint,
    syncedThroughTurnSeq,
    syncedThroughServerSeq,
  } = reply;
  // WorkerApi normally returns the four fields together. Never derive a missing one.
  if (
    typeof resultMessageId !== "string" ||
    !resultMessageId ||
    typeof syncedHistoryFingerprint !== "string" ||
    !syncedHistoryFingerprint ||
    typeof syncedThroughTurnSeq !== "number" ||
    !Number.isSafeInteger(syncedThroughTurnSeq) ||
    syncedThroughTurnSeq < 0 ||
    typeof syncedThroughServerSeq !== "number" ||
    !Number.isSafeInteger(syncedThroughServerSeq) ||
    syncedThroughServerSeq < 0
  )
    return;
  try {
    await adapter.confirmCommitted?.({
      jobId,
      requestMessageId,
      ...(executionSessionId ? { executionSessionId } : {}),
      resultMessageId,
      syncedHistoryFingerprint,
      syncedThroughTurnSeq,
      syncedThroughServerSeq,
    });
  } catch {
    // Reporting has already committed. A broken local cache must not replay/fail the job.
  }
}

function pendingKey(report: PendingReport): string {
  return report.body.result_id;
}

function extractLimitBreakdown(
  outcome: Extract<ExecutionOutcome, { kind: "failed" }>,
): LimitBreakdown | undefined {
  if (outcome.limitBreakdown) {
    const b = outcome.limitBreakdown;
    return { history: b.history, auxiliary: b.auxiliary, limit: b.limit, unit: b.unit };
  }
  const message = outcome.errorMessage;
  if (typeof message === "string" && message.startsWith("{")) {
    try {
      const parsed = JSON.parse(message) as Record<string, unknown>;
      const measurement = parsed.measurement;
      if (typeof measurement === "object" && measurement !== null && !Array.isArray(measurement)) {
        const b = (measurement as Record<string, unknown>).breakdown;
        if (typeof b === "object" && b !== null && !Array.isArray(b)) {
          const obj = b as Record<string, unknown>;
          if (
            typeof obj.history === "number" &&
            typeof obj.auxiliary === "number" &&
            typeof obj.limit === "number" &&
            typeof obj.unit === "string"
          ) {
            return {
              history: obj.history,
              auxiliary: obj.auxiliary,
              limit: obj.limit,
              unit: obj.unit,
            };
          }
        }
      }
    } catch {
      // 構造化 JSON でない場合は無視する。
    }
  }
  return undefined;
}

function completeBody(
  job: ActiveJob,
  outcome: Extract<ExecutionOutcome, { kind: "completed" }>,
  runtimeEnvId: string,
  publicSteps?: readonly PublicStep[],
): CompleteBody {
  const session = outcome.sessionOutcome;
  const usage = session.usage;
  // 補助コンテキストを取り込んだ実行のプロバイダセッションは再利用候補にしない。
  const hasAuxiliaryContext = job.claim.auxiliary_context != null;
  // Worker の readSessionOutcome が構築するキー順序に揃える。
  const sessionOutcome = {
    mode: session.mode.trim(),
    provider_session_id: hasAuxiliaryContext ? null : session.provider_session_id,
    actual_model: session.actual_model,
    usage:
      usage == null
        ? usage
        : {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            thinking_tokens: usage.thinking_tokens,
            total_tokens: usage.total_tokens,
            ...(usage.cached_tokens === undefined ? {} : { cached_tokens: usage.cached_tokens }),
          },
    ...(session.adapter_start_form === undefined
      ? {}
      : { adapter_start_form: session.adapter_start_form }),
    ...(session.adapter_start_reason === undefined
      ? {}
      : { adapter_start_reason: session.adapter_start_reason }),
  };
  const content = outcome.contentMd;
  // Worker の complete ハンドラと同じく、public_steps はハッシュ入力の末尾に
  // 受け取った形（v → items、items は kind → text のキー順）で含める。
  const publicStepsPayload: PublicStepsPayload | undefined =
    publicSteps && publicSteps.length > 0
      ? { v: 1, items: publicSteps.map((step) => ({ kind: step.kind, text: step.text })) }
      : undefined;
  const payloadHash = createHash("sha256")
    .update(
      JSON.stringify({
        content_md: content,
        runtime_env_id: runtimeEnvId,
        session_outcome: sessionOutcome,
        ...(publicStepsPayload ? { public_steps: publicStepsPayload } : {}),
      }),
    )
    .digest("hex");

  return {
    ...job.ownership,
    result_id: `${job.claim.job.id}:${job.ownership.generation}`,
    payload_hash: payloadHash,
    payload: {
      content_md: content,
      ...(publicStepsPayload ? { public_steps: publicStepsPayload } : {}),
    },
    session_outcome: sessionOutcome,
    runtime_env_id: runtimeEnvId,
  };
}

export class JobExecutor {
  lastClaimAt: string | null = null;

  private readonly now: () => number;
  private readonly shutdown = new AbortController();
  private readonly active = new Map<string, ActiveJob>();
  private pending = new Map<string, PendingReport>();
  private readonly pendingBackoff = new Map<string, { until: number; nextDelay: number }>();
  private pendingWrites = Promise.resolve();
  private pendingTimer?: NodeJS.Timeout;
  private replaying = false;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private ready = false;
  private claimRequested = false;
  private claiming = false;
  private claimUntil = 0;
  private claimBackoff = claimBackoffBaseMs;
  private authFailed = false;
  private authProbeAt = 0;
  private authProbeTimer?: NodeJS.Timeout;

  constructor(private readonly deps: ExecutorDeps) {
    this.now = deps.now ?? Date.now;
  }

  activeCount(): number {
    return this.deps.slots.activeCount();
  }

  start(): Promise<void> {
    this.starting ??= this.initialize();
    return this.starting;
  }

  requestClaim(): void {
    if (!this.canClaim()) return;
    this.claimRequested = true;
    if (!this.claiming) void this.drainClaims();
  }

  cancelJob(jobId: string): void {
    const job = this.active.get(jobId);
    if (job) this.interrupt(job, "cancel");
  }

  stopAll(): Promise<void> {
    if (this.stopping) return this.stopping;

    this.shutdown.abort();
    clearInterval(this.pendingTimer);
    clearTimeout(this.authProbeTimer);
    const jobs = [...this.active.values()];
    for (const job of jobs) this.interrupt(job, "shutdown");

    const { stopGraceMs, executionConfirmMs } = this.deps.config;
    this.stopping = (async () => {
      const timer = new AbortController();
      try {
        await Promise.race([
          Promise.allSettled(jobs.map((job) => job.done)),
          delay(stopGraceMs + executionConfirmMs + 100, undefined, { signal: timer.signal }),
        ]);
      } finally {
        timer.abort();
      }
    })();
    return this.stopping;
  }

  private async initialize(): Promise<void> {
    const { stateDir } = this.deps.config;
    const raw = await readFile(join(stateDir, pendingFilename), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (raw !== null) {
      const file = JSON.parse(raw) as PendingFile;
      if (file.version !== 1 || !Array.isArray(file.reports)) {
        throw new Error("Invalid runner.pending-reports.json");
      }
      this.pending = new Map(file.reports.map((report) => [pendingKey(report), report]));
    }

    if (this.shutdown.signal.aborted) return;
    // 孤児回収は runner.ts の初期化が担う（責任箇所は1つ。ここでは行わない）。

    this.ready = true;
    this.pendingTimer = setInterval(() => void this.replayPending(), pendingIntervalMs);
    this.pendingTimer.unref();
    void this.replayPending();
  }

  private notify(event: OpsEvent): void {
    try {
      if (this.deps.notify) this.deps.notify(event);
      else console.warn("Runner operation event", event);
    } catch (error) {
      console.error("Runner operation notification failed", error);
    }
  }

  private noteAuthFailure(): void {
    const firstFailure = !this.authFailed;
    this.authFailed = true;
    if (firstFailure) this.notify({ type: "auth_failed" });
    // 探査はポールの到着を待たず60秒ごとに自律的に試みる。探査自体が認証で
    // 失敗した場合もタイマーを張り直し、回復まで探査を続ける。
    if (!this.authProbeTimer) {
      this.authProbeAt = this.now() + authProbeMs;
      this.authProbeTimer = setTimeout(() => {
        this.authProbeTimer = undefined;
        this.requestClaim();
      }, authProbeMs);
      this.authProbeTimer.unref();
    }
  }

  private canClaim(): boolean {
    const now = this.now();
    return (
      this.ready &&
      !this.shutdown.signal.aborted &&
      this.deps.canClaimExtra?.() !== false &&
      now >= this.claimUntil &&
      (!this.authFailed || now >= this.authProbeAt)
    );
  }

  private async drainClaims(): Promise<void> {
    this.claiming = true;
    try {
      while (this.claimRequested && this.canClaim()) {
        this.claimRequested = false;
        await this.claimAvailable();
      }
    } catch (error) {
      if (!this.shutdown.signal.aborted) console.error("Runner claim failed", error);
    } finally {
      this.claiming = false;
    }
  }

  private async claimAvailable(): Promise<void> {
    const { api, adapters, slots, config } = this.deps;
    let retryingConflict = false;

    while (this.canClaim()) {
      const eligible = slots.availableProviders([...adapters.keys()]);
      if (eligible.length === 0) return;

      const probing = this.authFailed;
      // 認証探査は 1 往復に 1 件（探査の bookkeeping を従来どおりに保つ）。
      const parallelism = probing ? 1 : this.claimParallelism(eligible);
      if (parallelism <= 0) return;
      if (probing) this.authProbeAt = this.now() + authProbeMs;
      this.lastClaimAt = new Date(this.now()).toISOString();

      const capabilities = claimCapabilities(adapters);
      const settled = await Promise.allSettled(
        Array.from({ length: parallelism }, () =>
          abortable(
            api.claim({
              runnerId: config.runnerId,
              runtimeEnvId: config.runtimeEnvId,
              eligibleProviderIds: eligible,
              capabilities,
            }),
            this.shutdown.signal,
          ),
        ),
      );

      let conflict = false;
      let stopRound = false;
      let backoffApplied = false;
      let fatal: { error: unknown } | undefined;

      for (const result of settled) {
        // 停止中は claim を保持せず、起動もしない。
        if (this.shutdown.signal.aborted) return;
        if (result.status === "rejected") {
          const error = result.reason;
          stopRound = true;
          if (isAuthError(error)) {
            this.noteAuthFailure();
          } else if (isTransient(error)) {
            // バックオフの更新は 1 ラウンドに 1 回だけ（従来の 1 往復時と同じ進み方）。
            if (!backoffApplied) {
              backoffApplied = true;
              this.claimUntil = this.now() + this.claimBackoff;
              this.claimBackoff = Math.min(claimBackoffMaxMs, this.claimBackoff * 2);
            }
          } else {
            fatal ??= { error };
          }
          continue;
        }

        const response = result.value;
        // conflict は成功ではないので、成功側の bookkeeping は行わない。
        if (response.kind === "conflict") {
          conflict = true;
          continue;
        }

        this.claimBackoff = claimBackoffBaseMs;
        this.claimUntil = 0;
        if (this.authFailed) {
          this.authFailed = false;
          this.authProbeAt = 0;
          clearTimeout(this.authProbeTimer);
          this.authProbeTimer = undefined;
          this.notify({ type: "auth_recovered" });
        }
        // 空応答はこのラウンドの追加 claim を止める（飛行中の応答は処理を続ける）。
        if (response.kind === "none") {
          stopRound = true;
          continue;
        }
        if (!this.startClaim(response.claim, eligible)) stopRound = true;
      }

      if (fatal) throw fatal.error;
      // ラウンドの終了が決まっているなら、conflict の再試行より終了を優先する
      // （[conflict, none] や [conflict, 起動失敗] で余計な claim を投げない）。
      if (stopRound) return;
      if (conflict) {
        if (probing || retryingConflict) {
          this.claimRequested = false;
          return;
        }
        retryingConflict = true;
        await delay(claimConflictDelayMs, undefined, { signal: this.shutdown.signal });
        continue;
      }
      retryingConflict = false;
    }
  }

  /**
   * 同時に投げてよい claim の件数 K。
   * 総枠の残りと、対象 provider ごとの残り枠の最小値で抑える。これにより、K 件の
   * 応答がすべて同じ provider の job を返しても、返った job は必ず枠の内側で起動できる
   * （起動できない job を抱え込まない）。
   */
  private claimParallelism(eligible: readonly string[]): number {
    const { slots } = this.deps;
    let count = slots.remainingTotal();
    for (const providerId of eligible) {
      count = Math.min(count, slots.remainingFor(providerId));
    }
    return count;
  }

  /** claim した job を起動する。起動できない場合は false を返すだけで保持しない。 */
  private startClaim(claim: ClaimResponse, eligible: readonly string[]): boolean {
    const { adapters, slots } = this.deps;
    const { id, provider_key: providerKey } = claim.job;
    const adapter = adapters.get(providerKey);
    if (!adapter || !eligible.includes(providerKey) || this.active.has(id)) return false;
    if (!slots.tryAcquire(providerKey)) {
      // 枠の受け入れだけが失敗した job はローカルで握り潰さず Worker に返す
      // （飛行中に provider のクールダウンが入ると起こり得る）。非恒久的なコードなので
      // Worker は再試行の処分を取り、lease を後続の claim へ明け渡す。
      this.reportAdmissionFailure(claim);
      return false;
    }

    const job: ActiveJob = {
      claim,
      ownership: { leaseToken: claim.lease_token, generation: claim.attempt_generation },
      leaseUntil: Date.parse(claim.lease_expires_at),
      interrupted: new AbortController(),
      revoked: new AbortController(),
      exited: false,
      heartbeatInFlight: false,
    };
    this.active.set(id, job);
    job.done = this.runJob(job, adapter);
    return true;
  }

  /**
   * 枠の受け入れに失敗した claim を Worker に返す。best-effort で、送信自体が失敗しても
   * 握り潰す（lease の期限切れが従来どおりの保険）。claim 経路を止めないため待たない。
   */
  private reportAdmissionFailure(claim: ClaimResponse): void {
    const body: FailBody = {
      leaseToken: claim.lease_token,
      generation: claim.attempt_generation,
      error_code: "ADAPTER_START_FAILED",
      error_message: "Runner could not admit the job into a slot",
    };
    void this.deps.api.fail(claim.job.id, body).catch((error: unknown) => {
      console.error("Runner admission failure report failed", claim.job.id, error);
    });
  }

  private interrupt(job: ActiveJob, reason: StopReason): void {
    if (job.revoked.signal.aborted) return;
    if (reason === "cancel" && job.reason) return;

    job.reason = reason;
    if (reason !== "cancel") job.revoked.abort();
    job.interrupted.abort();
  }

  // ローカルの lease 期限切れは、取消処理中のジョブには割り込まない（停止報告は
  // lease を過ぎても開始できる必要があるため）。Worker が 409 で所有権を明示的に
  // 否定した場合は、通常の interrupt（ownership_lost）が報告経路を閉じる。
  private expireLease(job: ActiveJob): void {
    if (job.reason === "cancel") return;
    this.interrupt(job, "ownership_lost");
  }

  private armLease(job: ActiveJob): void {
    clearTimeout(job.leaseTimer);
    const remaining = job.leaseUntil - this.now();
    if (!(remaining > 0)) {
      this.expireLease(job);
      return;
    }
    job.leaseTimer = setTimeout(() => {
      this.expireLease(job);
    }, remaining);
    job.leaseTimer.unref();
  }

  private clearExecutionTimers(job: ActiveJob): void {
    clearTimeout(job.leaseTimer);
    clearInterval(job.heartbeatTimer);
  }

  private async heartbeat(job: ActiveJob): Promise<boolean> {
    if (job.reason || job.heartbeatInFlight) return false;

    job.heartbeatInFlight = true;
    try {
      const reply = await abortable(
        this.deps.api.heartbeat(job.claim.job.id, job.ownership),
        job.revoked.signal,
      );
      if (job.revoked.signal.aborted) return false;
      if (reply.kind === "conflict" || this.now() >= job.leaseUntil) {
        this.interrupt(job, "ownership_lost");
        return false;
      }
      if (reply.cancelRequested) {
        this.interrupt(job, "cancel");
        return false;
      }
      if (job.reason || job.exited) return false;

      const renewedUntil = Date.parse(reply.leaseExpiresAt);
      if (!Number.isFinite(renewedUntil) || renewedUntil <= this.now()) {
        this.interrupt(job, "ownership_lost");
        return false;
      }
      job.leaseUntil = renewedUntil;
      this.armLease(job);
      return true;
    } catch (error) {
      if (isAuthError(error)) this.noteAuthFailure();
      if (!job.revoked.signal.aborted && !isAuthError(error) && !isTransient(error)) {
        this.interrupt(job, "local_error");
      }
      return false;
    } finally {
      job.heartbeatInFlight = false;
    }
  }

  private async runJob(job: ActiveJob, adapter: ProviderAdapter): Promise<void> {
    try {
      await this.execute(job, adapter);
    } catch (error) {
      if (!job.interrupted.signal.aborted) {
        console.error("Runner job failed locally", job.claim.job.id, error);
        this.interrupt(job, "local_error");
      }
    } finally {
      this.clearExecutionTimers(job);
      let confirmed = !job.handle || job.exited;
      let watchExit = false;
      try {
        if (!confirmed && job.handle) {
          confirmed = await this.stopExecution(job);
          watchExit = !confirmed;
        }

        if (job.reason === "cancel") await this.reportCancellation(job, confirmed);
      } catch (error) {
        if (!job.revoked.signal.aborted) {
          console.error("Runner cancellation report failed", job.claim.job.id, error);
        }
      } finally {
        if (confirmed) await this.release(job);
        else if (watchExit) this.watchForExit(job);
      }
    }
  }

  private async execute(job: ActiveJob, adapter: ProviderAdapter): Promise<void> {
    const { api, config, slots, children } = this.deps;
    const { id, provider_key: providerKey, message_id: requestMessageId } = job.claim.job;
    // Capture claim-time identity before passing the claim to the adapter.
    const executionSessionId = job.claim.session_plan?.execution_session_id ?? undefined;
    const ownership = job.ownership;
    this.armLease(job);
    if (job.reason) return;

    if (job.leaseUntil - this.now() < minimumStartBudgetMs && !(await this.heartbeat(job))) return;
    if (job.reason) return;

    let started: Awaited<ReturnType<WorkerApi["started"]>>;
    try {
      started = await abortable(api.started(id, job.ownership), job.revoked.signal);
    } catch (error) {
      if (isAuthError(error)) this.noteAuthFailure();
      this.interrupt(job, "ownership_lost");
      return;
    }

    if (started.kind === "conflict") {
      this.interrupt(job, started.reason === "cancel_requested" ? "cancel" : "ownership_lost");
      return;
    }
    if (job.reason) return;

    // started の往復中にも起動予算を消費する。
    if (job.leaseUntil - this.now() < minimumStartBudgetMs && !(await this.heartbeat(job))) return;
    if (job.reason || job.leaseUntil - this.now() < minimumStartBudgetMs) return;

    const liveInterval = job.claim.live_progress_interval_ms;
    const progress = new ProgressPipeline(
      api,
      id,
      job.ownership,
      liveInterval !== undefined
        ? {
            minIntervalMs: liveInterval,
            ...(liveInterval === 900 ? { liveProgress: true } : {}),
          }
        : undefined,
    );
    let handle: ExecutionHandle;
    try {
      handle = adapter.start({
        jobId: id,
        providerId: providerKey,
        claim: job.claim,
        contextFetch: { fetchFullHistory: () => api.fetchFullHistory(id, ownership) },
        onProgress: (event) => progress.push(event),
      });
    } catch (error) {
      progress.discard();
      slots.setCooldown(providerKey, config.providerCooldownMs);
      this.notify({ type: "provider_cooldown", providerId: providerKey });
      this.clearExecutionTimers(job);
      await this.reportFailure(job, {
        kind: "failed",
        errorCode: "ADAPTER_START_FAILED",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    job.handle = handle;
    // 登録中に完了が拒否されても、エラーの処理は登録後の実行経路に集約する。
    void handle.completion.catch(() => undefined);
    job.heartbeatTimer = setInterval(() => void this.heartbeat(job), config.jobHeartbeatIntervalMs);
    job.heartbeatTimer.unref();

    job.childTracking = trackExecutionChild(handle, children, id, started.startedAt);

    let outcome: ExecutionOutcome;
    try {
      outcome = await abortable(handle.completion, job.interrupted.signal);
    } catch (error) {
      progress.discard();
      throw error;
    }
    job.exited = handle.isStopConfirmed?.() ?? true;
    job.outcome = outcome;
    this.clearExecutionTimers(job);
    if (job.reason) {
      progress.discard();
      return;
    }

    if (outcome.kind === "failed") {
      // 失敗時は蓄積したステップを破棄する（保存しない）。
      progress.discard();
      await this.reportFailure(job, outcome);
      return;
    }

    // 完了直前：保持中の最新進捗は送らずに捨て（complete を待たせない）、
    // 蓄積ステップだけを complete に同梱する。
    progress.discard();
    const steps = progress.accumulatedSteps();
    const body = completeBody(
      job,
      outcome,
      config.runtimeEnvId,
      steps.length > 0 ? steps : undefined,
    );
    const reply = await this.retryReport(() => api.complete(id, body), job.interrupted.signal);
    if (reply?.kind === "conflict" && reply.reason === "cancel_requested") {
      this.interrupt(job, "cancel");
    }
    if (reply?.kind === "committed")
      await notifyCommitted(adapter, id, requestMessageId, executionSessionId, reply);
    if (reply?.kind === "budget_exhausted") {
      const report: PendingReport = {
        jobId: id,
        providerKey,
        requestMessageId,
        ...(executionSessionId ? { executionSessionId } : {}),
        ownership,
        body,
        retryAfterSec: reply.retryAfterSec,
        savedAt: new Date(this.now()).toISOString(),
      };
      await this.deferReport(report);
    }
  }

  private async reportFailure(
    job: ActiveJob,
    outcome: Extract<ExecutionOutcome, { kind: "failed" }>,
  ): Promise<void> {
    const limitBreakdown = extractLimitBreakdown(outcome);
    const body: FailBody = {
      ...job.ownership,
      error_code: outcome.errorCode,
      error_message:
        outcome.errorMessage == null
          ? outcome.errorMessage
          : Array.from(outcome.errorMessage).slice(0, 500).join(""),
      session_dirty: outcome.sessionDirty,
      outcome_unknown: outcome.outcomeUnknown,
      ...(limitBreakdown ? { limit_breakdown: limitBreakdown } : {}),
    };
    const reply = await this.retryReport(
      () => this.deps.api.fail(job.claim.job.id, body),
      job.interrupted.signal,
    );
    if (reply?.kind === "conflict" && reply.reason === "cancel_requested") {
      this.interrupt(job, "cancel");
    }
  }

  private async reportCancellation(job: ActiveJob, confirmed: boolean): Promise<void> {
    if (job.revoked.signal.aborted) return;

    // 終了未確認でも outcome_unknown で報告を開始する（枠は保持したまま）。
    // 報告の窓は残り lease を基本とし、開始予算（reportReserveMs）を下限として確保する。
    const remaining = job.leaseUntil - this.now();
    const windowMs = Math.max(remaining, reportReserveMs);
    const deadlineAt = this.now() + windowMs;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), windowMs);
    timer.unref();
    const signal = AbortSignal.any([job.revoked.signal, deadline.signal]);
    try {
      const body: CancelledBody = {
        ...job.ownership,
        partial_content_md:
          job.outcome?.partialContentMd ??
          job.handle?.partialContent() ??
          (job.outcome?.kind === "completed" ? job.outcome.contentMd : null),
        outcome_unknown:
          job.handle?.cancellationOutcomeUnknown?.() ??
          (!confirmed || (job.outcome?.kind === "failed" && job.outcome.outcomeUnknown === true)),
      };
      await this.retryReport(
        () => this.deps.api.cancelled(job.claim.job.id, body),
        signal,
        () => this.now() < deadlineAt,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async retryReport<T>(
    send: () => Promise<T>,
    signal: AbortSignal,
    withinDeadline: () => boolean = () => true,
  ): Promise<T | undefined> {
    const { reportRetryBaseMs, reportRetryMaxMs } = this.deps.config;
    let wait = Math.min(reportRetryBaseMs, reportRetryMaxMs);

    while (!signal.aborted && withinDeadline()) {
      try {
        return await abortable(send(), signal);
      } catch (error) {
        if (signal.aborted) return;
        const authError = isAuthError(error);
        if (authError) this.noteAuthFailure();
        if (!authError && !isTransient(error)) throw error;
        if (!(await this.pause(authError ? authProbeMs : wait, signal))) return;
        wait = Math.min(reportRetryMaxMs, wait * 2);
      }
    }
    return undefined;
  }

  private async stopExecution(job: ActiveJob): Promise<boolean> {
    const handle = job.handle;
    if (!handle) return true;

    const { stopGraceMs, executionConfirmMs } = this.deps.config;
    const remaining = Math.max(0, job.leaseUntil - this.now());
    let grace = Math.min(stopGraceMs, remaining);
    let confirm = executionConfirmMs;
    if (job.reason === "cancel") {
      // 取消時は、停止確認が残り lease を使い切って報告を開始できなくならないよう、
      // 報告の開始予算を先に差し引いた残りを停止に配る（確認枠を猶予より先に確保する）。
      const stopBudget = Math.max(0, remaining - reportReserveMs);
      const confirmAlloc = Math.min(executionConfirmMs, stopBudget);
      grace = Math.min(stopGraceMs, stopBudget - confirmAlloc);
      confirm = confirmAlloc;
    }

    try {
      if ((await handle.stop(grace, confirm)) === "exited") {
        job.exited = true;
        return true;
      }
    } catch (error) {
      console.error("Runner child stop failed", job.claim.job.id, error);
    }

    this.notify({ type: "execution_unconfirmed", jobId: job.claim.job.id });
    return false;
  }

  private watchForExit(job: ActiveJob): void {
    const handle = job.handle;
    if (!handle) return;

    let checking = false;
    const check = async () => {
      if (checking) return;
      checking = true;
      try {
        if ((await handle.stop(0, 0)) === "exited") {
          clearInterval(timer);
          job.exited = true;
          await this.release(job);
          return;
        }
      } catch {
        // 次の確認まで子の記録と枠を保持する。
      }
      checking = false;
    };

    const timer = setInterval(() => void check(), Math.max(1, this.deps.config.executionConfirmMs));
    timer.unref();
    void handle.completion.then(check, check);
  }

  private async release(job: ActiveJob): Promise<void> {
    const { id, provider_key: providerKey } = job.claim.job;
    try {
      // 登録が未完了なら完了を待ってから消す（登録と消し込みの直列化）。
      await job.childTracking?.();
    } catch (error) {
      console.error("Runner child registry cleanup failed", id, error);
    } finally {
      this.active.delete(id);
      this.deps.slots.release(providerKey);
    }
  }

  private async pause(ms: number, signal: AbortSignal): Promise<boolean> {
    try {
      await delay(ms, undefined, { signal });
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    }
  }

  private updatePending(key: string, report?: PendingReport): Promise<void> {
    const { stateDir, tmpDir } = this.deps.config;
    const write = this.pendingWrites.then(async () => {
      const next = new Map(this.pending);
      if (report) next.set(key, report);
      else next.delete(key);

      const file: PendingFile = { version: 1, reports: [...next.values()] };
      await writeJsonAtomic(stateDir, tmpDir, pendingFilename, file);
      this.pending = next;
    });
    this.pendingWrites = write.catch(() => undefined);
    return write;
  }

  private async deferReport(report: PendingReport): Promise<void> {
    const { reportRetryBaseMs, reportRetryMaxMs } = this.deps.config;
    let wait = Math.min(reportRetryBaseMs, reportRetryMaxMs);
    do {
      try {
        await this.updatePending(pendingKey(report), report);
        this.notify({ type: "report_deferred", jobId: report.jobId });
        return;
      } catch (error) {
        console.error("Runner pending report persistence failed", report.jobId, error);
      }

      if (!(await this.pause(wait, this.shutdown.signal))) return;
      wait = Math.min(reportRetryMaxMs, wait * 2);
    } while (!this.shutdown.signal.aborted);
  }

  private async replayPending(): Promise<void> {
    const signal = this.shutdown.signal;
    if (this.replaying || signal.aborted) return;
    this.replaying = true;
    try {
      await Promise.all([...this.pending.values()].map((report) => this.replayReport(report)));
    } finally {
      this.replaying = false;
    }
  }

  private async replayReport(report: PendingReport): Promise<void> {
    const signal = this.shutdown.signal;
    const now = this.now();
    const key = pendingKey(report);
    const backoff = this.pendingBackoff.get(key);
    const due = Date.parse(report.savedAt) + (report.retryAfterSec ?? 0) * 1_000;
    if (signal.aborted || now < due || now < (backoff?.until ?? 0)) return;
    if (this.authFailed && now < this.authProbeAt) return;

    try {
      const reply = await abortable(this.deps.api.complete(report.jobId, report.body), signal);
      if (reply.kind === "conflict" && reply.reason === "cancel_requested") {
        // 保留中に取消が確定していた場合は、通常経路と同じく停止報告へ切り替える。
        // 途中本文には確定済みだった応答本文を使う。切替の送信に失敗したら手掛かりは残す。
        await abortable(
          this.deps.api.cancelled(report.jobId, {
            ...report.ownership,
            partial_content_md: report.body.payload.content_md,
            outcome_unknown: false,
          }),
          signal,
        );
        await this.updatePending(key);
        this.pendingBackoff.delete(key);
        return;
      }
      if (reply.kind === "budget_exhausted") {
        const updated = {
          ...report,
          retryAfterSec: reply.retryAfterSec,
          savedAt: new Date(this.now()).toISOString(),
        };
        // ディスク更新に失敗した場合もプロセス内では Retry-After を守る。
        this.pendingBackoff.set(key, {
          until: this.now() + reply.retryAfterSec * 1_000,
          nextDelay: this.deps.config.reportRetryBaseMs,
        });
        await this.updatePending(key, updated);
      } else {
        if (reply.kind === "committed" && typeof report.providerKey === "string") {
          await notifyCommitted(
            this.deps.adapters.get(report.providerKey),
            report.jobId,
            report.requestMessageId,
            report.executionSessionId,
            reply,
          );
        }
        await this.updatePending(key);
      }
      this.pendingBackoff.delete(key);
    } catch (error) {
      if (signal.aborted) return;
      if (isAuthError(error)) this.noteAuthFailure();
      const { reportRetryBaseMs, reportRetryMaxMs } = this.deps.config;
      const wait = Math.min(reportRetryMaxMs, backoff?.nextDelay ?? reportRetryBaseMs);
      const current = this.pendingBackoff.get(key);
      this.pendingBackoff.set(key, {
        until: Math.max(
          current?.until ?? 0,
          this.now() + (isAuthError(error) ? authProbeMs : wait),
        ),
        nextDelay: Math.min(reportRetryMaxMs, wait * 2),
      });
      if (!isTransient(error) && !isAuthError(error)) {
        console.error("Runner pending report replay failed", report.jobId, error);
      }
    }
  }
}
