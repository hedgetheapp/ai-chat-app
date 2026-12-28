import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { extendHistoryFingerprint, type HistoryFingerprintEntry } from "@ai-chat-app/shared";
import type { ExecutionHandle, ExecutionInput, ExecutionOutcome, ProviderAdapter } from "./adapter";
import {
  CODEX_SANDBOX_MODE,
  CodexExecAdapter,
  type CodexExecAdapterOptions,
} from "./adapter-codex";
import {
  analyzeDeltaHistory,
  analyzeSessionHistory,
  buildChildEnv,
  buildPreparationFailure,
  checkRequiredIncluded,
  DEFAULT_CURRENT_TURN_LIMIT_BYTES,
  DEFAULT_HISTORY_LIMIT_BYTES,
  DEFAULT_STDIN_TRANSPORT_LIMIT_BYTES,
  DEFAULT_TOTAL_BUDGET_BYTES,
  ensurePrivateDirectory as directory,
  evaluatePreSendMeasurements,
  extractTurnInput,
  sha256Hex as hash,
  immediateFailureHandle,
  isExecutableFile,
  isValidSessionRecord,
  mergeAppendedIds,
  asRecord as object,
  readJsonRecordSync as readJson,
  writeJsonRecordSync as saveJson,
  serializeAuxiliaryContext,
  serializeCurrentTurn,
  serializeSelectedDocuments,
  serializeStructuredHistoryWithInclusion,
  type TurnExtraction,
  toNonNegativeInt,
  utf8ByteLength,
  writeReadOnlyFileSync,
} from "./adapter-runtime";
import { readProcStartTicks } from "./state-files";
import type { FullHistoryResult, HistoryEntry, SessionOutcome } from "./worker-api";

type Obj = Record<string, unknown>;
type Turn = Extract<TurnExtraction, { ok: true }>;
type Session = {
  threadId: string;
  conversationId: string;
  memberId: string;
  model: string;
  effort: string | null;
  customPromptHash: string;
  auxiliaryHash?: string;
  creationPriorIds: string[];
  absorbed: {
    messageId: string;
    responseMd: string;
    resultMessageId?: string;
    // Optional only for old records or turns without a bound execution session.
    proof?: { base: string; entries: Omit<HistoryFingerprintEntry, "delivery_status">[] };
    generationJobId?: string;
    generationExecutionSessionId?: string;
  }[];
  syncedFingerprint?: string;
  syncedThroughTurnSeq?: number;
  syncedThroughServerSeq?: number;
  appendedIds: string[];
  createdAtMs: number;
  lastUsedAtMs: number;
  turnCount: number;
  hostGeneration: number;
};

const EMPTY_AUXILIARY_HASH = hash("");

function isSession(value: unknown): value is Session {
  return isValidSessionRecord(value, { idField: "threadId", levelField: "effort" });
}

function reusable(s: Session, promptHash: string): boolean {
  return (
    s.turnCount < 50 &&
    s.turnCount === s.absorbed.length &&
    Date.now() >= s.createdAtMs &&
    Date.now() - s.createdAtMs < 86_400_000 &&
    s.customPromptHash === promptHash
  );
}

