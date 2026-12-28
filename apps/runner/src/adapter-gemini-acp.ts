import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { extendHistoryFingerprint } from "@ai-chat-app/shared";
import type { ExecutionHandle, ExecutionInput, ExecutionOutcome, ProviderAdapter } from "./adapter";
import { GeminiAgyAdapter, type GeminiAgyAdapterOptions } from "./adapter-gemini";
import {
  analyzeDeltaHistory,
  analyzeSessionHistory,
  buildChildEnv,
  buildPreparationFailure,
  checkRequiredIncluded,
  DEFAULT_ARG_TRANSPORT_LIMIT_BYTES,
  DEFAULT_CURRENT_TURN_LIMIT_BYTES,
  DEFAULT_HISTORY_LIMIT_BYTES,
  DEFAULT_TOTAL_BUDGET_BYTES,
  ensurePrivateDirectory as directory,
  evaluatePreSendMeasurements,
  extractTurnInput,
  formatFailureDiagnostic,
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

/** 上流からの受信が途絶えたとみなすまでの既定時間（streamSilenceMs 未指定時）。 */
const DEFAULT_STREAM_SILENCE_MS = 60_000;
/** 無音検知のための待機スライス幅。 */
const STREAM_POLL_SLICE_MS = 50;
/** 補助コンテキストが空であることを表す直列化テキストのハッシュ。 */
const EMPTY_AUXILIARY_HASH = hash("");
/**
 * 思考表示のために送信ペイロードへだけ付ける日本語思考の指示。
 * 履歴リソース・保存済み会話・補助コンテキストには入れない（preparePrompt 参照）。
 * 文面は言語ラウンド条件 B の全文。効いている本体は否定文「英語で考えないでください」で、
 * 短文（「思考過程も必ず日本語で考えて」）だけでは日本語比 0.0〜0.228 に留まることを
 * 2026-12-24 の対照実験で確認済み（u7-japanese-cause-20261224）。
 */
const GEMINI_THOUGHT_JAPANESE_INSTRUCTION =
  "思考過程（考えている内容）も、必ず日本語で考えて、日本語で出力してください。英語で考えないでください。";

/** ライブ表示用に思考チャンクの改行を空白へ畳む。 */
function collapseThoughtText(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, " ");
}
type ProofEntry = Pick<
  HistoryEntry,
  "id" | "turn_seq" | "sender_type" | "sender_member_id" | "content_md"
>;
type GenerationProof = { base: string; interval: ProofEntry[] };

type Session = {
  sessionId: string;
  conversationId: string;
  memberId: string;
  model: string;
  thoughtLevel: string | null;
  customPromptHash: string;
  creationPriorIds: string[];
  absorbed: {
    messageId: string;
    responseMd: string;
    resultMessageId?: string;
    // Absent on legacy rows and on claims without a durable generation identity.
    jobId?: string;
    executionSessionId?: string;
    proof?: GenerationProof;
  }[];
  syncedFingerprint?: string;
  syncedThroughTurnSeq?: number;
  syncedThroughServerSeq?: number;
  appendedIds: string[];
  // プロバイダーセッションに最後に送った補助コンテキストの直列化テキストの sha256。
  // 空文字列のハッシュは「補助コンテキストなし」を表す。旧形式のレコードには
  // この項目が無く、「未記録」は空のハッシュとは区別して扱う。
  auxiliaryHash?: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  turnCount: number;
  hostGeneration: number;
};

function isSession(value: unknown): value is Session {
  return isValidSessionRecord(value, { idField: "sessionId", levelField: "thoughtLevel" });
}

function reusable(s: Session, promptHash: string): boolean {
  return (
    s.turnCount < 50 &&
    s.turnCount === s.absorbed.length &&
    Date.now() - s.createdAtMs < 86_400_000 &&
    s.customPromptHash === promptHash
  );
}

/** Use the same target and configuration checks before ACP reuse and spawn delegation. */
function matchesSession(s: Session, input: ExecutionInput, model: string, deltaClaim: boolean) {
  const { job, session_plan: plan } = input.claim;
  return (
    s.conversationId === job.conversation_id &&
    s.memberId === job.target_member_id &&
    reusable(s, hash(job.effective_custom_prompt ?? "")) &&
    (!deltaClaim ||
      (s.sessionId === plan.provider_session_id &&
        s.model === model &&
        s.thoughtLevel === (job.effective_effort?.trim() || null)))
  );
}

type HostIdentity = "same" | "gone" | "different" | "unknown";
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

export async function reapAcpHost(path: string, binary: string, ops = realReapOps): Promise<void> {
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
  // Older records have no path. A new configured binary cannot disprove the old host.
  const savedBinary = record?.binaryPath;
  if (savedBinary !== undefined && (typeof savedBinary !== "string" || !savedBinary.trim())) {
    throw new Error("prior_host_identity_unknown");
  }
  const expectedBinary = typeof savedBinary === "string" ? savedBinary : binary;
  const inspect = (): HostIdentity => {
    try {
      ops.probe(pid);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown";
    }
    try {
      const before = ops.ticks(pid);
      if (before === null) return "unknown";
      if (before !== ticks) return "different";
      const rawArgv = ops.argv(pid);
      if (!rawArgv?.endsWith("\0") || !rawArgv.split("\0")[0]) return "unknown";
      const args = rawArgv.slice(0, -1).split("\0");
      const after = ops.ticks(pid);
      if (after === null) return "unknown";
      if (after !== ticks) return "different";
      if (!args.includes("acp")) return "different";
      // A literal path change (including an old-format record after an upgrade) alone
      // is never proof that the original job disappeared. No signal in this case.
      return args.includes(expectedBinary) ? "same" : "unknown";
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

function settled(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(0, ms));
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    void promise.then(done, done);
  });
}

class RpcError extends Error {
  constructor(readonly code: number) {
    super("rpc_error");
  }
  // Method not found: the requested method is not available for dispatch.
  // No provider-defined code, invalid params or generic internal error is equivalent.
  get refusedBeforeDispatch(): boolean {
    return this.code === -32601;
  }
}
type Frame = { id: number; json: string };
type Pending = { resolve: (result: Obj) => void; reject: (error: Error) => void };

export class AcpHost {
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly exit: Promise<void>;
  private termination?: Promise<void>;
  private activityMs = Date.now();
  alive = true;
  stream?: { sessionId: string; chunk: (text: string) => void; thought?: (text: string) => void };

  constructor(
    readonly child: ChildProcessWithoutNullStreams,
    readonly generation: number,
    private readonly invalidate: () => void,
    private readonly terminateWaitMs = 3_000,
  ) {
    const lost = () => void this.terminate().catch(() => undefined);
    this.exit = new Promise((resolve) => {
      child.once("exit", () => {
        resolve();
        lost();
      });
      child.on("error", () => {
        if (child.pid === undefined) resolve();
        lost();
      });
    });
    child.stdin.on("error", lost);
    child.stdout.on("end", lost);
    child.stderr.on("error", lost);
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("error", lost);
    lines.on("line", (line) => this.receive(line));
  }

