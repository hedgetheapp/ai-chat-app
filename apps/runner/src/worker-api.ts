import type { HistoryMessage, RetryPolicy } from "@ai-chat-app/shared";

export type RunnerJob = {
  id: string;
  conversation_id: string;
  message_id: string;
  provider_id: string;
  provider_key: string;
  target_member_id: string;
  job_type: string;
  retry_policy: RetryPolicy;
  effective_model: string | null;
  effective_effort: string | null;
  effective_custom_prompt: string | null;
  effective_config_hash: string;
  turn_seq: number;
};

export type HistoryEntry = Pick<
  HistoryMessage,
  "id" | "turn_seq" | "server_seq" | "sender_type" | "sender_member_id" | "content_md"
>;

export type AuxiliaryRootMessage = {
  id: string;
  sender_type: string;
  sender_member_id: string | null;
  content_md: string;
};

export type AuxiliaryPinnedDocument = {
  id: string;
  title: string;
  content_md: string;
  updated_at: string;
};

export type AuxiliaryCrossReferenceProject = {
  project: {
    id: string;
    name: string;
    description: string;
  };
  tasks: {
    counts_by_status: Record<string, number>;
    items: Array<{
      id: string;
      title: string;
      status: string;
      owner_type: string;
    }>;
  };
  documents: Array<{
    id: string;
    title: string;
    updated_at: string;
    summary?: string;
  }>;
};

export type AuxiliaryContext = {
  root_message?: AuxiliaryRootMessage;
  project_documents?: AuxiliaryPinnedDocument[];
  cross_reference_pack?: AuxiliaryCrossReferenceProject[];
  lessons?: {
    index: Array<{
      id: string;
      revision: number;
      title: string;
      category: string;
      topic: string | null;
      summary: string | null;
    }>;
    auto: Array<{
      id: string;
      revision: number;
      title: string;
      content_md: string;
    }>;
  };
};

export type ClaimCapabilities = {
  pinned_caps_v1?: boolean;
  crossref_v2?: boolean;
  context_fetch_v1?: boolean;
  history_delta_v1?: Record<string, "append" | "empty_only">;
};

export type HistoryTransfer = {
  mode: "delta_verified";
  synced_fingerprint: string;
  synced_through_turn_seq: number;
  synced_through_server_seq: number;
  base_fingerprint: string;
  base_entry_ids: string[];
  delta_entry_count: number;
  full_entry_count: number;
};

export type ClaimResponse = {
  job: RunnerJob;
  lease_token: string;
  attempt_generation: number;
  lease_expires_at: string;
  session_plan: {
    mode: string;
    provider_session_id: string | null;
    execution_session_id: string | null;
    history_transfer?: HistoryTransfer;
  };
  history_transfer_mode?: string;
  confirmed_history: HistoryEntry[];
  auxiliary_context?: AuxiliaryContext;
  live_progress_interval_ms?: number;
};

type ClaimWireResponse = Omit<ClaimResponse, "job" | "session_plan" | "history_transfer_mode"> & {
  session_plan: Omit<ClaimResponse["session_plan"], "history_transfer"> & {
    history_transfer?: unknown;
  };
  history_transfer_mode?: unknown;
  job: Omit<RunnerJob, "provider_key"> & { provider_key?: string };
};

export type Ownership = {
  leaseToken: string;
  generation: number;
};

export type JobContextRequest =
  | { kind: "document"; documentId: string }
  | { kind: "history_full"; cursor?: string };

type ContextIdentity = { job_id: string; attempt_generation: number };
type EntryIdentity = Pick<HistoryEntry, "id" | "turn_seq" | "server_seq">;
type ContextDocument = {
  id: string;
  title: string;
  revision: number;
  claim_revision: number;
  revision_changed: boolean;
  content_md: string;
  content_bytes: number;
};

type ContextFailure = { kind: "failed"; reason: string };
export type JobContextPage =
  | (ContextIdentity & { kind: "document"; document: ContextDocument; error?: never })
  | (ContextIdentity & { kind: "document"; error: "qualification_lost" | "document_too_large" })
  | (ContextIdentity & {
      kind: "history_full";
      entries: HistoryEntry[];
      next_cursor: string | null;
      error?: never;
    })
  | (ContextIdentity & {
      kind: "history_full";
      error: "history_entry_too_large";
      entry: EntryIdentity;
    })
  | ContextFailure;