type HostIdentity = "same" | "gone" | "unknown";
type ReapOps = {
  probe: (pid: number) => void;
  ticks: (pid: number) => number | null;
  argv: (pid: number) => string;
  signal: (pid: number, signal: NodeJS.Signals) => void;
};
const realReapOps: ReapOps = {
  probe: (pid) => {
    process.kill(pid, 0);
  },
  ticks: readProcStartTicks,
  argv: (pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8"),
  signal: (pid, signal) => {
    process.kill(pid, signal);
  },
};

export async function reapCodexHost(
  path: string,
  binary: string,
  ops = realReapOps,
): Promise<void> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  // JSON破損や項目不正は「なし」ではない。消去・signalより先に停止する。
  const record = object(JSON.parse(raw));
  const pid = record?.pid,
    ticks = record?.procStartTicks;
  if (
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    pid === process.pid ||
    typeof ticks !== "number" ||
    !Number.isSafeInteger(ticks) ||
    ticks < 0 ||
    typeof record?.startedAt !== "string" ||
    !Number.isFinite(Date.parse(record.startedAt))
  ) {
    throw new Error("prior_host_identity_unknown");
  }
  // Compare the recorded executable and exact trailing command, not the new configured path.
  const savedBinary = record?.binaryPath;
  if (
    typeof savedBinary !== "string" ||
    !savedBinary.trim() ||
    typeof record?.binaryVersion !== "string" ||
    !record.binaryVersion.trim()
  ) {
    throw new Error("prior_host_identity_unknown");
  }
  const expectedBinary = savedBinary;
  if (!binary.trim()) throw new Error("prior_host_identity_unknown");
  const inspect = (): HostIdentity => {
    try {
      ops.probe(pid);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown";
    }
    try {
      const before = ops.ticks(pid);
      if (before === null) return "unknown";
      if (before !== ticks) return "unknown";
      const rawArgv = ops.argv(pid);
      if (!rawArgv?.endsWith("\0") || !rawArgv.split("\0")[0]) return "unknown";
      const args = rawArgv.slice(0, -1).split("\0");
      const after = ops.ticks(pid);
      if (after === null) return "unknown";
      if (after !== ticks) return "unknown";
      const pos = args.length - 4;
      if (
        !(pos === 0 || (pos === 1 && args[0] === process.execPath)) ||
        args[pos] !== expectedBinary ||
        args[pos + 1] !== "app-server" ||
        args[pos + 2] !== "--listen" ||
        args[pos + 3] !== "stdio://"
      )
        return "unknown";
      // A literal path change (including an old-format record after an upgrade) alone
      // is never proof that the original job disappeared. No signal in this case.
      return "same";
    } catch {
      return "unknown";
    }
  };
  const missing = (): boolean => {
    const state = inspect();
    if (state === "unknown") throw new Error("prior_host_identity_unknown");
    return state !== "same";
  };
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (missing()) break;
    try {
      ops.signal(pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    const deadline = Date.now() + 3_000;
    while (!missing() && Date.now() < deadline) await delay(25);
  }
  if (!missing()) throw new Error("prior_host_exit_unconfirmed");
  rmSync(path, { force: true });
}

// This adapter is for the verified 0.174.0 protocol only.
const EXPECTED = "0.174.0";
const execFileAsync = promisify(execFile);

function remaining(deadline: number): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new Error("budget_expired");
  return ms;
}
function deferred<T>() {
  let resolve!: (x: T) => void, reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  // A loss or terminal notification may arrive before the turn/start response.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function bounded<T>(value: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("budget_expired")), Math.max(0, ms));
    value.then(
      (x) => {
        clearTimeout(timer);
        resolve(x);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
class RpcError extends Error {
  constructor(readonly code: number) {
    super("rpc_error");
  }
}
type WireListener = { event: (method: string, p: Obj) => void; lost: () => void };
class Host {
  private seq = 0;
  private pending = new Map<number, ReturnType<typeof deferred<Obj>>>();
  private readonly gone = deferred<void>();
  private stopping?: Promise<void>;
  private stopTimedOut = false;
  listener?: WireListener;
  alive = true;
  constructor(
    readonly child: ChildProcessWithoutNullStreams,
    readonly generation: number,
  ) {
    const lost = () => {
      this.disconnect();
      void this.terminate().catch(() => undefined);
    };
    child.once("exit", () => {
      this.gone.resolve();
      lost();
    });
    child.on("error", () => {
      if (child.pid === undefined) this.gone.resolve();
      lost();
    });
    child.stdin.on("error", lost);
    child.stdout.on("error", lost);
    child.stdout.once("end", lost);
    child.stderr.on("error", lost);
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("error", lost);
    lines.on("line", (line) => this.receive(line));
  }
  get exited() {
    return (
      this.child.pid === undefined || this.child.exitCode !== null || this.child.signalCode !== null
    );
  }
  private disconnect() {
    if (!this.alive) return;
    this.alive = false;
    for (const p of this.pending.values()) p.reject(new Error("host_lost"));
    this.pending.clear();
    this.listener?.lost();
  }
  terminate(): Promise<void> {
    // A rejected stop is sticky until this particular child has positive exit evidence.
    if (this.stopping && !(this.stopTimedOut && this.exited)) return this.stopping;
    this.stopTimedOut = false;
    this.disconnect();
    this.stopping = (async () => {
      for (const sig of ["SIGTERM", "SIGKILL"] as const) {
        if (this.exited) return;
        try {
          this.child.kill(sig);
        } catch {
          /* exit, not signal dispatch, is the evidence */
        }
        await bounded(this.gone.promise, 3000).catch(() => undefined);
      }
      if (!this.exited) {
        this.stopTimedOut = true;
        throw new Error("host_exit_unconfirmed");
      }
    })();
    return this.stopping;
  }
  private write(raw: string): void {
    if (!this.alive) throw new Error("host_lost");
    this.child.stdin.write(raw + "\n", (error) => {
      if (error) void this.terminate().catch(() => undefined);
    });
  }
  notify(method: string): void {
    this.write(JSON.stringify({ jsonrpc: "2.0", method }));
  }
  frame(method: string, params: Obj) {
    const id = ++this.seq;
    return { id, raw: JSON.stringify({ jsonrpc: "2.0", id, method, params }) };
  }
  async send(f: { id: number; raw: string }, ms: number): Promise<Obj> {
    if (ms <= 0 || !this.alive) throw new Error("host_lost");
    const d = deferred<Obj>();
    this.pending.set(f.id, d);
    try {
      this.write(f.raw);
      return await bounded(d.promise, ms);
    } finally {
      this.pending.delete(f.id);
    }
  }
  request(method: string, params: Obj, deadline: number) {
    return this.send(this.frame(method, params), Math.min(30_000, remaining(deadline)));
  }
  private receive(line: string): void {
    if (!this.alive) return;
    let msg: Obj | undefined;
    try {
      msg = object(JSON.parse(line));
    } catch {
      return;
    }
    if (!msg || ("jsonrpc" in msg && msg.jsonrpc !== "2.0")) return;
    if (typeof msg.method === "string") {
      if ("id" in msg) {
        // Never log request data, prompt text, or approval arguments.
        console.warn("codex_appserver: unsupported server request");
        try {
          this.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: "not supported" },
            }),
          );
        } catch {
          void this.terminate().catch(() => undefined);
        }
      } else {
        const p = object(msg.params);
        if (p) this.listener?.event(msg.method, p);
      }
      return;
    }
    if (typeof msg.id !== "number") return;
    const slot = this.pending.get(msg.id);
    if (!slot) return;
    this.pending.delete(msg.id);
    const error = object(msg.error),
      result = object(msg.result);
    if ("error" in msg === "result" in msg) slot.reject(new Error("invalid_rpc"));
    else if (
      error &&
      typeof error.code === "number" &&
      Number.isInteger(error.code) &&
      typeof error.message === "string"
    )
      slot.reject(new RpcError(error.code));
    else if (result) slot.resolve(result);
    else slot.reject(new Error("invalid_rpc"));
  }
}
function readUsage(last: unknown): SessionOutcome["usage"] {
  const data = object(last);
  if (!data) return null;
  const out: NonNullable<SessionOutcome["usage"]> = {};
  for (const [k, p] of [
    ["input_tokens", "inputTokens"],
    ["cached_tokens", "cachedInputTokens"],
    ["output_tokens", "outputTokens"],
    ["thinking_tokens", "reasoningOutputTokens"],
    ["total_tokens", "totalTokens"],
  ] as const) {
    const n = toNonNegativeInt(data[p]);
    if (n !== undefined) out[k] = n;
  }
  return Object.keys(out).length ? out : null;
}
type Terminal = "completed" | "failed" | "interrupted";
type TurnError = { message: string; codexErrorInfo?: string };

/** turn/completed の turn.error を { message, codexErrorInfo? } へ正規化する。 */
function readTurnError(value: unknown): TurnError | undefined {
  const raw = object(value);
  if (!raw) return undefined;
  const message = raw.message;
  if (typeof message !== "string") return undefined;
  const info = raw.codexErrorInfo;
  let codexErrorInfo: string | undefined;
  if (typeof info === "string") {
    if (info.trim()) codexErrorInfo = info;
  } else {
    // オブジェクト形式は最初のキーを識別子として採用する（例: httpConnectionFailed）。
    const infoObject = object(info);
    if (infoObject) codexErrorInfo = Object.keys(infoObject)[0];
  }
  return codexErrorInfo ? { message, codexErrorInfo } : { message };
}

// Narrow local view of the optional U4 input contract. This adapter only emits
// provider-published summaries; it cannot create other progress/step kinds.
type PublicProgress = (e: { kind: "public_summary"; text: string; stepKind?: "summary" }) => void;
type SummaryInput = ExecutionInput & {
  onProgress?: PublicProgress;
  contextFetch?: { fetchFullHistory(): Promise<FullHistoryResult> };
};

// U-R3 supplies the committed notification. Message IDs are globally unique;
// limit the lookup to the supplied identity fields and never guess between hits.
type CommittedInfo = {
  jobId: string;
  executionSessionId?: string;
  conversationId?: string;
  memberId?: string;
  targetMemberId?: string;
  providerSessionId?: string | null;
  requestMessageId: string;
  resultMessageId: string;
  syncedThroughTurnSeq: number;
  syncedThroughServerSeq: number;
} & ({ syncedHistoryFingerprint: string } | { syncedFingerprint: string });

class HistoryGate extends Error {
  readonly outcome: Extract<ExecutionOutcome, { kind: "failed" }>;
  constructor(reason: string, dropped?: readonly string[]) {
    super(reason);
    this.outcome = buildPreparationFailure(reason, "SESSION_UNRESUMABLE");
    if (!dropped) return;
    // Preserve the diagnostic discriminant and total count even for large sets.
    const base = JSON.parse(this.outcome.errorMessage!);
    const shown: string[] = [];
    const format = () =>
      JSON.stringify({
        ...base,
        dropped_count: dropped.length,
        dropped_ids: shown,
        omitted_count: dropped.length - shown.length,
      });
    for (const id of dropped) {
      shown.push(id);
      if (format().length > 500) {
        shown.pop();
        break;
      }
    }
    this.outcome.errorMessage = format();
  }
}