  get exited(): boolean {
    return (
      this.child.pid === undefined || this.child.exitCode !== null || this.child.signalCode !== null
    );
  }

  /** 子プロセスから最後に 1 行でも受信した時刻（ms）。 */
  get lastActivityMs(): number {
    return this.activityMs;
  }

  /** 送信時点などを「活動あり」として基準を更新する。 */
  markActivity(): void {
    this.activityMs = Date.now();
  }

  async waitForExit(ms: number): Promise<boolean> {
    if (!this.exited && ms > 0) await settled(this.exit, ms);
    return this.exited;
  }

  terminate(preserve = false): Promise<void> {
    if (!this.alive)
      return this.exited
        ? Promise.resolve()
        : (this.termination ?? Promise.reject(new Error("host_exit_unconfirmed")));
    this.alive = false;
    for (const pending of this.pending.values()) pending.reject(new Error("host_exited"));
    this.pending.clear();
    if (!preserve) this.invalidate();
    this.termination = (async () => {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (this.exited) break;
        try {
          this.child.kill(signal);
        } catch {
          // シグナル送信の成否と終了確認は別に扱う。
        }
        if (await this.waitForExit(this.terminateWaitMs)) break;
      }
      if (!this.exited) throw new Error("host_exit_unconfirmed");
    })();
    return this.termination;
  }

  private write(json: string): void {
    if (!this.alive) return;
    try {
      this.child.stdin.write(`${json}\n`);
    } catch {
      void this.terminate().catch(() => undefined);
    }
  }

  private receive(line: string): void {
    if (!this.alive) return;
    // 解析可否に関わらず、受信した行そのものを活動として数える。
    this.activityMs = Date.now();
    let msg: Obj | undefined;
    try {
      msg = object(JSON.parse(line));
    } catch {
      return;
    }
    if (!msg) return;
    const { method, id } = msg;
    if (typeof method === "string") {
      if (id !== undefined) {
        const reply =
          method === "session/request_permission"
            ? { result: { outcome: { outcome: "cancelled" } } }
            : { error: { code: -32601, message: "not supported" } };
        this.write(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
      } else if (method === "session/update" && this.stream) {
        const params = object(msg.params);
        const update = object(params?.update);
        if (params?.sessionId === this.stream.sessionId) {
          if (update?.sessionUpdate === "agent_message_chunk") {
            const text = object(update.content)?.text;
            this.stream.chunk(typeof text === "string" ? text : "");
          } else if (update?.sessionUpdate === "agent_thought_chunk" && this.stream.thought) {
            const text = object(update.content)?.text;
            if (typeof text === "string") this.stream.thought(text);
          }
        }
      }
      return;
    }
    if (typeof id !== "number") return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    const error = object(msg.error);
    const result = object(msg.result);
    if (msg.jsonrpc !== "2.0" || "result" in msg === "error" in msg) {
      entry.reject(new Error("invalid_response"));
    } else if (
      error &&
      typeof error.code === "number" &&
      Number.isInteger(error.code) &&
      typeof error.message === "string"
    )
      entry.reject(new RpcError(error.code));
    else if (result) entry.resolve(result);
    else entry.reject(new Error("invalid_response"));
  }

  notify(method: string, params: Obj): void {
    this.write(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  frame(method: string, params: Obj): Frame {
    const id = ++this.sequence;
    return { id, json: JSON.stringify({ jsonrpc: "2.0", id, method, params }) };
  }

  send({ id, json }: Frame, timeout?: number): Promise<Obj> {
    if (!this.alive) return Promise.reject(new Error("host_exited"));
    let timer: NodeJS.Timeout | undefined;
    return new Promise<Obj>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (timeout !== undefined) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("request_timeout"));
        }, timeout);
      }
      this.write(json);
    }).finally(() => clearTimeout(timer));
  }

  request(method: string, params: Obj): Promise<Obj> {
    return this.send(this.frame(method, params), 30_000);
  }

  close(sessionId: string): void {
    // 応答を待たず、後続のリクエストには別の ID を割り当てる。
    if (this.alive) this.write(this.frame("session/close", { sessionId }).json);
  }
}

function offered(options: unknown[], value: string): boolean {
  return options.some((entry: unknown) => {
    const item = object(entry);
    return (
      entry === value ||
      item?.value === value ||
      (Array.isArray(item?.options) && offered(item.options, value))
    );
  });
}

async function configure(host: AcpHost, s: Session, model: string, effort: string | null) {
  const set = async (configId: string, value: string) => {
    const result = await host.request("session/set_config_option", {
      sessionId: s.sessionId,
      configId,
      value,
    });
    const options = Array.isArray(result.configOptions) ? result.configOptions.map(object) : [];
    const read = (id: string) => options.find((item) => (item?.id ?? item?.configId) === id);
    const proven = (id: string, expected: string) => {
      const matches = options.filter((item) => (item?.id ?? item?.configId) === id);
      const entry = read(id);
      return (
        matches.length === 1 &&
        entry?.currentValue === expected &&
        Array.isArray(entry.options) &&
        offered(entry.options, expected)
      );
    };
    if (!proven(configId, value) || !proven("model", model)) throw new Error("config_mismatch");
  };
  await set("model", model);
  if (effort) await set("thought_level", effort);
  s.model = model;
  s.thoughtLevel = effort;
}

/** Structural subset of the parallel executor contract; old/full inputs need no fetcher. */
type HistoryInput = ExecutionInput & {
  contextFetch?: { fetchFullHistory(): Promise<FullHistoryResult> };
};
type CommitInfo = {
  jobId: string;
  executionSessionId?: string;
  requestMessageId: string;
  resultMessageId: string;
  syncedHistoryFingerprint: string;
  syncedThroughTurnSeq: number;
  syncedThroughServerSeq: number;
  providerSessionId?: string | null;
  conversationId?: string;
  memberId?: string;
  targetMemberId?: string;
};

const pairKey = (job: string, message: string) => JSON.stringify([job, message]);

function makeProof(s: Session, input: ExecutionInput): GenerationProof | undefined {
  const { syncedThroughTurnSeq: t, syncedThroughServerSeq: v, syncedFingerprint: fp } = s;
  const empty = t === undefined && v === undefined && fp === undefined;
  if (!empty && (typeof t !== "number" || typeof v !== "number" || !fp)) return;
  const interval = input.claim.confirmed_history
    .filter((e) => empty || e.turn_seq > t! || (e.turn_seq === t && e.server_seq > v!))
    .map(({ id, turn_seq, sender_type, sender_member_id, content_md }) => ({
      id,
      turn_seq,
      sender_type,
      sender_member_id,
      content_md,
    }));
  if (interval.at(-1)?.id !== input.claim.job.message_id) return;
  return { base: fp ?? "", interval };
}