export type FullHistoryResult =
  | { kind: "ok"; entries: HistoryEntry[] }
  | { kind: "too_large"; entry: EntryIdentity }
  | ContextFailure;

type CommittedSync = {
  resultMessageId: string;
  syncedHistoryFingerprint: string;
  syncedThroughTurnSeq: number;
  syncedThroughServerSeq: number;
};
type Committed = { kind: "committed"; serverSeq: number } & (
  | CommittedSync
  | { [K in keyof CommittedSync]?: never }
);
export type RunnerContextRequest =
  | { kind: "document"; documentId: string }
  | { kind: "history_full"; cursor?: string };

export type RunnerContextResult =
  | { kind: "ok"; body: Record<string, unknown> }
  | { kind: "conflict"; reason: string };

export type SessionOutcome = {
  mode: string;
  provider_session_id: string | null;
  actual_model: string | null;
  adapter_start_form?: "continued" | "resumed" | "fresh";
  adapter_start_reason?: "no_record" | "not_reusable" | "history_mismatch" | "resume_failed";
  usage: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    total_tokens?: number;
    cached_tokens?: number;
  } | null;
};

/** 完了時に同梱する公開ステップ（思考表示）。Worker 側の検証・正規化と形を一致させる。 */
export type PublicStepsPayload = {
  v: 1;
  items: { kind: "thought" | "summary"; text: string }[];
};

export type CompleteBody = Ownership & {
  result_id: string;
  payload_hash: string;
  payload: { content_md: string; public_steps?: PublicStepsPayload };
  session_outcome: SessionOutcome;
  runtime_env_id: string | null;
};

export type ProgressReportBody = {
  seq: number;
  kind: "phase" | "public_summary";
  phase?: string;
  text?: string;
  resend?: boolean;
};

export type ProgressReportResult = {
  accepted: boolean;
  snapshotGeneration: number | null;
  snapshotSeq: number | null;
};

export type LimitBreakdown = {
  history: number;
  auxiliary: number;
  limit: number;
  unit: string;
};

export type FailBody = Ownership & {
  error_code: string;
  error_message?: string | null;
  session_dirty?: boolean;
  outcome_unknown?: boolean;
  limit_breakdown?: LimitBreakdown;
};

export type CancelledBody = Ownership & {
  partial_content_md?: string | null;
  outcome_unknown?: boolean;
};

export type StatusReportBody = {
  runnerId: string;
  hostLabel: string;
  bootId: string;
  wsConnected: boolean;
  activeJobsCount: number;
  providerHealth?: Record<string, unknown>;
};

export class WorkerApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly error: string | undefined,
  ) {
    super(`Worker Runner API returned HTTP ${status}`);
    this.name = "WorkerApiError";
  }
}

export class WorkerApiAuthError extends WorkerApiError {
  constructor(status: number) {
    super(status, undefined);
    this.name = "WorkerApiAuthError";
  }
}

export class WorkerApiServerError extends WorkerApiError {
  constructor(status: number, error: string | undefined) {
    super(status, error);
    this.name = "WorkerApiServerError";
  }
}

// Successful HTTP transport, but no safe job can be handed to the executor.
export class WorkerApiInvalidClaimError extends Error {
  constructor() {
    super("Worker Runner API returned inconsistent claim history");
    this.name = "WorkerApiInvalidClaimError";
  }
}

export class WorkerApiNetworkError extends Error {
  constructor(cause: unknown) {
    super("Worker Runner API network request failed", { cause });
    this.name = "WorkerApiNetworkError";
  }
}

type ApiResponse = {
  status: number;
  headers: Headers;
  body: Record<string, unknown> | null;
};

type Conflict = { kind: "conflict"; reason: string };
type ReportResponse<T> = Conflict | { kind: "ok"; body: T };
type ReportAction = "started" | "heartbeat" | "complete" | "fail" | "cancelled";

const jobsPath = "/api/v1/runner/jobs";

function jobPath(jobId: string, action: ReportAction | "context"): string {
  return `${jobsPath}/${encodeURIComponent(jobId)}/${action}`;
}

function wireOwnership({ leaseToken, generation }: Ownership) {
  return { lease_token: leaseToken, attempt_generation: generation };
}

function conflict(body: ApiResponse["body"]): Conflict {
  return { kind: "conflict", reason: typeof body?.reason === "string" ? body.reason : "unknown" };
}

