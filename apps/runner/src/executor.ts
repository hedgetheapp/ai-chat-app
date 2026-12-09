import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExecutionHandle, ExecutionOutcome, ProviderAdapter } from "./adapter";
import { type ChildrenRegistry, reapOrphans } from "./children";
import type { RunnerConfig } from "./config";
import type { SlotManager } from "./slots";
import { readProcStartTicks, writeJsonAtomic } from "./state-files";
import {
  type CancelledBody,
  type ClaimResponse,
  type CompleteBody,
  type FailBody,
  type Ownership,
  type WorkerApi,
  WorkerApiError,
  WorkerApiNetworkError,
} from "./worker-api";

export type OpsEvent =
  | { type: "auth_failed" }
  | { type: "auth_recovered" }
  | { type: "execution_unconfirmed"; jobId: string }
  | { type: "report_deferred"; jobId: string }
  | { type: "provider_cooldown"; providerId: string };

export type ExecutorDeps = {
  api: WorkerApi;
  adapters: Map<string, ProviderAdapter>;
  slots: SlotManager;
  config: RunnerConfig;
  children: ChildrenRegistry;
  notify?: (event: OpsEvent) => void;
  now?: () => number;
};

type PendingReport = {
  jobId: string;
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
  registeredPid?: number;
  exited: boolean;
  outcome?: ExecutionOutcome;
  leaseTimer?: NodeJS.Timeout;
  heartbeatTimer?: NodeJS.Timeout;
  heartbeatInFlight: boolean;
  done?: Promise<void>;
};

const pendingFilename = "runner.pending-reports.json";
const pendingIntervalMs = 5_000;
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

function pendingKey(report: PendingReport): string {
  return report.body.result_id;
}