function transferFor(input: ExecutionInput) {
  const plan = input.claim.session_plan;
  return plan.mode === "reuse_provider_session" && plan.history_transfer?.mode === "delta_verified"
    ? plan.history_transfer
    : undefined;
}
type SummarySignal =
  | { op: "start" | "end"; turn: string; id: string; parts: string[] }
  | { op: "delta"; turn: string; id: string; index: number; text: string };

function summaryLine(s: string) {
  return s
    .replace(/\*{2,3}|_{2,3}/gu, "")
    .replace(/(^|[\s([「『])[*_](?=\S)/gu, "$1")
    .replace(/(\S)[*_](?=$|[\s.,!?;:)\]。、」』！？])/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

function publicSignal(m: string, p: Obj, item?: Obj): SummarySignal | undefined {
  if (typeof p.turnId !== "string") return;
  if (m === "item/reasoning/summaryTextDelta") {
    const i = p.summaryIndex;
    if (typeof i !== "number" || !Number.isSafeInteger(i) || i < 0) return;
    if (typeof p.itemId !== "string" || !p.itemId || typeof p.delta !== "string" || !p.delta)
      return;
    return { op: "delta", turn: p.turnId, id: p.itemId, index: i, text: p.delta };
  }
  if (item?.type !== "reasoning" || typeof item.id !== "string" || !item.id) return;
  const parts = item.summary;
  if (!Array.isArray(parts) || !parts.every((part): part is string => typeof part === "string"))
    return;
  return { op: m === "item/completed" ? "end" : "start", turn: p.turnId, id: item.id, parts };
}

class ActiveTurn implements WireListener {
  readonly done = deferred<Terminal>();
  private buffered: { m: string; p: Obj }[] = [];
  private bytes = 0;
  // Separate allowance: optional progress must never evict or fail a normal turn.
  private earlyPublic: { at: number; signal: SummarySignal }[] = [];
  private publicBytes = 0;
  private publicMuted = false;
  private readonly sections = new Map<string, Map<number, string>>();
  private readonly endedPublic = new Set<string>();
  readonly itemText = new Map<string, string>();
  readonly finals = new Map<string, string>();
  usage: SessionOutcome["usage"] = null;
  turnId?: string;
  terminal?: Terminal;
  turnError?: TurnError;
  activity = false;
  private interruptSent = false;
  interruptRequested = false;
  constructor(
    readonly threadId: string,
    readonly host: Host,
    private readonly onProgress?: PublicProgress,
  ) {}
  get text() {
    return [...this.itemText.values()].join("\n");
  }
  get final() {
    const items = [...this.finals.values()];
    return items.length ? items[items.length - 1]! : this.text;
  }
  lost() {
    this.done.reject(new Error("host_lost"));
  }
  accept(id: string) {
    this.turnId = id;
    let next = 0;
    for (let i = 0; i <= this.buffered.length; i++) {
      while (next < this.earlyPublic.length && this.earlyPublic[next]!.at === i) {
        this.emitPublic(this.earlyPublic[next++]!.signal);
      }
      const v = this.buffered[i];
      if (v) this.apply(v.m, v.p);
    }
    this.earlyPublic = [];
    this.publicBytes = 0;
    this.buffered = [];
    this.bytes = 0;
    if (this.interruptRequested) this.interrupt();
  }
  interrupt() {
    this.interruptRequested = true;
    if (!this.turnId || this.interruptSent || this.terminal || !this.host.alive) return;
    this.interruptSent = true;
    void this.host
      .request(
        "turn/interrupt",
        { threadId: this.threadId, turnId: this.turnId },
        Date.now() + 3000,
      )
      .catch(() => undefined);
  }
  private emitPublic(signal: SummarySignal) {
    if (!this.onProgress || this.publicMuted || this.terminal || signal.turn !== this.turnId)
      return;
    try {
      if (this.endedPublic.has(signal.id)) return;
      let text: string;
      if (signal.op === "delta") {
        const parts = this.sections.get(signal.id) ?? new Map<number, string>();
        parts.set(signal.index, (parts.get(signal.index) ?? "") + signal.text);
        this.sections.set(signal.id, parts);
        text = summaryLine(
          [...parts.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, v]) => v)
            .join(" "),
        );
      } else if (signal.op === "start") {
        if (!this.sections.has(signal.id))
          this.sections.set(signal.id, new Map(signal.parts.map((v, i) => [i, v] as const)));
        return;
      } else {
        this.sections.delete(signal.id);
        this.endedPublic.add(signal.id);
        // item/completed is authoritative; never save partial deltas as final.
        text = summaryLine(signal.parts.join(" "));
      }
      if (text) {
        const event = { kind: "public_summary" as const, text };
        const ret = this.onProgress(
          signal.op === "end" ? { ...event, stepKind: "summary" } : event,
        );
        void Promise.resolve(ret).catch(() => undefined);
      }
    } catch {
      // Best effort observer. Never log payloads or change the primary outcome.
    }
  }
  event(m: string, p: Obj) {
    if (this.terminal || p.threadId !== this.threadId) return;
    const lifecycle = m === "item/started" || m === "item/completed";
    const item = lifecycle ? object(p.item) : undefined;
    if (m === "item/reasoning/summaryTextDelta" || (lifecycle && item?.type === "reasoning")) {
      if (!this.turnId && lifecycle) this.activity = true; // Preserve pre-reply activity evidence.
      if (!this.onProgress || this.publicMuted) return;
      try {
        const signal = publicSignal(m, p, item);
        if (!signal) return;
        if (this.turnId) {
          this.emitPublic(signal);
        } else {
          const size = utf8ByteLength(JSON.stringify(signal)); // Projected public fields only.
          if (this.earlyPublic.length >= 4096 || this.publicBytes + size > 4 * 1024 * 1024) {
            this.earlyPublic = [];
            this.publicMuted = true;
            return;
          }
          this.publicBytes += size;
          this.earlyPublic.push({ at: this.buffered.length, signal });
        }
      } catch {
        // Malformed optional notification: do not interrupt message/terminal processing.
      }
      return;
    }
    // An early turn envelope may include an items snapshot. Do not retain or
    // stringify it; the core handler only consumes id, status and error.
    if (!this.turnId && (m === "turn/started" || m === "turn/completed")) {
      const t = object(p.turn);
      p = {
        threadId: p.threadId,
        turnId: p.turnId,
        turn: t && { id: t.id, status: t.status, error: t.error },
      };
    }
    if (
      this.terminal ||
      p.threadId !== this.threadId ||
      ![
        "turn/started",
        "turn/completed",
        "item/started",
        "item/completed",
        "item/agentMessage/delta",
        "thread/tokenUsage/updated",
      ].includes(m)
    )
      return;
    if (!this.turnId) {
      this.activity = true;
      this.bytes += utf8ByteLength(JSON.stringify(p));
      if (this.buffered.length >= 4096 || this.bytes > 4 * 1024 * 1024) {
        this.done.reject(new Error("notification_overflow"));
        void this.host.terminate().catch(() => undefined);
        return;
      }
      this.buffered.push({ m, p });
      return;
    }
    this.apply(m, p);
  }
  private apply(m: string, p: Obj) {
    const turn = object(p.turn);
    if (this.terminal || (turn?.id ?? p.turnId) !== this.turnId) return;
    this.activity = true;
    const item = object(p.item);
    if (
      m === "item/agentMessage/delta" &&
      typeof p.itemId === "string" &&
      typeof p.delta === "string"
    )
      this.itemText.set(p.itemId, (this.itemText.get(p.itemId) ?? "") + p.delta);
    if (
      m === "item/completed" &&
      item?.type === "agentMessage" &&
      typeof item.id === "string" &&
      typeof item.text === "string"
    ) {
      this.finals.set(item.id, item.text);
      this.itemText.set(item.id, item.text);
    }
    if (m === "thread/tokenUsage/updated") this.usage = readUsage(object(p.tokenUsage)?.last);
    const status = turn?.status;
    if (
      m === "turn/completed" &&
      (status === "completed" || status === "failed" || status === "interrupted")
    ) {
      if (status !== "completed") {
        const error = readTurnError(turn?.error);
        if (error) this.turnError = error;
      }
      this.terminal = status;
      this.done.resolve(status);
    }
  }
}
type Run = {
  stop: boolean;
  sent: boolean;
  refused: boolean;
  active?: ActiveTurn;
  deadline: number;
};
const AUTH_TURN_ERROR_RE = /refresh token was already used|access token could not be refreshed/i;
const TURN_ERROR_DETAIL_LIMIT = 200;