function unexpectedResponse({ status, body }: ApiResponse): never {
  const error = typeof body?.error === "string" ? body.error : undefined;
  if (status >= 500 && status <= 599) {
    throw new WorkerApiServerError(status, error);
  }
  throw new WorkerApiError(status, error);
}

function successBody<T>(response: ApiResponse): T {
  if (response.status !== 200 || response.body === null) {
    return unexpectedResponse(response);
  }
  return response.body as T;
}

function retryAfterSec({ headers, body }: ApiResponse): number {
  const seconds = body?.retry_after_sec;
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0) {
    return seconds;
  }

  const header = headers.get("Retry-After")?.trim();
  if (header !== undefined && /^\d+$/.test(header)) {
    const headerSeconds = Number(header);
    if (Number.isSafeInteger(headerSeconds)) return headerSeconds;
  }
  return 1;
}

function readPositiveSafeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function readPositiveFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHistoryTransfer(t: unknown): t is HistoryTransfer {
  return (
    isRecord(t) &&
    t.mode === "delta_verified" &&
    typeof t.synced_fingerprint === "string" &&
    t.synced_fingerprint.length > 0 &&
    typeof t.base_fingerprint === "string" &&
    t.base_fingerprint.length > 0 &&
    isSeq(t.synced_through_turn_seq) &&
    isSeq(t.synced_through_server_seq) &&
    Array.isArray(t.base_entry_ids) &&
    t.base_entry_ids.every((id) => typeof id === "string" && id.length > 0) &&
    isSeq(t.delta_entry_count) &&
    isSeq(t.full_entry_count) &&
    t.full_entry_count === t.base_entry_ids.length &&
    t.delta_entry_count <= t.full_entry_count
  );
}

// A delta payload is all-or-nothing: the prior bodies must be the ordered
// suffix of the advertised base IDs, followed by precisely the current turn.
function claimHistoryTransfer(claim: ClaimWireResponse): HistoryTransfer | undefined {
  const mode = claim.history_transfer_mode;
  const plan = claim.session_plan;
  const block = plan?.history_transfer;
  if ((mode === undefined || mode === "full") && block === undefined) return undefined;

  if (
    mode !== "delta_verified" ||
    !isHistoryTransfer(block) ||
    plan?.mode !== "reuse_provider_session" ||
    typeof plan.provider_session_id !== "string" ||
    !plan.provider_session_id ||
    typeof plan.execution_session_id !== "string" ||
    !plan.execution_session_id
  ) {
    throw new WorkerApiInvalidClaimError();
  }
  const history = claim.confirmed_history;
  const current = claim.job?.message_id;
  const ids = block.base_entry_ids;
  const n = block.delta_entry_count;
  if (
    typeof current !== "string" ||
    !current ||
    !Array.isArray(history) ||
    history.length !== n + 1 ||
    !history.every(isHistoryEntry) ||
    history[n]?.id !== current ||
    ids.includes(current) ||
    new Set(ids).size !== ids.length
  ) {
    throw new WorkerApiInvalidClaimError();
  }
  let turn = block.synced_through_turn_seq;
  let seq = block.synced_through_server_seq;
  for (let i = 0; i < n; i++) {
    const entry = history[i]!;
    if (
      entry.id !== ids[ids.length - n + i] ||
      entry.turn_seq < turn ||
      (entry.turn_seq === turn && entry.server_seq <= seq)
    ) {
      throw new WorkerApiInvalidClaimError();
    }
    turn = entry.turn_seq;
    seq = entry.server_seq;
  }
  return block;
}

function isEntryIdentity(v: unknown): v is EntryIdentity {
  return isRecord(v) && typeof v.id === "string" && isSeq(v.turn_seq) && isSeq(v.server_seq);
}

function isHistoryEntry(v: unknown): v is HistoryEntry {
  return (
    isRecord(v) &&
    typeof v.sender_type === "string" &&
    (v.sender_member_id === null || typeof v.sender_member_id === "string") &&
    typeof v.content_md === "string" &&
    isEntryIdentity(v)
  );
}

function isContextDocument(v: unknown, documentId: string): v is ContextDocument {
  return (
    isRecord(v) &&
    v.id === documentId &&
    typeof v.title === "string" &&
    isSeq(v.revision) &&
    isSeq(v.claim_revision) &&
    typeof v.revision_changed === "boolean" &&
    typeof v.content_md === "string" &&
    isSeq(v.content_bytes)
  );
}