function withinCommitScope(s: Session, info: CommitInfo) {
  return (
    (info.providerSessionId === undefined || s.sessionId === info.providerSessionId) &&
    (info.conversationId === undefined || s.conversationId === info.conversationId) &&
    (info.memberId === undefined || s.memberId === info.memberId) &&
    (info.targetMemberId === undefined || s.memberId === info.targetMemberId)
  );
}

class HistoryPreparationError extends Error {
  readonly outcome;
  constructor(reason: string, dropped?: readonly string[]) {
    super(reason);
    this.outcome = buildPreparationFailure(reason, "SESSION_UNRESUMABLE");
    if (dropped) {
      const diagnostic = JSON.parse(this.outcome.errorMessage!);
      // Keep a parseable, bounded sample even when many IDs were dropped.
      const details = {
        ...diagnostic,
        dropped_count: dropped.length,
        omitted_count: dropped.length,
        dropped_ids: [] as string[],
      };
      for (const id of dropped) {
        details.dropped_ids.push(id);
        if (JSON.stringify(details).length > 500) {
          details.dropped_ids.pop();
          break;
        }
        details.omitted_count--;
      }
      this.outcome.errorMessage = JSON.stringify(details);
    }
  }
}

/** One immutable claim and at most one end-to-end fetch per attempt, even across delegation. */
class AttemptHistory {
  readonly transfer;
  private fetched?: Promise<ExecutionInput>;
  constructor(readonly original: HistoryInput) {
    const plan = original.claim.session_plan;
    this.transfer =
      plan.mode === "reuse_provider_session" && plan.history_transfer?.mode === "delta_verified"
        ? plan.history_transfer
        : undefined;
  }

  get fullRequested(): boolean {
    return this.fetched !== undefined;
  }

  full(): Promise<ExecutionInput> {
    let fetched = this.fetched;
    if (fetched === undefined) {
      fetched = this.fetch();
      this.fetched = fetched;
    }
    return fetched;
  }

  private async fetch(): Promise<ExecutionInput> {
    let result: FullHistoryResult | undefined;
    try {
      result = await this.original.contextFetch?.fetchFullHistory();
    } catch {
      throw new HistoryPreparationError("history_full_failed");
    }
    if (result?.kind !== "ok")
      throw new HistoryPreparationError(
        result?.kind === "too_large" ? "history_full_too_large" : "history_full_failed",
      );
    const claim = this.original.claim;
    const expected = [...(this.transfer?.base_entry_ids ?? []), claim.job.message_id];
    if (
      new Set(expected).size !== expected.length ||
      result.entries.length !== expected.length ||
      result.entries.some((e, i) => e.id !== expected[i])
    ) {
      throw new HistoryPreparationError("history_full_id_mismatch");
    }
    return { ...this.original, claim: { ...claim, confirmed_history: result.entries } };
  }
}

function verifiedDelta(s: Session, attempt: AttemptHistory, turn: Turn) {
  const transfer = attempt.transfer;
  if (!transfer || !s.syncedFingerprint || s.syncedFingerprint !== transfer.synced_fingerprint)
    return;
  const result = analyzeDeltaHistory({ ...s, baseEntryIds: transfer.base_entry_ids });
  if (!result.ok) return;
  const byId = new Map(turn.priorHistory.map((e) => [e.id, e]));
  const delta: HistoryEntry[] = [];
  for (const id of result.unsentIds) {
    const entry = byId.get(id);
    if (!entry) return;
    delta.push(entry);
  }
  return { ok: true as const, delta };
}

function promptParts(
  s: Session | undefined,
  input: ExecutionInput,
  turn: Turn,
  fresh: boolean,
  delta: readonly HistoryEntry[],
  options: GeminiAgyAdapterOptions,
  required?: readonly string[],
) {
  const limits = options.limits;
  const historyLimitBytes = limits?.historyBytes ?? DEFAULT_HISTORY_LIMIT_BYTES;
  // 補助コンテキストは履歴と同じ上限に合算で計測される。履歴の直列化上限は
  // 補助コンテキストの実バイト数を差し引いた残りにする（0 未満にはしない）。
  // 新規セッションでは常に全量を送る。再利用時は、記録済みハッシュと異なる場合に
  // 限り更新後の全量を同梱する（同一なら送らないので上限も変わらない）。
  const auxField = input.claim.auxiliary_context;
  const serializedAux = serializeAuxiliaryContext(auxField);
  const auxiliaryHash = auxField === undefined ? undefined : hash(serializedAux);
  const auxiliary = fresh
    ? serializedAux
    : auxiliaryHash !== undefined && serializedAux !== "" && s?.auxiliaryHash !== auxiliaryHash
      ? serializedAux
      : "";
  const auxiliaryBytes = utf8ByteLength(auxiliary);
  const historyCapBytes = Math.max(0, historyLimitBytes - auxiliaryBytes);
  const historySerialization = fresh
    ? serializeStructuredHistoryWithInclusion(turn.priorHistory, historyCapBytes)
    : { text: "", included: [] as readonly HistoryEntry[] };
  const history = historySerialization.text;
  const deltaSerialization = fresh
    ? { text: "", included: [] as readonly HistoryEntry[] }
    : serializeStructuredHistoryWithInclusion(delta, historyCapBytes);
  const historyDelta = deltaSerialization.text;
  const documents = fresh ? serializeSelectedDocuments(options.documents ?? []) : "";
  // 進捗の受け口がある時だけ、ターンの新規入力の先頭に日本語思考の指示を付ける。
  // これは送信ペイロード専用で、履歴リソース等の他の機構には混ぜない。
  const turnText = serializeCurrentTurn(turn.currentTurn);
  if (required) {
    const included = (fresh ? historySerialization : deltaSerialization).included.map((e) => e.id);
    if (fresh && turnText.length > 0) included.push(turn.currentTurn.id);
    const check = checkRequiredIncluded(required, included);
    if (!check.ok) throw new HistoryPreparationError("required_history_dropped", check.droppedIds);
  }
  return {
    historyLimitBytes,
    historySerialization,
    deltaSerialization,
    auxiliaryHash,
    auxiliary,
    auxiliaryBytes,
    history,
    historyDelta,
    documents,
    turnText,
  };
}