/**
 * 制御文字と改行を落として 1 行化する。
 * C0 (0x00-0x1F) に加えて DEL と C1 制御文字 (0x7F-0x9F)、および Unicode の
 * 行区切り (U+2028 / U+2029) も除去し、provider 由来のテキストが診断の行を
 * 追加できないようにする。
 */
function singleLine(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      continue;
    }
    out += ch;
  }
  return out;
}

function failed(r: Run, reason: string): ExecutionOutcome {
  if (!r.sent || r.refused)
    return buildPreparationFailure(
      reason,
      r.stop ? "EXECUTION_STOPPED" : "PROVIDER_CONFIG_INVALID",
    );
  const turnError = reason === "failed" ? r.active?.turnError : undefined;
  if (turnError) {
    if (turnError.codexErrorInfo === "unauthorized" || AUTH_TURN_ERROR_RE.test(turnError.message)) {
      return {
        kind: "failed",
        errorCode: "PROVIDER_AUTH_REQUIRED",
        errorMessage: "stage=collect reason=auth_required",
        sessionDirty: true,
        outcomeUnknown: false,
        partialContentMd: r.active?.text || null,
      };
    }
    if (turnError.codexErrorInfo === "usageLimitExceeded") {
      return {
        kind: "failed",
        errorCode: "CLI_RESPONSE_INVALID",
        errorMessage: "stage=collect reason=usage_limit_exceeded",
        sessionDirty: true,
        outcomeUnknown: false,
        partialContentMd: r.active?.text || null,
      };
    }
    const providerError = turnError.codexErrorInfo ? singleLine(turnError.codexErrorInfo) : "none";
    const detail = singleLine(turnError.message).slice(0, TURN_ERROR_DETAIL_LIMIT);
    return {
      kind: "failed",
      errorCode: "CLI_RESPONSE_INVALID",
      errorMessage: `stage=collect reason=failed provider_error=${providerError || "none"} detail=${detail}`,
      sessionDirty: true,
      outcomeUnknown: false,
      partialContentMd: r.active?.text || null,
    };
  }
  return {
    kind: "failed",
    errorCode:
      r.stop && r.active?.terminal !== "failed" && r.active?.terminal !== "completed"
        ? "EXECUTION_STOPPED"
        : reason === "budget_expired"
          ? "CLI_TIMEOUT"
          : "CLI_RESPONSE_INVALID",
    errorMessage: "stage=collect reason=" + reason,
    sessionDirty: true,
    outcomeUnknown: !r.active?.terminal,
    partialContentMd: r.active?.text || null,
  };
}