function invalidPage(): ContextFailure {
  return { kind: "failed", reason: "invalid_context_page" };
}

function parseContextPage(
  b: ApiResponse["body"],
  jobId: string,
  generation: number,
  req: JobContextRequest,
): JobContextPage {
  if (!b || b.kind !== req.kind || b.job_id !== jobId || b.attempt_generation !== generation) {
    return invalidPage();
  }
  const identity = { job_id: jobId, attempt_generation: generation };
  if (req.kind === "document") {
    if (b.error === "qualification_lost" || b.error === "document_too_large") {
      return { ...identity, kind: "document", error: b.error };
    }
    if (b.error !== undefined || !isContextDocument(b.document, req.documentId))
      return invalidPage();
    return { ...identity, kind: "document", document: b.document };
  }
  if (b.error === "history_entry_too_large") {
    // Only return the three identifying fields; never propagate a partial entry.
    const e = b.entry === undefined ? b : b.entry;
    if (!isEntryIdentity(e) || b.entries !== undefined || b.next_cursor != null)
      return invalidPage();
    return {
      ...identity,
      kind: "history_full",
      error: b.error,
      entry: { id: e.id, turn_seq: e.turn_seq, server_seq: e.server_seq },
    };
  }
  if (b.error !== undefined || !Array.isArray(b.entries) || !b.entries.every(isHistoryEntry)) {
    return invalidPage();
  }
  const next = b.next_cursor;
  if (next !== null && (typeof next !== "string" || next.length === 0 || b.entries.length === 0)) {
    return invalidPage();
  }
  return { ...identity, kind: "history_full", entries: b.entries, next_cursor: next };
}

const defaultTimeoutMs = 30_000;

export class WorkerApi {
  private readonly baseUrl: string;
  private readonly authToken: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: {
    baseUrl: string;
    authToken: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.authToken = options.authToken;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  }

  async reportStatus(body: StatusReportBody): Promise<void> {
    const response = await this.post("/api/v1/runner/heartbeat", {
      runner_id: body.runnerId,
      host_label: body.hostLabel,
      boot_id: body.bootId,
      ws_connected: body.wsConnected,
      active_jobs_count: body.activeJobsCount,
      // undefined のキーは JSON.stringify で落ちるため、無い場合は送られない。
      provider_health_json: body.providerHealth,
    });
    if (response.status !== 200) unexpectedResponse(response);
  }

  async claim(input: {
    runnerId: string;
    runtimeEnvId: string;
    eligibleProviderIds?: string[];
    capabilities?: ClaimCapabilities;
  }): Promise<{ kind: "claimed"; claim: ClaimResponse } | { kind: "none" } | { kind: "conflict" }> {
    const response = await this.post(`${jobsPath}/claim`, {
      runner_id: input.runnerId,
      runtime_env_id: input.runtimeEnvId,
      eligible_provider_ids: input.eligibleProviderIds,
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
    });
    if (response.status === 204) return { kind: "none" };
    if (response.status === 409) return { kind: "conflict" };

    const claim = successBody<ClaimWireResponse>(response);
    const job = claim.job;
    const transfer = claimHistoryTransfer(claim);
    const { history_transfer: _wireTransfer, ...sessionPlan } = claim.session_plan;
    return {
      kind: "claimed",
      claim: {
        job: {
          id: job.id,
          conversation_id: job.conversation_id,
          message_id: job.message_id,
          provider_id: job.provider_id,
          // 旧 Worker のキー未併記時だけ従来どおり行 ID を解決に使う。
          provider_key: job.provider_key === undefined ? job.provider_id : job.provider_key,
          target_member_id: job.target_member_id,
          job_type: job.job_type,
          retry_policy: job.retry_policy,
          effective_model: job.effective_model,
          effective_effort: job.effective_effort,
          effective_custom_prompt: job.effective_custom_prompt,
          effective_config_hash: job.effective_config_hash,
          turn_seq: job.turn_seq,
        },
        lease_token: claim.lease_token,
        attempt_generation: claim.attempt_generation,
        lease_expires_at: claim.lease_expires_at,
        session_plan: transfer ? { ...sessionPlan, history_transfer: transfer } : sessionPlan,
        ...(typeof claim.history_transfer_mode === "string"
          ? { history_transfer_mode: claim.history_transfer_mode }
          : {}),
        confirmed_history: claim.confirmed_history,
        ...(claim.auxiliary_context !== undefined
          ? { auxiliary_context: claim.auxiliary_context }
          : {}),
        ...(readPositiveFiniteNumber(claim.live_progress_interval_ms) !== null
          ? { live_progress_interval_ms: claim.live_progress_interval_ms }
          : {}),
      },
    };
  }