function preparePrompt(
  host: AcpHost,
  s: Session,
  input: ExecutionInput,
  turn: Turn,
  fresh: boolean,
  parts: ReturnType<typeof promptParts>,
  options: GeminiAgyAdapterOptions,
) {
  const limits = options.limits;
  const {
    historyLimitBytes,
    historySerialization,
    deltaSerialization,
    auxiliaryHash,
    auxiliary,
    auxiliaryBytes,
    history,
    historyDelta,
    documents,
    turnText,
  } = parts;
  const text = input.onProgress
    ? `${GEMINI_THOUGHT_JAPANESE_INSTRUCTION}\n\n${turnText}`
    : turnText;
  const prompt: Obj[] = [];
  const resource = (uri: string, body: string) => {
    if (!body) return;
    prompt.push({ type: "resource", resource: { uri, mimeType: "text/markdown", text: body } });
  };
  resource("context://history.md", history);
  resource("context://history-delta.md", historyDelta);
  resource("context://auxiliary.md", auxiliary);
  resource("context://documents.md", documents);
  prompt.push({ type: "text", text });
  const frame = host.frame("session/prompt", { sessionId: s.sessionId, prompt });
  const historyBytes = utf8ByteLength(history) + utf8ByteLength(historyDelta);
  const currentTurnBytes = utf8ByteLength(text);
  const measurement = evaluatePreSendMeasurements({
    historyBytes,
    auxiliaryBytes,
    checkHistory: (fresh && turn.priorHistory.length > 0) || historyDelta.length > 0,
    historyLimitBytes,
    currentTurnBytes,
    currentTurnLimitBytes: limits?.currentTurnBytes ?? DEFAULT_CURRENT_TURN_LIMIT_BYTES,
    totalBudgetBytes: historyBytes + auxiliaryBytes + utf8ByteLength(documents) + currentTurnBytes,
    totalBudgetLimitBytes: limits?.totalBudgetBytes ?? DEFAULT_TOTAL_BUDGET_BYTES,
    transportBytes: utf8ByteLength(frame.json),
    transportLimitBytes: limits?.transportBytes ?? DEFAULT_ARG_TRANSPORT_LIMIT_BYTES,
  });
  return {
    frame,
    measurement,
    includedDelta: deltaSerialization.included,
    includedFresh: historySerialization.included,
    auxiliaryHash,
  };
}

function usage(value: unknown): SessionOutcome["usage"] {
  const raw = object(value);
  if (!raw) return null;
  const result: NonNullable<SessionOutcome["usage"]> = {};
  for (const [key, field] of [
    ["input_tokens", "inputTokens"],
    ["output_tokens", "outputTokens"],
    ["thinking_tokens", "thoughtTokens"],
    ["total_tokens", "totalTokens"],
    ["cached_tokens", "cachedReadTokens"],
  ] as const) {
    const count = toNonNegativeInt(raw[field]);
    if (count !== undefined) result[key] = count;
  }
  return result;
}

function terminalStop(value: unknown): boolean {
  return (
    typeof value === "string" &&
    ["end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal", "other"].includes(value)
  );
}

function stopReason(value: unknown): string {
  const code = typeof value === "string" ? value.replace(/[^a-zA-Z0-9_]/g, "_") : "";
  // 未知の自由文や識別子を公開診断に載せない。
  const allowed = ["cancelled", "max_tokens", "max_turn_requests", "refusal", "other"];
  return `stop_reason_${allowed.includes(code) ? code : "unknown"}`;
}

type Run = {
  stopped: boolean;
  sawChunk: boolean;
  text: string;
  delegate?: ExecutionHandle;
  active?: { host: AcpHost; sessionId: string };
  forced?: AcpHost;
  sentHost?: AcpHost;
  terminalReply?: boolean;
  publishChild?: (pid: number, pgid?: number) => void;
};

function failure(run: Run, reason: string, host?: AcpHost): ExecutionOutcome {
  const timeout = reason === "print_timeout" || reason === "stream_silence";
  const stopped = reason === "cancelled";
  if (stopped && !host) return buildPreparationFailure(reason, "EXECUTION_STOPPED");
  const known = !!run.terminalReply && !timeout;

  return {
    kind: "failed",
    errorCode: timeout ? "CLI_TIMEOUT" : stopped ? "EXECUTION_STOPPED" : "CLI_RESPONSE_INVALID",
    errorMessage: known
      ? `stage=collect reason=${reason} terminal_reply=confirmed`
      : formatFailureDiagnostic({
          stage: "collect",
          reason,
          side_effect: "unknown",
          child: host?.exited ? "exited" : "unconfirmed",
          exit_code: host?.child.exitCode ?? null,
          signal: host?.child.signalCode ?? null,
          provider_status: timeout ? "TIMEOUT" : null,
        }),
    sessionDirty: true,
    outcomeUnknown: !known,
    partialContentMd: run.text || null,
  };
}

export class GeminiAcpAdapter implements ProviderAdapter {
  readonly providerId = "gemini_agy";
  private readonly fallback: GeminiAgyAdapter;
  private readonly sessions = new Map<string, Session>();
  // One ACP generation at a time. Never persist an unfinished session as reusable.
  private detached?: {
    s: Session;
    keys: Set<string>;
    notices: Map<string, CommitInfo[]>;
  };
  private readonly table: string;
  private readonly pidfile: string;
  private readonly root: string;
  private generation = 0;
  private host?: AcpHost;
  private busy = false;
  private closed = false;
  private lastReap?: Promise<void>;
  private stopping?: Promise<void>;

  constructor(
    private readonly options: GeminiAgyAdapterOptions,
    private readonly reapOps: ReapOps = realReapOps,
  ) {
    this.fallback = new GeminiAgyAdapter(options);
    this.table = join(options.providerHome, "acp-sessions.json");
    this.pidfile = join(options.providerHome, "acp-host.json");
    this.root = join(options.trialRootDir, "gemini_agy-acp");
  }

  shutdown(): Promise<void> {
    this.closed = true;
    this.stopping ??= this.stopHost();
    return this.stopping;
  }

  private async stopHost(): Promise<void> {
    // If an intake already owns the reap, join it; never start a second signal sequence.
    const inFlight = this.lastReap;
    if (inFlight) await inFlight;
    if (this.host) {
      await this.host.terminate(true);
    } else if (!inFlight) {
      // Even a runner that received zero ACP jobs may have inherited a stale host.
      // Inspection does not create the directory, a host, a session, or a pidfile.
      await this.reapPrior();
    }
  }

  private reapPrior(): Promise<void> {
    return reapAcpHost(this.pidfile, this.options.binaryPath, this.reapOps);
  }

  private load(): void {
    const data = readJson(this.table);
    if (data?.version !== 1) return;
    for (const [key, s] of Object.entries(object(data.sessions) ?? {})) {
      if (!isSession(s) || key !== `${s.conversationId}\n${s.memberId}`) continue;
      // プロセス再起動後に古い世代と衝突させない。
      this.generation = Math.max(this.generation, s.hostGeneration);
      // appendedIds を持たない旧形式のレコードは [] として読み込む。
      this.sessions.set(key, {
        ...s,
        appendedIds: Array.isArray(s.appendedIds) ? s.appendedIds : [],
      });
    }
  }