function completeBody(
  job: ActiveJob,
  outcome: Extract<ExecutionOutcome, { kind: "completed" }>,
  runtimeEnvId: string,
): CompleteBody {
  const session = outcome.sessionOutcome;
  const usage = session.usage;
  // Worker の readSessionOutcome が構築するキー順序に揃える。
  const sessionOutcome = {
    mode: session.mode.trim(),
    provider_session_id: session.provider_session_id,
    actual_model: session.actual_model,
    usage:
      usage == null
        ? usage
        : {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            thinking_tokens: usage.thinking_tokens,
            total_tokens: usage.total_tokens,
          },
  };
  const content = outcome.contentMd;
  const payloadHash = createHash("sha256")
    .update(
      JSON.stringify({
        content_md: content,
        runtime_env_id: runtimeEnvId,
        session_outcome: sessionOutcome,
      }),
    )
    .digest("hex");

  return {
    ...job.ownership,
    result_id: `${job.claim.job.id}:${job.ownership.generation}`,
    payload_hash: payloadHash,
    payload: { content_md: content },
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
    await reapOrphans(this.deps.children);
    if (this.shutdown.signal.aborted) return;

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
    if (this.authFailed) return;
    this.authFailed = true;
    this.authProbeAt = this.now() + authProbeMs;
    this.notify({ type: "auth_failed" });
  }

  private canClaim(): boolean {
    const now = this.now();
    return (
      this.ready &&
      !this.shutdown.signal.aborted &&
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
      if (probing) this.authProbeAt = this.now() + authProbeMs;
      this.lastClaimAt = new Date(this.now()).toISOString();
      let response: Awaited<ReturnType<WorkerApi["claim"]>>;
      try {
        response = await abortable(
          api.claim({
            runnerId: config.runnerId,
            runtimeEnvId: config.runtimeEnvId,
            eligibleProviderIds: eligible,
          }),
          this.shutdown.signal,
        );
      } catch (error) {
        if (this.shutdown.signal.aborted) return;
        if (isAuthError(error)) {
          this.noteAuthFailure();
        } else if (isTransient(error)) {
          this.claimUntil = this.now() + this.claimBackoff;
          this.claimBackoff = Math.min(claimBackoffMaxMs, this.claimBackoff * 2);
        } else {
          throw error;
        }
        return;
      }

      if (this.shutdown.signal.aborted) return;
      if (response.kind === "conflict") {
        if (probing || retryingConflict) {
          this.claimRequested = false;
          return;
        }
        retryingConflict = true;
        await delay(claimConflictDelayMs, undefined, { signal: this.shutdown.signal });
        continue;
      }

      this.claimBackoff = claimBackoffBaseMs;
      this.claimUntil = 0;
      if (this.authFailed) {
        this.authFailed = false;
        this.authProbeAt = 0;
        this.notify({ type: "auth_recovered" });
      }
      if (response.kind === "none") return;

      retryingConflict = false;
      const claim = response.claim;
      const { id, provider_id: providerId } = claim.job;
      const adapter = adapters.get(providerId);
      if (this.shutdown.signal.aborted) return;
      if (!adapter || !eligible.includes(providerId) || this.active.has(id)) return;
      if (!slots.tryAcquire(providerId)) return;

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
    }
  }

  private interrupt(job: ActiveJob, reason: StopReason): void {
    if (job.revoked.signal.aborted) return;
    if (reason === "cancel" && job.reason) return;

    job.reason = reason;
    if (reason !== "cancel") job.revoked.abort();
    job.interrupted.abort();
  }

  private armLease(job: ActiveJob): void {
    clearTimeout(job.leaseTimer);
    const remaining = job.leaseUntil - this.now();
    if (!(remaining > 0)) {
      this.interrupt(job, "ownership_lost");
      return;
    }
    job.leaseTimer = setTimeout(() => {
      this.interrupt(job, "ownership_lost");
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
    const { id, provider_id: providerId } = job.claim.job;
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

    let handle: ExecutionHandle;
    try {
      handle = adapter.start({ jobId: id, providerId, claim: job.claim });
    } catch (error) {
      slots.setCooldown(providerId, config.providerCooldownMs);
      this.notify({ type: "provider_cooldown", providerId });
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

    if (handle.pid !== undefined) {
      await children.register({
        pid: handle.pid,
        pgid: handle.pgid ?? 0,
        proc_start_ticks: readProcStartTicks(handle.pid),
        job_id: id,
        started_at: started.startedAt,
      });
      job.registeredPid = handle.pid;
    }

    const outcome = await abortable(handle.completion, job.interrupted.signal);
    job.exited = true;
    job.outcome = outcome;
    this.clearExecutionTimers(job);
    if (job.reason) return;

    if (outcome.kind === "failed") {
      await this.reportFailure(job, outcome);
      return;
    }

    const body = completeBody(job, outcome, config.runtimeEnvId);
    const reply = await this.retryReport(() => api.complete(id, body), job.interrupted.signal);
    if (reply?.kind === "conflict" && reply.reason === "cancel_requested") {
      this.interrupt(job, "cancel");
    }
    if (reply?.kind === "budget_exhausted") {
      const report: PendingReport = {
        jobId: id,
        ownership: job.ownership,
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
    const body: FailBody = {
      ...job.ownership,
      error_code: outcome.errorCode,
      error_message:
        outcome.errorMessage == null
          ? outcome.errorMessage
          : Array.from(outcome.errorMessage).slice(0, 500).join(""),
      session_dirty: outcome.sessionDirty,
      outcome_unknown: outcome.outcomeUnknown,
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
    const remaining = job.leaseUntil - this.now();
    if (!(remaining > 0) || job.revoked.signal.aborted) return;

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), remaining);
    const signal = AbortSignal.any([job.revoked.signal, deadline.signal]);
    try {
      const body: CancelledBody = {
        ...job.ownership,
        partial_content_md:
          job.outcome?.partialContentMd ??
          job.handle?.partialContent() ??
          (job.outcome?.kind === "completed" ? job.outcome.contentMd : null),
        outcome_unknown:
          !confirmed || (job.outcome?.kind === "failed" && job.outcome.outcomeUnknown === true),
      };
      await this.retryReport(
        () => this.deps.api.cancelled(job.claim.job.id, body),
        signal,
        () => this.now() < job.leaseUntil,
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
    const grace =
      job.reason === "cancel"
        ? Math.min(stopGraceMs, Math.max(0, remaining - executionConfirmMs))
        : Math.min(stopGraceMs, remaining);
    const confirm =
      job.reason === "cancel" ? Math.min(executionConfirmMs, remaining) : executionConfirmMs;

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
    const { id, provider_id: providerId } = job.claim.job;
    try {
      if (job.registeredPid !== undefined) {
        await this.deps.children.unregister(job.registeredPid);
      }
    } catch (error) {
      console.error("Runner child registry cleanup failed", id, error);
    } finally {
      this.active.delete(id);
      this.deps.slots.release(providerId);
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