  async fetchJobContext(
    jobId: string,
    ownership: Ownership,
    req: JobContextRequest,
  ): Promise<JobContextPage> {
    try {
      const response = await this.post(jobPath(jobId, "context"), {
        ...wireOwnership(ownership),
        kind: req.kind,
        ...(req.kind === "document" ? { document_id: req.documentId } : { cursor: req.cursor }),
      });
      if (response.status !== 200) return { kind: "failed", reason: `http_${response.status}` };
      return parseContextPage(response.body, jobId, ownership.generation, req);
    } catch (err) {
      return {
        kind: "failed",
        reason: err instanceof WorkerApiError ? `http_${err.status}` : "request_failed",
      };
    }
  }

  async fetchFullHistory(jobId: string, ownership: Ownership): Promise<FullHistoryResult> {
    const entries: HistoryEntry[] = [];
    const seen = new Set<string>();
    let req: JobContextRequest = { kind: "history_full" };
    for (;;) {
      const page = await this.fetchJobContext(jobId, ownership, req);
      if (page.kind === "failed") return page;
      if (page.kind !== "history_full") return invalidPage();
      if (page.error === "history_entry_too_large") return { kind: "too_large", entry: page.entry };
      for (const entry of page.entries) entries.push(entry);
      const next = page.next_cursor;
      if (next === null) return { kind: "ok", entries };
      if (seen.has(next)) return { kind: "failed", reason: "cursor_cycle" };
      seen.add(next);
      req = { kind: "history_full", cursor: next };
    }
  }

  async fetchContext(
    jobId: string,
    ownership: Ownership,
    request: RunnerContextRequest,
    signal?: AbortSignal,
  ): Promise<RunnerContextResult> {
    const response = await this.post(
      `${jobsPath}/${encodeURIComponent(jobId)}/context`,
      {
        ...wireOwnership(ownership),
        ...(request.kind === "document"
          ? { kind: "document", document_id: request.documentId }
          : { kind: "history_full", cursor: request.cursor }),
      },
      signal,
    );
    if (response.status === 409) {
      const reason = response.body?.reason;
      const error = response.body?.error;
      return {
        kind: "conflict",
        reason: typeof reason === "string" ? reason : typeof error === "string" ? error : "unknown",
      };
    }
    const body = successBody<Record<string, unknown>>(response);
    if (body.job_id !== jobId || body.attempt_generation !== ownership.generation) {
      throw new WorkerApiError(200, "context_identity_mismatch");
    }
    return { kind: "ok", body };
  }

  async started(
    jobId: string,
    ownership: Ownership,
  ): Promise<{ kind: "started"; startedAt: string } | Conflict> {
    const result = await this.report<{ started_at: string }>(jobId, "started", ownership);
    if (result.kind === "conflict") return result;
    return { kind: "started", startedAt: result.body.started_at };
  }

  async heartbeat(
    jobId: string,
    ownership: Ownership,
    progress?: string,
  ): Promise<{ kind: "ok"; cancelRequested: boolean; leaseExpiresAt: string } | Conflict> {
    const result = await this.report<{ cancel_requested: boolean; lease_expires_at: string }>(
      jobId,
      "heartbeat",
      ownership,
      { progress },
    );
    if (result.kind === "conflict") return result;
    return {
      kind: "ok",
      cancelRequested: result.body.cancel_requested,
      leaseExpiresAt: result.body.lease_expires_at,
    };
  }

  async complete(
    jobId: string,
    body: CompleteBody,
  ): Promise<Committed | Conflict | { kind: "budget_exhausted"; retryAfterSec: number }> {
    const { leaseToken, generation, ...fields } = body;
    const response = await this.post(jobPath(jobId, "complete"), {
      ...fields,
      ...wireOwnership({ leaseToken, generation }),
    });
    if (response.status === 409) return conflict(response.body);
    if (response.status === 503 && response.body?.error === "budget_exhausted") {
      return { kind: "budget_exhausted", retryAfterSec: retryAfterSec(response) };
    }
    const b = successBody<Record<string, unknown> & { server_seq: number }>(response);
    const committed = { kind: "committed" as const, serverSeq: b.server_seq };
    if (
      typeof b.result_message_id !== "string" ||
      typeof b.synced_history_fingerprint !== "string" ||
      !isSeq(b.synced_through_turn_seq) ||
      !isSeq(b.synced_through_server_seq)
    )
      return committed;
    return {
      ...committed,
      resultMessageId: b.result_message_id,
      syncedHistoryFingerprint: b.synced_history_fingerprint,
      syncedThroughTurnSeq: b.synced_through_turn_seq,
      syncedThroughServerSeq: b.synced_through_server_seq,
    };
  }