  private save(): void {
    const oldest = [...this.sessions].sort((a, b) => a[1].lastUsedAtMs - b[1].lastUsedAtMs);
    for (const [key, s] of oldest.slice(0, Math.max(0, oldest.length - 20))) {
      this.sessions.delete(key);
      this.host?.close(s.sessionId);
    }
    saveJson(this.table, { version: 1, sessions: Object.fromEntries(this.sessions) });
  }

  private invalidate(generation: number): void {
    for (const [key, s] of this.sessions) {
      if (s.hostGeneration === generation) this.sessions.delete(key);
    }
    try {
      this.save();
    } catch {
      // メモリ上では破棄済み。終了イベントから例外を伝播させない。
    }
  }

  private async ensureHost(): Promise<AcpHost> {
    if (this.host?.alive) return this.host;
    if (this.host) {
      await this.host.terminate();
      if (!this.host.exited) throw new Error("host_unconfirmed");
    }
    if (this.closed) throw new Error("shutdown");
    const { binaryPath, providerHome, childPath, locale, envExtras } = this.options;
    mkdirSync(providerHome, { recursive: true, mode: 0o700 });
    const reaping = this.reapPrior();
    this.lastReap = reaping;
    await reaping;
    this.lastReap = undefined;
    if (this.closed) throw new Error("shutdown");
    if (!this.generation) this.load();
    const cwd = directory(join(this.root, "host"));
    const env = buildChildEnv({
      providerHome,
      trialTmpDir: directory(join(this.root, "tmp")),
      childPath,
      locale,
      extras: envExtras,
    });
    const child = spawn(binaryPath, ["acp"], {
      cwd,
      env,
      shell: false,
      detached: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const generation = ++this.generation;
    const host = new AcpHost(child, generation, () => this.invalidate(generation));
    this.host = host;
    try {
      const pid = child.pid;
      const procStartTicks = pid === undefined ? null : readProcStartTicks(pid);
      if (!pid || procStartTicks === null) throw new Error("host_unidentified");
      saveJson(this.pidfile, {
        pid,
        procStartTicks,
        binaryPath,
        startedAt: new Date().toISOString(),
      });
      const init = await host.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      if (init.protocolVersion !== 1) throw new Error("protocol_version");
      host.notify("notifications/initialized", {});
      return host;
    } catch (error) {
      await host.terminate();
      throw error;
    }
  }

  private async session(
    host: AcpHost,
    input: ExecutionInput,
    turn: Turn,
    model: string,
    attempt: AttemptHistory,
    run: Run,
  ) {
    const { job } = input.claim;
    const conversationId = job.conversation_id;
    const memberId = job.target_member_id;
    const key = `${conversationId}\n${memberId}`;
    const effort = job.effective_effort?.trim() || null;
    const custom = job.effective_custom_prompt ?? "";
    const customPromptHash = hash(custom);
    const workspace = () => {
      const cwd = directory(join(this.root, "sessions", hash(key).slice(0, 16)));
      const path = join(cwd, "GEMINI.md");
      rmSync(path, { force: true });
      if (custom) writeReadOnlyFileSync(path, custom);
      return { cwd, mcpServers: [] };
    };
    let s = this.sessions.get(key);
    let freshReason: NonNullable<SessionOutcome["adapter_start_reason"]> = "no_record";
    const original = s;
    const transfer = attempt.transfer;
    const claimDeltaIds = turn.priorHistory.map((e) => e.id);
    const useFull = async () => {
      input = await attempt.full();
      const next = extractTurnInput(input.claim);
      if (!next.ok) throw new HistoryPreparationError("history_full_id_mismatch");
      turn = next;
    };
    const eligible = s && matchesSession(s, input, model, !!transfer);
    let analysis: ReturnType<typeof analyzeSessionHistory> | undefined;
    let required: string[] | undefined;
    if (s && eligible) {
      if (transfer) analysis = verifiedDelta(s, attempt, turn);
      if (analysis?.ok) required = analysis.delta.map((e) => e.id);
      else {
        if (transfer) {
          await useFull();
          const latest = this.sessions.get(key);
          if (!latest || latest.sessionId !== s.sessionId)
            throw new HistoryPreparationError("session_changed");
          s = latest;
        }
        analysis = analyzeSessionHistory(s, turn.priorHistory);
        if (transfer && analysis.ok)
          required = [...new Set([...analysis.delta.map((e) => e.id), ...claimDeltaIds])];
      }
    }
    if (s && !analysis?.ok) {
      freshReason = analysis === undefined ? "not_reusable" : "history_mismatch";
      s = undefined;
    }
    if (
      s &&
      input.claim.auxiliary_context !== undefined &&
      serializeAuxiliaryContext(input.claim.auxiliary_context) === "" &&
      s.auxiliaryHash !== undefined &&
      s.auxiliaryHash !== EMPTY_AUXILIARY_HASH
    ) {
      freshReason = "not_reusable";
      s = undefined;
    }
    const unsent = analysis?.ok ? analysis.delta : [];
    // On full reconciliation required is the union of unsent and claim delta.
    // Use canonical *bodies and order* from the fetched base, not the compact claim.
    const requiredSet =
      transfer && required && attempt.fullRequested ? new Set(required) : undefined;
    const delta = requiredSet ? turn.priorHistory.filter((e) => requiredSet.has(e.id)) : unsent;
    let parts: ReturnType<typeof promptParts> | undefined;
    const resume = s && s.hostGeneration !== host.generation;
    if (s) {
      // Prove completeness before mutating configuration, generation, or the durable record.
      parts = promptParts(s, input, turn, false, delta, this.options, required);
      if (resume) {
        try {
          await host.request("session/resume", { sessionId: s.sessionId, ...workspace() });
          s = { ...s, hostGeneration: host.generation };
        } catch {
          freshReason = "resume_failed";
          s = undefined;
        }
      }
    }
    const fresh = !s;
    if (!s) {
      if (transfer) await useFull();
      if (run.stopped || this.closed) throw new HistoryPreparationError("runner_stopped");
      parts = promptParts(
        undefined,
        input,
        turn,
        true,
        [],
        this.options,
        transfer ? input.claim.confirmed_history.map((e) => e.id) : undefined,
      );
      if (original) {
        this.sessions.delete(key);
        host.close(original.sessionId);
        this.save();
      }
      const { sessionId } = await host.request("session/new", workspace());
      if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("no_session");
      const now = Date.now();
      s = {
        sessionId,
        conversationId,
        memberId,
        model,
        thoughtLevel: effort,
        customPromptHash,
        creationPriorIds: turn.priorHistory.map((entry) => entry.id),
        absorbed: [],
        appendedIds: [],
        createdAtMs: now,
        lastUsedAtMs: now,
        turnCount: 0,
        hostGeneration: host.generation,
      };
    }
    try {
      if (fresh || resume || s.model !== model || s.thoughtLevel !== effort) {
        await configure(host, s, model, effort);
      }
      const observation = fresh
        ? ({ adapter_start_form: "fresh", adapter_start_reason: freshReason } as const)
        : ({ adapter_start_form: resume ? "resumed" : "continued" } as const);
      return { key, s, fresh, turn, input, parts: parts!, observation, unsent };
    } catch (error) {
      host.close(s.sessionId);
      if (this.sessions.delete(key)) this.save();
      throw error;
    }
  }

  private async run(
    input: ExecutionInput,
    turn: Turn,
    model: string,
    run: Run,
    attempt: AttemptHistory,
  ): Promise<ExecutionOutcome> {
    const fallback = () => {
      if (run.stopped || this.closed) return failure(run, "cancelled");
      run.delegate = this.delegate(attempt);
      run.delegate.onChildStarted?.((pid, pgid) => run.publishChild?.(pid, pgid));
      if (!run.delegate.onChildStarted && run.delegate.pid !== undefined)
        run.publishChild?.(run.delegate.pid, run.delegate.pgid);
      return run.delegate.completion;
    };

    let host: AcpHost;
    let session: Awaited<ReturnType<GeminiAcpAdapter["session"]>>;
    try {
      host = await this.ensureHost();
      if (run.stopped || this.closed) return failure(run, "cancelled");
      session = await this.session(host, input, turn, model, attempt, run);
    } catch (error) {
      if (error instanceof HistoryPreparationError) return error.outcome;
      return fallback();
    }

    const { key, fresh, parts } = session;
    let s = session.s;
    if (!fresh) {
      // Last suspension before prepare/delete/send (including configure/resume and
      // the await of session() itself). Commits replace the row, never mutate it.
      const latest = this.sessions.get(key);
      if (!latest || latest.sessionId !== s.sessionId) return failure(run, "session_changed");
      s = {
        ...latest,
        model: s.model,
        thoughtLevel: s.thoughtLevel,
        hostGeneration: s.hostGeneration,
      };
    }
    ({ input, turn } = session);
    const { sessionId } = s;
    let sent = false;
    let keep = false;
    try {
      if (run.stopped || this.closed) return failure(run, "cancelled");
      const { frame, measurement, includedDelta, includedFresh, auxiliaryHash } = preparePrompt(
        host,
        s,
        input,
        turn,
        fresh,
        parts,
        this.options,
      );
      if (!measurement.ok) return measurement.outcome;
      if (!host.alive) throw new Error("host_exited");

      // 送信中に Runner が落ちても、未照合の応答を含むセッションは再開しない。
      const proof = makeProof(s, input);
      const keys = new Set(
        s.absorbed.flatMap((p) => (p.jobId ? [pairKey(p.jobId, p.messageId)] : [])),
      );
      keys.add(pairKey(input.jobId, input.claim.job.message_id));
      this.detached = { s, keys, notices: new Map() };
      if (this.sessions.delete(key)) this.save();
      run.active = { host, sessionId };
      host.stream = {
        sessionId,
        chunk: (text) => {
          run.sawChunk = true;
          run.text += text;
        },
        thought: (text) => {
          const collapsed = collapseThoughtText(text);
          if (!collapsed.trim()) return;
          input.onProgress?.({
            kind: "public_summary",
            text: collapsed,
            stepKind: "thought",
          });
        },
      };
      sent = true;
      run.sentHost = host;
      // 送信時点を活動として扱う。待機前に無音だったホストで即断しない。
      host.markActivity();
      const pending = host.send(frame);
      let answered = false;
      void pending.then(
        (result) => {
          answered = true;
          // 端末応答の確定はポーリングループの目覚めを待たず、プロミスの継続で
          // 即座に記録する。stop() の猶予がポーリング間隔より短くても、確定済みの
          // 端末応答を「未確定」と誤認してホストを終了しない。
          if (terminalStop(result.stopReason)) run.terminalReply = true;
        },
        () => {
          answered = true;
        },
      );
      const deadline = Date.now() + this.options.timeoutMs;
      const streamSilenceMs = this.options.streamSilenceMs ?? DEFAULT_STREAM_SILENCE_MS;
      let timedOut: "print_timeout" | "stream_silence" | undefined;
      while (!answered) {
        const now = Date.now();
        if (now >= deadline) {
          timedOut = "print_timeout";
          break;
        }
        const silenceDeadline = host.lastActivityMs + streamSilenceMs;
        if (now >= silenceDeadline) {
          timedOut = "stream_silence";
          break;
        }
        // 待機スライスは全体期限だけでなく無音期限でも打ち切る。閾値を越えてから
        // 次のポーリングで気付くまでの遅れで、遅れて届いた応答を正常完了にしない。
        await delay(
          Math.max(1, Math.min(STREAM_POLL_SLICE_MS, deadline - now, silenceDeadline - now)),
        );
      }
      if (timedOut) {
        host.notify("session/cancel", { sessionId });
        if (await settled(pending, 5_000)) {
          const end = await pending.catch(() => undefined);
          run.terminalReply = terminalStop(end?.stopReason);
        }
        if (!run.terminalReply) {
          run.forced = host;
          void host.terminate().catch(() => undefined);
        }
        return failure(run, timedOut, host);
      }

      const result = await pending;
      if (!terminalStop(result.stopReason)) {
        throw new Error("invalid_response");
      }
      run.terminalReply = true;
      if (result.stopReason !== "end_turn") {
        const reason =
          run.stopped && result.stopReason === "cancelled"
            ? "cancelled"
            : stopReason(result.stopReason);
        return failure(run, reason, host);
      }
      const final = [result.text, result.response, object(result.content)?.text, run.text].find(
        (value): value is string => typeof value === "string" && !!value.trim(),
      );
      if (!final) return failure(run, "empty_response", host);
      run.text = final;
      const { job, session_plan: plan } = input.claim;
      const executionSessionId = plan.execution_session_id;
      s.absorbed.push({
        messageId: job.message_id,
        responseMd: final,
        ...(job.id &&
        job.id === input.jobId &&
        (executionSessionId == null || executionSessionId.trim())
          ? {
              jobId: job.id,
              ...(executionSessionId ? { executionSessionId } : {}),
              ...(proof ? { proof } : {}),
            }
          : {}),
      });
      // 実際に直列化して送信した entry のみを記録する。上限で落とされた entry は
      // 未送信なので、作成時履歴にも追記済みにも入れず次ターンで差分として再送する。
      if (fresh) {
        s.creationPriorIds = includedFresh.map((entry) => entry.id);
      } else {
        // 追記済み id は送信順ではなく正本の履歴順で記録する（順序の食い違いで
        // 次ターンの再利用が不要に落ちるのを防ぐ）。
        if (attempt.transfer) {
          const unsentIds = new Set(session.unsent.map((e) => e.id));
          const kept = new Set(s.appendedIds);
          for (const { id } of includedDelta) if (unsentIds.has(id)) kept.add(id);
          s.appendedIds = attempt.transfer.base_entry_ids.filter((id) => kept.has(id));
        } else {
          s.appendedIds = mergeAppendedIds(s.appendedIds, includedDelta, turn.priorHistory);
        }
      }
      s.turnCount++;
      s.lastUsedAtMs = Date.now();
      // 送信を確定できたターンでのみ、実際に送った（または一致を確認した）補助
      // コンテキストのハッシュを記録する。失敗ターンでは更新せず次ターンで再送する。
      if (auxiliaryHash !== undefined) s.auxiliaryHash = auxiliaryHash;
      if (host.alive && !run.stopped) {
        this.sessions.set(key, s);
        try {
          this.save();
          keep = true;
        } catch {
          // 応答確定後は再送せず、次回は履歴から再構成する。
          this.sessions.delete(key);
        }
      }
      const notices = this.detached?.notices ?? new Map<string, CommitInfo[]>();
      this.detached = undefined;
      if (keep) {
        for (const batch of notices.values()) {
          for (const info of batch) {
            try {
              await this.confirmCommitted(info);
            } catch {
              // The failed receipt remains unconfirmed; keep this reply and process the rest.
            }
          }
        }
      }
      return {
        kind: "completed",
        contentMd: final,
        partialContentMd: final,
        sessionOutcome: {
          mode: !fresh
            ? "reuse_provider_session"
            : turn.priorHistory.length
              ? "fresh_with_history"
              : "fresh_initial",
          provider_session_id: sessionId,
          actual_model: s.model,
          usage: usage(result.usage),
          ...session.observation,
        },
      };
    } catch (error) {
      if (
        !sent ||
        (error instanceof RpcError &&
          error.refusedBeforeDispatch &&
          !run.sawChunk &&
          host.alive &&
          !run.stopped)
      ) {
        // finally でセッションを閉じてから --print を起動する。
        run.sentHost = undefined;
        return Promise.resolve().then(fallback);
      }
      const reason = run.stopped
        ? "cancelled"
        : !host.alive
          ? "host_exited"
          : error instanceof Error && error.message === "invalid_response"
            ? "invalid_response"
            : "rpc_error";
      if (!run.terminalReply) {
        run.forced = host;
        void host.terminate().catch(() => undefined);
      }
      return failure(run, reason, host);
    } finally {
      this.detached = undefined;
      host.stream = undefined;
      run.active = undefined;
      if (!keep && (fresh || !this.sessions.has(key))) host.close(sessionId);
    }
  }

  async confirmCommitted(info: CommitInfo): Promise<void> {
    if (
      typeof info.jobId !== "string" ||
      !info.jobId.trim() ||
      (info.executionSessionId !== undefined &&
        (typeof info.executionSessionId !== "string" || !info.executionSessionId.trim())) ||
      typeof info.requestMessageId !== "string" ||
      !info.requestMessageId.trim() ||
      typeof info.resultMessageId !== "string" ||
      !info.resultMessageId.trim() ||
      typeof info.syncedHistoryFingerprint !== "string" ||
      !info.syncedHistoryFingerprint.trim() ||
      toNonNegativeInt(info.syncedThroughTurnSeq) === undefined ||
      toNonNegativeInt(info.syncedThroughServerSeq) === undefined ||
      info.providerSessionId === null
    )
      return;
    if (!this.generation) this.load();
    const find = () =>
      [...this.sessions].flatMap(([key, s]) =>
        s.absorbed
          .filter((p) => p.jobId === info.jobId && p.messageId === info.requestMessageId)
          .map((pair) => ({ key, s, pair })),
      );
    const k = pairKey(info.jobId, info.requestMessageId);
    const bufferIfDetached = () => {
      const w = this.detached;
      if (!w?.keys.has(k)) return false;
      if (!withinCommitScope(w.s, info) || find().length !== 0) return true;
      // At most 51 candidate keys (50-turn session cap + current), four
      // alternatives per key; bounded FIFO to avoid one bad notice poisoning a key.
      const batch = w.notices.get(k) ?? [];
      if (
        !batch.some(
          (n) =>
            n.executionSessionId === info.executionSessionId &&
            n.resultMessageId === info.resultMessageId &&
            n.syncedHistoryFingerprint === info.syncedHistoryFingerprint &&
            n.syncedThroughTurnSeq === info.syncedThroughTurnSeq &&
            n.syncedThroughServerSeq === info.syncedThroughServerSeq,
        )
      ) {
        if (batch.length >= 4) batch.shift();
        batch.push({ ...info });
        w.notices.set(k, batch);
      }
      return true;
    };
    if (bufferIfDetached()) return;
    let matches = find();
    if (matches.length !== 1 || !withinCommitScope(matches[0]!.s, info)) return;
    const initial = matches[0]!;
    if (initial.pair.executionSessionId !== info.executionSessionId) return;
    if (info.executionSessionId === undefined) {
      const proof = initial.pair.proof;
      if (
        !proof ||
        typeof proof.base !== "string" ||
        !Array.isArray(proof.interval) ||
        proof.interval.length === 0
      )
        return;
      const current = proof.interval.at(-1);
      if (
        !current ||
        current.id !== info.requestMessageId ||
        current.turn_seq !== info.syncedThroughTurnSeq ||
        proof.interval.some(
          (e) =>
            !e ||
            (e.sender_type !== "user" && e.sender_type !== "ai_member") ||
            typeof e.content_md !== "string" ||
            typeof e.id !== "string" ||
            !e.id ||
            !Number.isSafeInteger(e.turn_seq) ||
            e.turn_seq < 0 ||
            (e.sender_member_id !== null && typeof e.sender_member_id !== "string"),
        )
      )
        return;
      const candidate = await extendHistoryFingerprint(proof.base, [
        ...proof.interval.map((e) => ({
          ...e,
          delivery_status:
            e.sender_type === "user" ? ("accepted" as const) : ("completed" as const),
        })),
        {
          id: info.resultMessageId,
          turn_seq: current.turn_seq,
          sender_type: "ai_member",
          sender_member_id: initial.s.memberId,
          delivery_status: "completed",
          content_md: initial.pair.responseMd,
        },
      ]);
      if (candidate !== info.syncedHistoryFingerprint) return;
      // Hashing suspends. Recheck identity, uniqueness, same immutable material,
      // and the current head rather than overwriting a later commit.
      if (bufferIfDetached()) return;
      matches = find();
      if (
        matches.length !== 1 ||
        !withinCommitScope(matches[0]!.s, info) ||
        matches[0]!.s.sessionId !== initial.s.sessionId ||
        matches[0]!.pair.proof !== proof ||
        matches[0]!.pair.executionSessionId !== undefined ||
        matches[0]!.pair.responseMd !== initial.pair.responseMd
      )
        return;
    }
    const { key, s, pair } = matches[0]!;
    if (pair.resultMessageId !== undefined && pair.resultMessageId !== info.resultMessageId) return;
    const t = s.syncedThroughTurnSeq,
      v = s.syncedThroughServerSeq;
    const noHead = t === undefined && v === undefined && s.syncedFingerprint === undefined;
    if (!noHead && (t === undefined || v === undefined || !s.syncedFingerprint)) return;
    const same = t === info.syncedThroughTurnSeq && v === info.syncedThroughServerSeq;
    if (same && s.syncedFingerprint !== info.syncedHistoryFingerprint) return;
    const advances =
      noHead ||
      (t !== undefined &&
        v !== undefined &&
        (t < info.syncedThroughTurnSeq ||
          (t === info.syncedThroughTurnSeq && v < info.syncedThroughServerSeq)));
    // An older, genuinely bound receipt may fill its own missing pair but never the head.
    if (!advances && pair.resultMessageId === info.resultMessageId) return;
    const updated: Session = {
      ...s,
      absorbed: s.absorbed.map((p) =>
        p === pair ? { ...p, resultMessageId: info.resultMessageId } : p,
      ),
      ...(advances
        ? {
            syncedFingerprint: info.syncedHistoryFingerprint,
            syncedThroughTurnSeq: info.syncedThroughTurnSeq,
            syncedThroughServerSeq: info.syncedThroughServerSeq,
          }
        : {}),
    };
    this.sessions.set(key, updated);
    try {
      this.save();
    } catch (error) {
      this.sessions.set(key, s);
      throw error;
    }
  }

  private delegate(attempt: AttemptHistory): ExecutionHandle {
    const start = (input: ExecutionInput) => this.fallback.start(input);
    const input = attempt.original;
    if (!attempt.transfer) return start(input);
    // Busy/type/prepare fallback can precede ACP acceptance. A provider DB and a
    // zero wire count alone say nothing about omitted history in this ACP session.
    if (!attempt.fullRequested && attempt.transfer.delta_entry_count === 0) {
      const { job } = input.claim;
      if (!this.generation) this.load();
      const s = this.sessions.get(`${job.conversation_id}\n${job.target_member_id}`);
      const turn = extractTurnInput(input.claim);
      if (
        s &&
        turn.ok &&
        turn.priorHistory.length === 0 &&
        matchesSession(s, input, job.effective_model?.trim() ?? "", true) &&
        verifiedDelta(s, attempt, turn)?.delta.length === 0
      ) {
        return start(input);
      }
    }
    let stopped = false;
    let child: ExecutionHandle | undefined;
    let listener: ((pid: number, pgid?: number) => void) | undefined;
    const onStarted = () => {
      if (!child || !listener) return;
      if (child.onChildStarted) child.onChildStarted(listener);
      else if (child.pid !== undefined) listener(child.pid, child.pgid);
    };
    const completion = attempt.full().then(
      (input) => {
        if (stopped || this.closed)
          return buildPreparationFailure("cancelled", "EXECUTION_STOPPED");
        const { history_transfer: _transfer, ...plan } = input.claim.session_plan;
        child = start({
          ...input,
          claim: {
            ...input.claim,
            session_plan: {
              ...plan,
              mode: "fresh_with_history",
              provider_session_id: null,
            },
          },
        });
        onStarted();
        return child.completion;
      },
      (e: unknown) =>
        e instanceof HistoryPreparationError ? e.outcome : buildPreparationFailure(),
    );
    return {
      get pid() {
        return child?.pid;
      },
      get pgid() {
        return child?.pgid;
      },
      completion,
      onChildStarted(fn) {
        listener = fn;
        onStarted();
      },
      partialContent: () => child?.partialContent() ?? null,
      cancellationOutcomeUnknown: () => (child ? child.cancellationOutcomeUnknown?.() : false),
      isStopConfirmed: () => (child ? (child.isStopConfirmed?.() ?? true) : true),
      async stop(grace, confirm) {
        stopped = true;
        return child ? child.stop(grace, confirm) : "exited";
      },
    };
  }

  start(input: ExecutionInput): ExecutionHandle {
    try {
      const turn = extractTurnInput(input.claim);
      if (!turn.ok) return immediateFailureHandle(turn.outcome);
      const { job } = input.claim;
      const model = job.effective_model?.trim();
      if (!model) return immediateFailureHandle(buildPreparationFailure("effective_model_missing"));
      if (!this.options.binaryPath.trim() || !isExecutableFile(this.options.binaryPath)) {
        return immediateFailureHandle(buildPreparationFailure("binary_not_found"));
      }
      if (this.closed) return immediateFailureHandle(buildPreparationFailure("runner_stopped"));
      const attempt = new AttemptHistory(input);
      if (job.job_type !== "chat_reply" || this.busy) return this.delegate(attempt);

      this.busy = true;
      const run: Run = { stopped: false, sawChunk: false, text: "" };
      const completion = this.run(input, turn, model, run, attempt)
        .catch(() => buildPreparationFailure("isolation_prepare_failed"))
        .finally(() => {
          this.busy = false;
        });
      return {
        completion,
        onChildStarted(listener) {
          run.publishChild = listener;
          if (run.delegate?.pid !== undefined) listener(run.delegate.pid, run.delegate.pgid);
        },
        cancellationOutcomeUnknown: () =>
          run.delegate
            ? run.delegate.cancellationOutcomeUnknown?.()
            : !!run.sentHost && !run.terminalReply,
        isStopConfirmed: () =>
          !!run.delegate || !run.sentHost || !!run.terminalReply || run.sentHost.exited,
        partialContent: () => (run.delegate ? run.delegate.partialContent() : run.text || null),
        async stop(graceMs, confirmMs) {
          if (run.delegate) return run.delegate.stop(graceMs, confirmMs);
          run.stopped = true;
          if (run.forced) {
            return (await run.forced.waitForExit(confirmMs)) ? "exited" : "unconfirmed";
          }
          const host = run.sentHost;
          if (!host || run.terminalReply || host.exited) return "exited";
          if (run.active) host.notify("session/cancel", { sessionId: run.active.sessionId });
          await settled(completion, graceMs);
          if (run.terminalReply || host.exited) return "exited";
          run.forced = host;
          void host.terminate().catch(() => undefined);
          return (await host.waitForExit(confirmMs)) ? "exited" : "unconfirmed";
        },
      };
    } catch {
      return immediateFailureHandle(buildPreparationFailure("isolation_prepare_failed"));
    }
  }
}