export class CodexAppServerAdapter implements ProviderAdapter {
  readonly providerId = "codex_exec";
  private readonly fallback: CodexExecAdapter;
  private readonly sessions = new Map<string, Session>();
  private readonly table: string;
  private readonly record: string;
  private readonly root: string;
  private loaded = false;
  private generation = 0;
  private host?: Host;
  private starting?: Promise<Host>;
  private closed = false;
  private busy = false;
  private shutdownPromise?: Promise<void>;
  constructor(
    private readonly options: CodexExecAdapterOptions,
    private readonly reapOps: ReapOps = realReapOps,
  ) {
    this.fallback = new CodexExecAdapter(options);
    this.table = join(options.providerHome, "appserver-sessions.json");
    this.record = join(options.providerHome, "appserver-host.json");
    this.root = join(options.providerHome, "appserver-workspaces");
  }
  private workPath(cid: string, mid: string) {
    // Real IDs are UUIDs. The fallback for local/fixture IDs must remain injective
    // with respect to separators and never interpret path components from a claim.
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    const leaf =
      uuid.test(cid) && uuid.test(mid)
        ? cid + "-" + mid
        : "key-" + hash(JSON.stringify([cid, mid]));
    return join(this.root, leaf);
  }
  private load() {
    if (this.loaded) return;
    const raw = readJson(this.table);
    if (raw?.version === 1) {
      for (const [k, s] of Object.entries(object(raw.sessions) ?? {})) {
        if (isSession(s) && k === JSON.stringify([s.conversationId, s.memberId])) {
          // appendedIds を持たない旧形式のレコードは [] として読み込む。
          this.sessions.set(k, {
            ...s,
            appendedIds: Array.isArray(s.appendedIds) ? s.appendedIds : [],
          });
          this.generation = Math.max(this.generation, s.hostGeneration);
        }
      }
    }
    this.loaded = true;
  }
  private save() {
    saveJson(this.table, { version: 1, sessions: Object.fromEntries(this.sessions) });
  }
  private forget(k: string, s: Session) {
    if (this.sessions.delete(k)) this.save();
    rmSync(this.workPath(s.conversationId, s.memberId), { recursive: true, force: true });
  }
  // One provider slot; pending evidence lives only as long as its detached turn.
  private window?: {
    session: Session;
    job: string;
    request: string;
    pending: Map<string, CommittedInfo[]>;
  };
  private scoped(s: Session, i: CommittedInfo) {
    return (
      (i.conversationId === undefined || i.conversationId === s.conversationId) &&
      (i.memberId === undefined || i.memberId === s.memberId) &&
      (i.targetMemberId === undefined || i.targetMemberId === s.memberId) &&
      (i.providerSessionId == null || i.providerSessionId === s.threadId)
    );
  }
  private lookup(info: CommittedInfo) {
    const matches: { key: string; prev: Session; index: number }[] = [];
    for (const [key, prev] of this.sessions) {
      if (!this.scoped(prev, info)) continue;
      for (const [index, p] of prev.absorbed.entries()) {
        if (p.messageId === info.requestMessageId && p.generationJobId === info.jobId)
          matches.push({ key, prev, index });
      }
    }
    return matches;
  }
  private windowTarget(info: CommittedInfo) {
    const w = this.window;
    return w &&
      this.scoped(w.session, info) &&
      ((info.jobId === w.job && info.requestMessageId === w.request) ||
        w.session.absorbed.some(
          (p) => p.generationJobId === info.jobId && p.messageId === info.requestMessageId,
        ))
      ? w
      : undefined;
  }
  private queue(info: CommittedInfo) {
    const w = this.windowTarget(info);
    if (!w) return;
    const k = JSON.stringify([info.jobId, info.requestMessageId]);
    const bucket = w.pending.get(k) ?? [];
    if (
      bucket.some(
        (i) =>
          i.executionSessionId === info.executionSessionId &&
          i.resultMessageId === info.resultMessageId &&
          i.syncedThroughTurnSeq === info.syncedThroughTurnSeq &&
          i.syncedThroughServerSeq === info.syncedThroughServerSeq &&
          ("syncedHistoryFingerprint" in i ? i.syncedHistoryFingerprint : i.syncedFingerprint) ===
            ("syncedHistoryFingerprint" in info
              ? info.syncedHistoryFingerprint
              : info.syncedFingerprint),
      )
    )
      return;
    if (bucket.length >= 8 || (!w.pending.has(k) && w.pending.size >= 64)) return;
    bucket.push({ ...info });
    w.pending.set(k, bucket);
  }
  async confirmCommitted(info: CommittedInfo): Promise<void> {
    const fp =
      "syncedHistoryFingerprint" in info ? info.syncedHistoryFingerprint : info.syncedFingerprint;
    const turn = info.syncedThroughTurnSeq,
      server = info.syncedThroughServerSeq;
    if (
      typeof info.jobId !== "string" ||
      !info.jobId.trim() ||
      (info.executionSessionId !== undefined &&
        (typeof info.executionSessionId !== "string" || !info.executionSessionId.trim())) ||
      typeof info.requestMessageId !== "string" ||
      !info.requestMessageId.trim() ||
      typeof info.resultMessageId !== "string" ||
      !info.resultMessageId.trim() ||
      typeof fp !== "string" ||
      !fp.trim() ||
      !Number.isSafeInteger(turn) ||
      turn < 0 ||
      !Number.isSafeInteger(server) ||
      server < 0
    )
      return;
    this.load();
    const matches = this.lookup(info);
    if (!matches.length) {
      this.queue(info);
      return;
    }
    if (matches.length !== 1 || this.windowTarget(info)) return;
    let { key, prev, index } = matches[0]!;
    let pair = prev.absorbed[index]!;
    if (pair.generationExecutionSessionId !== info.executionSessionId) return;
    if (info.executionSessionId === undefined) {
      const proof = pair.proof;
      if (
        !proof ||
        typeof proof.base !== "string" ||
        !Array.isArray(proof.entries) ||
        !proof.entries.length ||
        !proof.entries.every(
          (e) =>
            e &&
            typeof e.id === "string" &&
            Number.isSafeInteger(e.turn_seq) &&
            (e.sender_type === "user" || e.sender_type === "ai_member") &&
            (e.sender_member_id === null || typeof e.sender_member_id === "string") &&
            typeof e.content_md === "string",
        )
      )
        return;
      const last = proof.entries.at(-1)!;
      if (last.id !== info.requestMessageId || last.turn_seq !== turn) return;
      const entries: HistoryFingerprintEntry[] = proof.entries.map((e) => ({
        ...e,
        delivery_status: e.sender_type === "user" ? "accepted" : "completed",
      }));
      entries.push({
        id: info.resultMessageId,
        turn_seq: turn,
        sender_type: "ai_member",
        sender_member_id: prev.memberId,
        delivery_status: "completed",
        content_md: pair.responseMd,
      });
      if ((await extendHistoryFingerprint(proof.base, entries)) !== fp) return;
      // Hashing yields: resolve the exact same generation again, never publish
      // the pre-hash snapshot over a later head or resurrect a detached table.
      const current = this.lookup(info);
      if (!current.length) {
        this.queue(info);
        return;
      }
      if (current.length !== 1 || this.windowTarget(info)) return;
      ({ key, prev, index } = current[0]!);
      pair = prev.absorbed[index]!;
      if (pair.proof !== proof || pair.generationExecutionSessionId !== undefined) return;
    }
    if (pair.resultMessageId !== undefined && pair.resultMessageId !== info.resultMessageId) return;
    const pt = prev.syncedThroughTurnSeq,
      ps = prev.syncedThroughServerSeq;
    const empty = pt === undefined && ps === undefined && prev.syncedFingerprint === undefined;
    // A partial head has no comparable point. Do not infer missing coordinates.
    if (!empty && (pt === undefined || ps === undefined || prev.syncedFingerprint === undefined))
      return;
    if (!empty && turn === pt && server === ps && fp !== prev.syncedFingerprint) return;
    const advance =
      empty ||
      (pt !== undefined && ps !== undefined && (turn > pt || (turn === pt && server > ps)));
    if (!advance && pair.resultMessageId !== undefined) return; // No disk write on replay.
    const next: Session = {
      ...prev,
      absorbed:
        pair.resultMessageId !== undefined
          ? prev.absorbed
          : prev.absorbed.map((p, i) =>
              i === index ? { ...p, resultMessageId: info.resultMessageId } : p,
            ),
      ...(advance
        ? { syncedFingerprint: fp, syncedThroughTurnSeq: turn, syncedThroughServerSeq: server }
        : {}),
    };
    this.sessions.set(key, next);
    try {
      this.save();
    } catch (e) {
      this.sessions.set(key, prev);
      throw e;
    }
  }
  shutdown(): Promise<void> {
    this.closed = true;
    this.shutdownPromise ??= (async () => {
      // Join an in-progress launch/reap before inspecting the pidfile again.
      if (this.starting) await this.starting.catch(() => undefined);
      if (this.host) await this.host.terminate();
      await reapCodexHost(this.record, this.options.binaryPath, this.reapOps);
    })().catch((reason: unknown) => {
      // Still closed to new work. A later explicit shutdown may re-check the owner.
      this.shutdownPromise = undefined;
      throw reason;
    });
    return this.shutdownPromise;
  }
  private check(r: Run) {
    if (r.stop || this.closed) throw new Error("cancelled");
    return remaining(r.deadline);
  }
  private ensure(r: Run): Promise<Host> {
    this.check(r);
    if (this.host?.alive) return Promise.resolve(this.host);
    if (this.starting) return this.starting;
    this.starting = this.launch(r).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }
  private async launch(r: Run): Promise<Host> {
    if (this.host) await this.host.terminate();
    await reapCodexHost(this.record, this.options.binaryPath, this.reapOps);
    this.check(r);
    this.load();
    const { binaryPath, providerHome, childPath, locale, envExtras } = this.options;
    const cwd = directory(join(this.options.trialRootDir, "codex-appserver-host"));
    directory(providerHome);
    const env = buildChildEnv({
      providerHome,
      trialTmpDir: directory(join(cwd, "tmp")),
      childPath,
      locale,
      extras: envExtras,
    });
    const { stdout } = await execFileAsync(binaryPath, ["--version"], {
      cwd,
      env,
      encoding: "utf8",
      timeout: Math.min(this.check(r), 3000),
      maxBuffer: 8192,
    });
    // Only verified protocol; do not label the configured version as an observation.
    const version = /^(?:codex-cli|codex)\s+(\d+\.\d+\.\d+)\s*$/.exec(stdout.trim())?.[1];
    if (version !== EXPECTED) throw new Error("binary_version_mismatch");
    this.check(r);
    const child = spawn(binaryPath, ["app-server", "--listen", "stdio://"], {
      cwd,
      env,
      shell: false,
      detached: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const host = new Host(child, ++this.generation);
    this.host = host;
    try {
      const pid = child.pid;
      const ticks = pid === undefined ? null : readProcStartTicks(pid);
      if (!pid || ticks === null) throw new Error("host_unidentified");
      saveJson(this.record, {
        pid,
        procStartTicks: ticks,
        startedAt: new Date().toISOString(),
        binaryPath,
        binaryVersion: version,
      });
      await host.request(
        "initialize",
        { clientInfo: { name: "gijo-runner", title: "Gijo Runner", version: "1.0.0" } },
        r.deadline,
      );
      this.check(r);
      host.notify("initialized");
      return host;
    } catch (e) {
      await host.terminate();
      throw e;
    }
  }
  private async prepare(
    input: SummaryInput,
    initialTurn: Turn,
    model: string,
    r: Run,
    auxiliaryHash: string | undefined,
    serializedAux: string,
  ) {
    let h = await this.ensure(r);
    this.check(r);
    const j = input.claim.job,
      cid = j.conversation_id,
      mid = j.target_member_id;
    const k = JSON.stringify([cid, mid]),
      custom = j.effective_custom_prompt ?? "",
      ph = hash(custom);
    const cwd = this.workPath(cid, mid);
    const params = { cwd, model, sandbox: CODEX_SANDBOX_MODE, approvalPolicy: "never" };
    let s = this.sessions.get(k);
    let freshReason: NonNullable<SessionOutcome["adapter_start_reason"]> = "no_record";
    let reuseForm: "continued" | "resumed" = "continued";
    const transfer = transferFor(input);
    let t = initialTurn;
    let fullEntries: HistoryEntry[] | undefined;
    const needFull = async () => {
      if (!transfer || fullEntries !== undefined) return;
      if (!input.contextFetch) throw new HistoryGate("history_full_unavailable");
      let fetched: FullHistoryResult;
      try {
        const ms = this.check(r);
        fetched = await bounded(input.contextFetch.fetchFullHistory(), ms);
      } catch {
        this.check(r);
        throw new HistoryGate("history_full_failed");
      }
      this.check(r);
      if (fetched.kind !== "ok") throw new HistoryGate("history_full_" + fetched.kind);
      const ids = transfer.base_entry_ids;
      const entries = fetched.entries;
      if (
        entries.length !== ids.length + 1 ||
        entries[ids.length]?.id !== j.message_id ||
        ids.some((id, i) => entries[i]?.id !== id || id === j.message_id) ||
        new Set(ids).size !== ids.length
      )
        throw new HistoryGate("history_full_identity_mismatch");
      const fullInput = { ...input, claim: { ...input.claim, confirmed_history: entries } };
      const turn = extractTurnInput(fullInput.claim);
      if (!turn.ok) throw new HistoryGate("history_full_current_turn_missing");
      fullEntries = entries; // Only this attempt's successful, complete response.
      t = turn;
    };
    // In delta trials a failed recovery/gate is not evidence that the old
    // session is dirty. Keep its disk and in-memory records until dispatch.
    const abandonReuse = (reason: NonNullable<SessionOutcome["adapter_start_reason"]>) => {
      freshReason = reason;
      if (s && !transfer) this.forget(k, s);
      s = undefined;
    };
    let delta: HistoryEntry[] = [];
    let required: string[] | undefined;
    let appendableIds: Set<string> | undefined;
    let baseOrder: string[] | undefined;
    if (
      s &&
      s.model === model &&
      reusable(s, ph) &&
      (!transfer || s.threadId === input.claim.session_plan.provider_session_id)
    ) {
      const state = {
        creationPriorIds: s.creationPriorIds,
        absorbed: s.absorbed,
        appendedIds: s.appendedIds,
        memberId: mid,
      };
      if (
        transfer &&
        s.syncedFingerprint !== undefined &&
        s.syncedFingerprint === transfer.synced_fingerprint
      ) {
        const walk = analyzeDeltaHistory({ ...state, baseEntryIds: transfer.base_entry_ids });
        const entries = new Map(initialTurn.priorHistory.map((e) => [e.id, e] as const));
        if (walk.ok && walk.unsentIds.every((id) => entries.has(id))) {
          required = walk.unsentIds;
          delta = required.map((id) => entries.get(id)!);
          baseOrder = transfer.base_entry_ids;
        }
      }
      if (required === undefined) {
        await needFull();
        const full = analyzeSessionHistory(state, t.priorHistory);
        if (!full.ok) abandonReuse("history_mismatch");
        else {
          delta = full.delta;
          if (transfer) {
            appendableIds = new Set(delta.map((e) => e.id));
            required = [
              ...new Set([...appendableIds, ...initialTurn.priorHistory.map((e) => e.id)]),
            ];
            const wanted = new Set(required);
            delta = t.priorHistory.filter((e) => wanted.has(e.id));
          }
        }
      }
    } else if (s) abandonReuse("not_reusable");
    if (
      s &&
      auxiliaryHash === EMPTY_AUXILIARY_HASH &&
      s.auxiliaryHash !== undefined &&
      s.auxiliaryHash !== EMPTY_AUXILIARY_HASH
    )
      abandonReuse("not_reusable");

    // Gate the actual serialization, not a separate approximation. In fresh mode
    // do this before thread/start. The exact same sections are framed in run().
    const project = (fresh: boolean) => {
      const historyLimitBytes = this.options.limits?.historyBytes ?? DEFAULT_HISTORY_LIMIT_BYTES;
      const normalize = (v: string) => v.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
      const sendAux = fresh || (auxiliaryHash !== undefined && auxiliaryHash !== s?.auxiliaryHash);
      const aux = sendAux ? normalize(serializedAux) : "";
      const auxiliaryBytes = utf8ByteLength(aux);
      const historySerialization = serializeStructuredHistoryWithInclusion(
        fresh ? t.priorHistory : delta,
        Math.max(0, historyLimitBytes - auxiliaryBytes),
      );
      const current = normalize(serializeCurrentTurn(t.currentTurn));
      if (transfer) {
        const must = fresh ? fullEntries?.map((e) => e.id) : required;
        if (!must) throw new HistoryGate("history_full_unavailable");
        const included = historySerialization.included.map((e) => e.id);
        if (fresh && current) included.push(t.currentTurn.id);
        const check = checkRequiredIncluded(must, included);
        if (!check.ok) throw new HistoryGate("required_history_dropped", check.droppedIds);
      }
      const history = normalize(historySerialization.text);
      const docs = fresh ? normalize(serializeSelectedDocuments(this.options.documents ?? [])) : "";
      const prompt = [history, aux, docs, current].filter(Boolean).join("\n\n");
      return { historyLimitBytes, historySerialization, history, current, auxiliaryBytes, prompt };
    };
    if (s && s.hostGeneration !== h.generation) {
      let resumed: Obj | undefined;
      const resumeDeadline = Date.now() + Math.max(1, Math.floor(this.check(r) / 2));
      try {
        resumed = await h.request(
          "thread/resume",
          { ...params, threadId: s.threadId },
          resumeDeadline,
        );
      } catch {
        abandonReuse("resume_failed");
        // A resume contains no user turn. A dead host can be replaced before
        // fresh start; no new turn is ever sent as recovery for turn/start.
        this.check(r);
        h = await this.ensure(r);
      }
      if (s && resumed) {
        if (resumed.model !== model || object(resumed.thread)?.id !== s.threadId) {
          if (!transfer) {
            this.forget(k, s);
            throw new Error("resume_identity_mismatch");
          }
          abandonReuse("resume_failed");
        } else {
          // Resume does not publish metadata before the generation passes its gates.
          s = { ...s, hostGeneration: h.generation };
          reuseForm = "resumed";
        }
      }
    }
    this.check(r);
    if (s)
      return {
        s,
        k,
        h,
        delta,
        t,
        baseOrder,
        appendableIds,
        sections: project(false),
        start: { adapter_start_form: reuseForm },
      };
    await needFull();
    this.check(r);
    const sections = project(true);
    // No surviving table entry grants reuse. Clean only this key's private cwd.
    rmSync(cwd, { recursive: true, force: true });
    directory(cwd);
    try {
      if (custom.trim()) writeReadOnlyFileSync(join(cwd, "AGENTS.md"), custom);
      const a = await h.request(
        "thread/start",
        { ...params, config: { model_reasoning_summary: "detailed" } },
        r.deadline,
      );
      const id = object(a.thread)?.id;
      if (a.model !== model) throw new Error("model_mismatch");
      if (typeof id !== "string" || !id.trim()) throw new Error("thread_missing");
      const now = Date.now();
      const session: Session = {
        threadId: id,
        conversationId: cid,
        memberId: mid,
        model: a.model,
        effort: j.effective_effort?.trim() || null,
        customPromptHash: ph,
        creationPriorIds: t.priorHistory.map((x) => x.id),
        absorbed: [],
        appendedIds: [],
        createdAtMs: now,
        lastUsedAtMs: now,
        turnCount: 0,
        hostGeneration: h.generation,
      };
      return {
        s: session,
        k,
        h,
        delta: [],
        t,
        baseOrder: undefined,
        appendableIds: undefined,
        sections,
        start: { adapter_start_form: "fresh" as const, adapter_start_reason: freshReason },
      };
    } catch (e) {
      rmSync(cwd, { recursive: true, force: true });
      throw e;
    }
  }
  private async run(
    input: SummaryInput,
    initialTurn: Turn,
    model: string,
    r: Run,
  ): Promise<ExecutionOutcome> {
    let prep: Awaited<ReturnType<CodexAppServerAdapter["prepare"]>> | undefined,
      keep = false;
    try {
      const auxField = input.claim.auxiliary_context;
      const serializedAux = serializeAuxiliaryContext(auxField);
      const auxiliaryHash = auxField === undefined ? undefined : hash(serializedAux);
      prep = await this.prepare(input, initialTurn, model, r, auxiliaryHash, serializedAux);
      const { s, h, k, delta, t, start, sections, baseOrder, appendableIds } = prep;
      const fresh = start.adapter_start_form === "fresh";
      this.check(r);
      const l = this.options.limits;
      const { historyLimitBytes, historySerialization, history, current, auxiliaryBytes, prompt } =
        sections;
      const effort = input.claim.job.effective_effort?.trim();
      const f = h.frame("turn/start", {
        threadId: s.threadId,
        input: [{ type: "text", text: prompt }],
        summary: "detailed",
        ...(effort ? { effort } : {}),
      });
      const measured = evaluatePreSendMeasurements({
        historyBytes: utf8ByteLength(history),
        auxiliaryBytes,
        checkHistory: (fresh && t.priorHistory.length > 0) || (!fresh && delta.length > 0),
        historyLimitBytes,
        currentTurnBytes: utf8ByteLength(current),
        currentTurnLimitBytes: l?.currentTurnBytes ?? DEFAULT_CURRENT_TURN_LIMIT_BYTES,
        totalBudgetBytes: utf8ByteLength(prompt),
        totalBudgetLimitBytes: l?.totalBudgetBytes ?? DEFAULT_TOTAL_BUDGET_BYTES,
        transportBytes: utf8ByteLength(f.raw) + 1,
        transportLimitBytes: l?.transportBytes ?? DEFAULT_STDIN_TRANSPORT_LIMIT_BYTES,
      });
      if (!measured.ok) {
        keep = !!transferFor(input) || !fresh;
        return measured.outcome;
      }
      // Invalidate on disk BEFORE sending; never resume a thread containing an
      // unconfirmed turn, including after a hard runner restart.
      const ms = this.check(r);
      if (!h.alive) throw new Error("host_lost");
      // Preparation can await a full-history fetch or thread/resume. Preserve any
      // commit delivered during those waits, before removing the reuse record.
      const latest = this.sessions.get(k);
      if (!fresh && latest && latest !== s && latest.threadId === s.threadId) {
        s.absorbed = latest.absorbed;
        s.syncedFingerprint = latest.syncedFingerprint;
        s.syncedThroughTurnSeq = latest.syncedThroughTurnSeq;
        s.syncedThroughServerSeq = latest.syncedThroughServerSeq;
      }
      const cutTurn = s.syncedThroughTurnSeq,
        cutServer = s.syncedThroughServerSeq;
      const proof = {
        base: s.syncedFingerprint ?? "",
        entries: input.claim.confirmed_history
          .filter(
            (e) =>
              cutTurn === undefined ||
              cutServer === undefined ||
              e.turn_seq > cutTurn ||
              (e.turn_seq === cutTurn && e.server_seq > cutServer),
          )
          .map(({ id, turn_seq, sender_type, sender_member_id, content_md }) => ({
            id,
            turn_seq,
            sender_type,
            sender_member_id,
            content_md,
          })),
      };
      this.window = {
        session: s,
        job: input.jobId,
        request: input.claim.job.message_id,
        pending: new Map(),
      };
      if (this.sessions.delete(k)) this.save();
      const active = new ActiveTurn(s.threadId, h, input.onProgress);
      r.active = active;
      h.listener = active;
      r.sent = true;
      let reply: Obj;
      try {
        reply = await h.send(f, ms);
      } catch (e) {
        if (e instanceof RpcError && e.code === -32601 && !active.activity) r.refused = true;
        throw e;
      }
      const tid = object(reply.turn)?.id;
      if (typeof tid !== "string" || !tid.trim()) throw new Error("turn_identity_unknown");
      active.accept(tid);
      if (r.stop) active.interrupt();
      let terminal: Terminal;
      try {
        terminal = active.terminal ?? (await bounded(active.done.promise, remaining(r.deadline)));
      } catch (e) {
        if (!active.terminal && Date.now() >= r.deadline && h.alive) {
          active.interrupt();
          const late = await bounded(active.done.promise, 1000).catch(() => undefined);
          // An automatic deadline interrupt still reports CLI_TIMEOUT. With an explicit
          // cancellation, a matching natural terminal is authoritative even in this grace.
          if (!r.stop || !late) return failed(r, "budget_expired");
          terminal = late;
        } else {
          throw e;
        }
      }
      if (terminal !== "completed")
        return failed(r, terminal === "interrupted" && r.stop ? "cancelled" : terminal);
      const final = active.final;
      if (!final.trim()) return failed(r, "empty_response");
      const { jobId } = input,
        executionSessionId = input.claim.session_plan.execution_session_id;
      s.absorbed.push({
        messageId: input.claim.job.message_id,
        responseMd: final,
        ...(typeof jobId === "string" &&
        jobId.trim() &&
        jobId === input.claim.job.id &&
        (executionSessionId == null ||
          (typeof executionSessionId === "string" && executionSessionId.trim()))
          ? {
              generationJobId: jobId,
              proof,
              ...(executionSessionId ? { generationExecutionSessionId: executionSessionId } : {}),
            }
          : {}),
      });
      // 実際に直列化して送信した entry のみを記録する。上限で落とされた entry は
      // 未送信なので、作成時履歴にも追記済みにも入れず次ターンで差分として再送する。
      if (fresh) {
        s.creationPriorIds = historySerialization.included.map((entry) => entry.id);
      } else {
        // 追記済み id は送信順ではなく正本の履歴順で記録する（順序の食い違いで
        // 次ターンの再利用が不要に落ちるのを防ぐ）。
        const added = appendableIds
          ? historySerialization.included.filter((e) => appendableIds.has(e.id))
          : historySerialization.included;
        if (baseOrder) {
          // A compact claim can omit old appended IDs. Order by the entire base.
          const wanted = new Set([...s.appendedIds, ...added.map((e) => e.id)]);
          s.appendedIds = baseOrder.filter((id) => wanted.has(id));
        } else {
          s.appendedIds = mergeAppendedIds(s.appendedIds, added, t.priorHistory);
        }
      }
      if (auxiliaryHash !== undefined) s.auxiliaryHash = auxiliaryHash;
      s.turnCount++;
      s.lastUsedAtMs = Date.now();
      const pending = this.window.pending;
      this.window = undefined;
      this.sessions.set(k, s);
      try {
        this.save();
        keep = true;
      } catch {
        this.sessions.delete(k);
      }
      if (keep) {
        for (const bucket of pending.values())
          for (const info of bucket) {
            try {
              await this.confirmCommitted(info);
            } catch {
              /* commit observation is isolated */
            }
          }
      }
      return {
        kind: "completed",
        contentMd: final,
        partialContentMd: final,
        sessionOutcome: {
          provider_session_id: s.threadId,
          actual_model: s.model,
          mode: !fresh
            ? "reuse_provider_session"
            : t.priorHistory.length
              ? "fresh_with_history"
              : "fresh_initial",
          ...start,
          usage: active.usage,
        },
      };
    } catch (e) {
      if (e instanceof HistoryGate && !r.stop) return e.outcome;
      const reason =
        e instanceof Error &&
        /^(?:budget_expired|binary_version_mismatch|model_mismatch|resume_identity_mismatch|prior_host_identity_unknown|prior_host_exit_unconfirmed|host_exit_unconfirmed|cancelled|rpc_error|host_lost|turn_identity_unknown|invalid_rpc|thread_missing|host_unidentified)$/.test(
          e.message,
        )
          ? e.message
          : "adapter_failure";
      return failed(r, r.stop ? "cancelled" : reason);
    } finally {
      this.window = undefined;
      if (prep) {
        const { h, k, s } = prep;
        h.listener = undefined;
        if (r.sent && !r.refused && !r.active?.terminal) await h.terminate().catch(() => undefined);
        if (!keep && (r.sent || !transferFor(input))) {
          try {
            this.forget(k, s);
          } catch {
            /* Never replay a confirmed output due to local cleanup. */
          }
        }
      }
    }
  }
  start(input: SummaryInput): ExecutionHandle {
    if (this.closed) return immediateFailureHandle(buildPreparationFailure("runner_stopped"));
    if (input.claim.job.job_type !== "chat_reply") return this.fallback.start(input);
    const t = extractTurnInput(input.claim);
    if (!t.ok) return immediateFailureHandle(t.outcome);
    const model = input.claim.job.effective_model?.trim();
    if (!model) return immediateFailureHandle(buildPreparationFailure("effective_model_missing"));
    if (!isExecutableFile(this.options.binaryPath))
      return immediateFailureHandle(buildPreparationFailure("binary_not_found"));
    if (this.busy) return immediateFailureHandle(buildPreparationFailure("slot_busy"));
    this.busy = true;
    const r: Run = {
      stop: false,
      sent: false,
      refused: false,
      deadline: Date.now() + this.options.timeoutMs,
    };
    const completion = this.run(input, t, model, r).finally(() => {
      this.busy = false;
    });
    // Any terminal lets the executor release the slot. run() determines the outcome.
    const confirmed = () => !r.sent || r.refused || r.active?.terminal !== undefined;
    return {
      completion,
      partialContent: () => r.active?.text || null,
      isStopConfirmed: confirmed,
      cancellationOutcomeUnknown: () => r.sent && !r.refused && !r.active?.terminal,
      async stop(graceMs, confirmMs) {
        r.stop = true;
        r.active?.interrupt();
        if (confirmed()) return "exited";
        await bounded(completion, graceMs).catch(() => undefined);
        if (confirmed()) return "exited";
        if (r.active) await bounded(r.active.host.terminate(), confirmMs).catch(() => undefined);
        return confirmed() ? "exited" : "unconfirmed";
      },
    };
  }
}