  async fail(
    jobId: string,
    body: FailBody,
  ): Promise<{ kind: "recorded"; status: string; retryPending: boolean } | Conflict> {
    const { leaseToken, generation, ...fields } = body;
    const result = await this.report<{ status: string; retry_pending: boolean }>(
      jobId,
      "fail",
      { leaseToken, generation },
      fields,
    );
    if (result.kind === "conflict") return result;
    return {
      kind: "recorded",
      status: result.body.status,
      retryPending: result.body.retry_pending,
    };
  }

  /**
   * 実行中イベントの専用口。Worker は所有権が一致しなければ accepted=false を
   * 200 で返す（競合ではない）。呼び出し側は失敗をジョブ本体へ伝播させない。
   */
  async reportProgress(
    jobId: string,
    ownership: Ownership,
    body: ProgressReportBody,
  ): Promise<ProgressReportResult> {
    const response = await this.post(`${jobsPath}/${encodeURIComponent(jobId)}/progress`, {
      ...wireOwnership(ownership),
      seq: body.seq,
      kind: body.kind,
      ...(body.phase !== undefined ? { phase: body.phase } : {}),
      ...(body.text !== undefined ? { text: body.text } : {}),
      ...(body.resend === true ? { resend: true } : {}),
    });
    if (response.status !== 200) unexpectedResponse(response);
    return {
      accepted: response.body?.accepted === true,
      snapshotGeneration: readPositiveSafeInt(response.body?.snapshot_generation),
      snapshotSeq: readPositiveSafeInt(response.body?.snapshot_seq),
    };
  }

  async cancelled(
    jobId: string,
    body: CancelledBody,
  ): Promise<{ kind: "recorded"; status: string } | Conflict> {
    const { leaseToken, generation, ...fields } = body;
    const result = await this.report<{ status: string }>(
      jobId,
      "cancelled",
      { leaseToken, generation },
      fields,
    );
    if (result.kind === "conflict") return result;
    return { kind: "recorded", status: result.body.status };
  }

  private async report<T>(
    jobId: string,
    action: Exclude<ReportAction, "complete">,
    ownership: Ownership,
    fields?: Record<string, unknown>,
  ): Promise<ReportResponse<T>> {
    const response = await this.post(jobPath(jobId, action), {
      ...fields,
      ...wireOwnership(ownership),
    });
    if (response.status === 409) return conflict(response.body);
    return { kind: "ok", body: successBody<T>(response) };
  }

  private async post(
    path: string,
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ApiResponse> {
    // リクエスト単位の期限を設け、応答が開いたままの接続に呼び出し側が占有され続けないようにする。
    // タイムアウトは通信失敗として扱う（started では従来どおり「起動せず放棄」になる）。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    const onAbort = () => controller.abort(signal?.reason);
    try {
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      const request: RequestInit = {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.authToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(fields),
        signal: controller.signal,
      };

      let response: Response;
      try {
        response = await this.fetchFn(`${this.baseUrl}${path}`, request);
      } catch (cause) {
        throw new WorkerApiNetworkError(cause);
      }

      const { status, headers } = response;
      if (status === 401 || status === 403) throw new WorkerApiAuthError(status);
      if (status === 204) return { status, headers, body: null };

      let raw: string | null;
      try {
        raw = await response.text();
      } catch {
        raw = null;
      }
      if (raw === null) {
        // ステータスを受信済みなら、本文の読み取り失敗だけで一時障害にしない。
        // 特に 409 は理由によらず確定として扱う（heartbeat の停止契約）。
        if (status === 409) return { status, headers, body: null };
        throw new WorkerApiNetworkError(
          new Error(`Response body read failed with status ${status}`),
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      const body =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      return { status, headers, body };
    } finally {
      // 401/403 の早期 throw を含め、すべての経路でタイマーを解除する。
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
    }
  }
}
