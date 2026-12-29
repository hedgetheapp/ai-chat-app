import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { chmod, readdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { type ExecutionHandle, type ExecutionOutcome, processExecutionHandle } from "./adapter";
import type { AuxiliaryContext, ClaimResponse, HistoryEntry } from "./worker-api";

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function ensurePrivateDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

export function readJsonRecordSync(path: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

// 本文を含むため、一時ファイルも作成時点から 0600 にする。
export function writeJsonRecordSync(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

type SessionRecordFields =
  | { idField: "threadId"; levelField: "effort" }
  | { idField: "sessionId"; levelField: "thoughtLevel" };

export function isValidSessionRecord(value: unknown, fields: SessionRecordFields): boolean {
  const s = asRecord(value);
  if (!s) return false;
  const id = s[fields.idField];
  const level = s[fields.levelField];
  return (
    typeof id === "string" &&
    !!id.trim() &&
    typeof s.conversationId === "string" &&
    typeof s.memberId === "string" &&
    typeof s.model === "string" &&
    (level === null || typeof level === "string") &&
    typeof s.customPromptHash === "string" &&
    // 旧形式では auxiliaryHash が無い場合もある。
    (s.auxiliaryHash === undefined || typeof s.auxiliaryHash === "string") &&
    (s.syncedFingerprint === undefined || typeof s.syncedFingerprint === "string") &&
    (s.syncedThroughTurnSeq === undefined ||
      toNonNegativeInt(s.syncedThroughTurnSeq) !== undefined) &&
    (s.syncedThroughServerSeq === undefined ||
      toNonNegativeInt(s.syncedThroughServerSeq) !== undefined) &&
    Array.isArray(s.creationPriorIds) &&
    s.creationPriorIds.every((id) => typeof id === "string") &&
    Array.isArray(s.absorbed) &&
    s.absorbed.every((pair: unknown) => {
      const p = asRecord(pair);
      return (
        typeof p?.messageId === "string" &&
        typeof p.responseMd === "string" &&
        (p.resultMessageId === undefined || typeof p.resultMessageId === "string")
      );
    }) &&
    // 旧形式のセッションファイルには appendedIds が無い。欠落は [] として扱う。
    (s.appendedIds === undefined ||
      (Array.isArray(s.appendedIds) && s.appendedIds.every((id) => typeof id === "string"))) &&
    toNonNegativeInt(s.turnCount) !== undefined &&
    toNonNegativeInt(s.createdAtMs) !== undefined &&
    toNonNegativeInt(s.lastUsedAtMs) !== undefined &&
    toNonNegativeInt(s.hostGeneration) !== undefined
  );
}

/**
 * B4s2 §2.4 で定められた履歴再構成の既定上限（gemini_agy / codex_exec 共通）。
 */
export const DEFAULT_HISTORY_LIMIT_BYTES = 65_536;
export const DEFAULT_CURRENT_TURN_LIMIT_BYTES = 65_536;
export const DEFAULT_TOTAL_BUDGET_BYTES = 262_144;
export const DEFAULT_ARG_TRANSPORT_LIMIT_BYTES = 131_072;
export const DEFAULT_STDIN_TRANSPORT_LIMIT_BYTES = 1_048_576;

/**
 * 子プロセス用の固定 PATH（Runner 本体の PATH を継承しない）。
 */
export const DEFAULT_CHILD_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
export const DEFAULT_CHILD_LOCALE = "C.UTF-8";

/**
 * 経路②の秘密キー。許可リスト定義に誤って含まれても必ず拒否する。
 */
const FORBIDDEN_ENV_KEYS = new Set([
  "RUNNER_AUTH_TOKEN",
  "CF_ACCESS_CLIENT_ID",
  "CF_ACCESS_CLIENT_SECRET",
]);

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9._-]{1,128}$/;

export type SelectedDocument = {
  id: string;
  displayName: string;
  contentMd: string;
  version?: string | null;
};

export type MeasurementCategory =
  | "history_reconstruction"
  | "current_turn"
  | "total_budget"
  | "transport_limit";

export type MeasurementUnit = "utf8_bytes" | "input_tokens";

export type MeasurementEntry = {
  category: MeasurementCategory;
  measured: number;
  limit: number;
  unit: MeasurementUnit;
  exceeded: boolean;
};

export type FailureStage = "prepare" | "launch" | "send" | "collect";
export type SideEffectState = "confirmed_not_started" | "confirmed_occurred" | "unknown";
export type ChildProcessState = "not_started" | "exited" | "unconfirmed";

export type MeasurementBreakdown = {
  history: number;
  auxiliary: number;
  limit: number;
  unit: MeasurementUnit;
};

// Optional, bounded observability for one adapter. Only the serializer constructs
// the public summary. In particular the type has no free-form text field.
export type ChatGptErrorAtoms =
  | { kind: "http_error"; status: number; host?: "api.openai.com" | "auth.openai.com" }
  | { kind: "urlopen_error" | "os_error"; errno?: number }
  | { kind: "tls_error" | "timeout_error" | "auth_error" | "usage_limit" | "usage_unavailable" };

const CHATGPT_SUMMARY_LIMIT = 120;
const EXECUTOR_DIAGNOSTIC_LIMIT = 500;
const ERRNO_LABELS = new Map<number, string>([
  [-3, "dns_temporary"],
  [-2, "dns_not_found"],
  [32, "broken_pipe"],
  [101, "network_unreachable"],
  [104, "connection_reset"],
  [110, "timed_out"],
  [111, "connection_refused"],
  [113, "host_unreachable"],
]);

function formatChatGptAtoms(a: ChatGptErrorAtoms): string | undefined {
  let text: string;
  switch (a.kind) {
    case "http_error":
      if (!Number.isInteger(a.status) || a.status < 100 || a.status > 599) return;
      text = `type=http_error http_status=${a.status}`;
      if (a.host === "api.openai.com") text += " host=api.openai.com";
      if (a.host === "auth.openai.com") text += " host=auth.openai.com";
      break;
    case "os_error":
    case "urlopen_error": {
      text = a.kind === "os_error" ? "type=os_error" : "type=urlopen_error";
      // Unknown or arbitrary numbers are omitted; never copy the OS description.
      const label = typeof a.errno === "number" ? ERRNO_LABELS.get(a.errno) : undefined;
      if (label !== undefined) text += ` errno=${a.errno} category=${label}`;
      break;
    }
    case "tls_error":
      text = "type=tls_error";
      break;
    case "timeout_error":
      text = "type=timeout_error";
      break;
    case "auth_error":
      text = "type=auth_error";
      break;
    case "usage_limit":
      text = "type=usage_limit";
      break;
    case "usage_unavailable":
      text = "type=usage_unavailable";
      break;
    default:
      return;
  }
  return text.length <= CHATGPT_SUMMARY_LIMIT ? text : undefined;
}

export type FailureDiagnostic = {
  stage: FailureStage;
  reason: string;
  side_effect: SideEffectState;
  child: ChildProcessState;
  exit_code?: number | null;
  signal?: string | null;
  provider_status?: string | null;
  chatgpt_error?: ChatGptErrorAtoms;
  measurement?: {
    category: MeasurementCategory;
    measured: number;
    limit: number;
    unit: MeasurementUnit;
    breakdown?: MeasurementBreakdown;
  };
};

export type EnvExtraSpec = {
  key: string;
  reason: string;
  source: string;
  value: string | undefined;
};

export type TrialWorkspace = {
  trialCwd: string;
  trialTmpDir: string;
  cleanup: () => Promise<void>;
  cleanupSync: () => void;
};

export type TurnExtraction =
  | {
      ok: true;
      currentTurn: HistoryEntry;
      priorHistory: readonly HistoryEntry[];
    }
  | {
      ok: false;
      outcome: Extract<ExecutionOutcome, { kind: "failed" }>;
    };

export function isSafeInternalIdentifier(value: string): boolean {
  if (!SAFE_IDENTIFIER_RE.test(value)) return false;
  if (value === "." || value === "..") return false;
  return true;
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function isNonZeroProcessExit(code: number | null | undefined): boolean {
  return typeof code === "number" && Number.isInteger(code) && code !== 0;
}

/**
 * 秘密値・本文・未加工 stdout/stderr を含まない構造化診断文字列を生成する。
 */
export function formatFailureDiagnostic(diagnostic: FailureDiagnostic): string {
  const payload: Record<string, unknown> = {
    stage: diagnostic.stage,
    reason: diagnostic.reason,
    side_effect: diagnostic.side_effect,
    child: diagnostic.child,
  };
  if (diagnostic.exit_code !== undefined) payload.exit_code = diagnostic.exit_code;
  if (diagnostic.signal !== undefined) payload.signal = diagnostic.signal;
  if (diagnostic.provider_status !== undefined) {
    payload.provider_status = diagnostic.provider_status;
  }
  if (diagnostic.measurement !== undefined) {
    payload.measurement = diagnostic.measurement;
  }
  const base = JSON.stringify(payload);
  if (base.length > EXECUTOR_DIAGNOSTIC_LIMIT) {
    // Drop the whole unbounded group, not a substring of the serialized JSON.
    // Project even the three typed discriminants onto fixed public vocabulary.
    const { stage, side_effect, child } = diagnostic;
    return JSON.stringify({
      stage: ["prepare", "launch", "send", "collect"].includes(stage) ? stage : "unknown",
      reason: "diagnostic_oversize",
      side_effect:
        side_effect === "confirmed_not_started" || side_effect === "confirmed_occurred"
          ? side_effect
          : "unknown",
      child: child === "not_started" || child === "exited" ? child : "unconfirmed",
    });
  }
  if (diagnostic.chatgpt_error !== undefined && isNonZeroProcessExit(diagnostic.exit_code)) {
    const summary = formatChatGptAtoms(diagnostic.chatgpt_error);
    if (summary !== undefined) {
      const withSummary = JSON.stringify({ ...payload, error_summary: summary });
      if (withSummary.length <= EXECUTOR_DIAGNOSTIC_LIMIT) return withSummary;
    }
  }
  return base;
}

/**
 * 隔離の準備失敗（未起動・未送信を確認済みの場合のみ使用する契約、B4s1 §1.2 補強反映）。
 */
export function buildPreparationFailure(
  reason = "isolation_prepare_failed",
  errorCode = "PROVIDER_CONFIG_INVALID",
): Extract<ExecutionOutcome, { kind: "failed" }> {
  return {
    kind: "failed",
    errorCode,
    errorMessage: formatFailureDiagnostic({
      stage: "prepare",
      reason,
      side_effect: "confirmed_not_started",
      child: "not_started",
    }),
    sessionDirty: false,
    outcomeUnknown: false,
    partialContentMd: null,
  };
}

/**
 * confirmed_history から現ターン（id === job.message_id）とそれ以前の履歴を分離する。
 * 現ターンが見つからない場合は起動せず失敗材料を返す。
 */
export function extractTurnInput(claim: ClaimResponse): TurnExtraction {
  const targetId = claim.job.message_id;
  const index = claim.confirmed_history.findIndex((entry) => entry.id === targetId);
  if (index === -1) {
    return {
      ok: false,
      outcome: buildPreparationFailure("current_turn_missing", "CURRENT_TURN_NOT_FOUND"),
    };
  }
  const currentTurn = claim.confirmed_history[index];
  if (!currentTurn) {
    return {
      ok: false,
      outcome: buildPreparationFailure("current_turn_missing", "CURRENT_TURN_NOT_FOUND"),
    };
  }
  return {
    ok: true,
    currentTurn,
    priorHistory: claim.confirmed_history.slice(0, index),
  };
}

export type SessionHistoryState = {
  creationPriorIds: readonly string[];
  syncedFingerprint?: string;
  syncedThroughTurnSeq?: number;
  syncedThroughServerSeq?: number;
  absorbed: readonly { messageId: string; responseMd: string; resultMessageId?: string }[];
  memberId: string;
  appendedIds: readonly string[];
};

export type DeltaHistoryAnalysis = { ok: true; unsentIds: string[] } | { ok: false };

/** 差分形では、確定返信 ID と起点直後の ID の一致だけが返信の送信証拠になる。 */
export function analyzeDeltaHistory(input: {
  baseEntryIds: readonly string[];
  creationPriorIds: readonly string[];
  absorbed: readonly { messageId: string; resultMessageId?: string }[];
  appendedIds: readonly string[];
}): DeltaHistoryAnalysis {
  const { baseEntryIds, creationPriorIds, absorbed, appendedIds } = input;
  const origins = new Set(absorbed.map((pair) => pair.messageId));
  const appended = new Set(appendedIds);
  const unsentIds: string[] = [];
  let creationIndex = 0;
  let pairIndex = 0;
  let appendedIndex = 0;

  for (let i = 0; i < baseEntryIds.length; i += 1) {
    const id = baseEntryIds[i];
    if (id === undefined) return { ok: false };
    if (id === creationPriorIds[creationIndex]) {
      creationIndex += 1;
      continue;
    }
    const pair = absorbed[pairIndex];
    if (pair && id === pair.messageId) {
      if (pair.resultMessageId === undefined || baseEntryIds[i + 1] !== pair.resultMessageId) {
        return { ok: false };
      }
      pairIndex += 1;
      i += 1;
      continue;
    }
    if (origins.has(id)) return { ok: false };
    if (appended.has(id)) {
      if (id !== appendedIds[appendedIndex]) return { ok: false };
      appendedIndex += 1;
      continue;
    }
    unsentIds.push(id);
  }

  if (pairIndex !== absorbed.length || appendedIndex !== appendedIds.length) return { ok: false };
  return { ok: true, unsentIds };
}

/** 直列化後に残った ID を対象にする。脱落は必須 ID の入力順で返す。 */
export function checkRequiredIncluded(
  requiredIds: readonly string[],
  includedIds: readonly string[],
): { ok: true } | { ok: false; droppedIds: string[] } {
  const included = new Set(includedIds);
  const droppedIds = requiredIds.filter((id) => !included.has(id));
  return droppedIds.length === 0 ? { ok: true } : { ok: false, droppedIds };
}

export type SessionHistoryAnalysis = { ok: true; delta: HistoryEntry[] } | { ok: false };

/**
 * 保持済みセッションを再利用できるか、再利用できる場合に追加送信が必要な差分は何かを判定する。
 * `creationPriorIds` はセッション作成時に実際に送信した履歴 entry の id 列を表す。
 * 履歴の上限で古い側から entry が落とされるため、送信済み entry は作成時履歴の
 * 連続した区間（末尾側の suffix）を成す。その区間より前の entry は作成時に送られて
 * いないので、追記済み（後続ターンで送信済み）でない限り差分として送り直す。
 * 区間以降は「自分自身の (依頼, 応答) ペア」「前ターンで差分追記済みの entry」「新規 entry」の
 * 3 種のみを許容する。それ以外の並び（他メンバーの発言混入による順序破壊など）は再利用不可とする。
 * 追記済み entry は `appendedIds` の記録順に消費しなければならない（順序が入れ替わって
 * いれば provider 側の時系列と食い違うため再利用不可）。
 */
export function analyzeSessionHistory(
  state: SessionHistoryState,
  prior: readonly HistoryEntry[],
): SessionHistoryAnalysis {
  const { creationPriorIds, absorbed, memberId, appendedIds } = state;
  // 作成時に送信した区間の開始位置。空なら先頭から（従来どおり）。
  let blockStart = 0;
  if (creationPriorIds.length > 0) {
    const found = prior.findIndex((entry) => entry.id === creationPriorIds[0]);
    if (found === -1) return { ok: false };
    blockStart = found;
    for (let index = 0; index < creationPriorIds.length; index += 1) {
      if (prior[blockStart + index]?.id !== creationPriorIds[index]) return { ok: false };
    }
  }

  let absorbedIndex = 0;
  let appendedIndex = 0;
  const delta: HistoryEntry[] = [];
  // 作成時に上限で落とされた entry を先に処理する。追記済み（後続ターンで送信済み）
  // なら消費し、そうでなければ未送信なので差分として送り直す。
  for (let index = 0; index < blockStart; index += 1) {
    const entry = prior[index];
    if (!entry) return { ok: false };
    if (appendedIds.includes(entry.id)) {
      if (appendedIds[appendedIndex] !== entry.id) return { ok: false };
      appendedIndex += 1;
      continue;
    }
    delta.push(entry);
  }
  let cursor = blockStart + creationPriorIds.length;
  while (cursor < prior.length) {
    const entry = prior[cursor];
    if (!entry) return { ok: false };
    const expected = absorbedIndex < absorbed.length ? absorbed[absorbedIndex] : undefined;
    if (expected && entry.id === expected.messageId) {
      const reply = prior[cursor + 1];
      if (
        !reply ||
        reply.sender_member_id !== memberId ||
        reply.content_md !== expected.responseMd
      ) {
        return { ok: false };
      }
      absorbedIndex += 1;
      cursor += 2;
      continue;
    }
    const outOfOrderOwnRequest = absorbed.some(
      (pair, index) => index !== absorbedIndex && pair.messageId === entry.id,
    );
    if (outOfOrderOwnRequest) return { ok: false };
    if (appendedIds.includes(entry.id)) {
      // 追記済み entry は記録順に消費する。記録順と食い違う entry（記録より後ろの
      // 追記済み id や、既に消費済みの id）が現れた場合は順序破壊とみなし再利用不可。
      if (appendedIds[appendedIndex] !== entry.id) return { ok: false };
      appendedIndex += 1;
      cursor += 1;
      continue;
    }
    delta.push(entry);
    cursor += 1;
  }

  if (absorbedIndex !== absorbed.length) return { ok: false };
  if (appendedIndex !== appendedIds.length) return { ok: false };
  return { ok: true, delta };
}

/**
 * 追記済み id の集合（既存 + 今回送信した entry）を、正本の履歴順（prior の順序）に
 * 並べ直して返す。上限で落とされた entry は後のターンで送信されるため、送信順のまま
 * 記録すると正本の履歴順と食い違い、次ターンの順序付き消費が不要な再構築に落ちる。
 * prior に現れない id（正常なウォークの後では起こらない）は記録順のまま末尾に置く。
 */
export function mergeAppendedIds(
  existing: readonly string[],
  included: readonly HistoryEntry[],
  prior: readonly HistoryEntry[],
): string[] {
  const wanted = new Set<string>(existing);
  for (const entry of included) wanted.add(entry.id);
  const ordered: string[] = [];
  for (const entry of prior) {
    if (!wanted.has(entry.id)) continue;
    ordered.push(entry.id);
    wanted.delete(entry.id);
  }
  const tail: string[] = [];
  for (const id of [...existing, ...included.map((entry) => entry.id)]) {
    if (wanted.delete(id)) tail.push(id);
  }
  return [...ordered, ...tail];
}

/**
 * 試行 cwd と試行専用 TMPDIR を Runner 管理ルート配下に 0700 で作成する。
 * パス成分は検証済みの内部識別子のみ許可する。
 */
export function createTrialWorkspace(options: {
  trialRootDir: string;
  connectionKey: string;
  memberId: string;
  jobId: string;
  attemptGeneration: number;
}): TrialWorkspace {
  const { trialRootDir, connectionKey, memberId, jobId, attemptGeneration } = options;
  if (
    !isSafeInternalIdentifier(connectionKey) ||
    !isSafeInternalIdentifier(memberId) ||
    !isSafeInternalIdentifier(jobId) ||
    !Number.isSafeInteger(attemptGeneration) ||
    attemptGeneration < 0
  ) {
    throw new Error("Invalid internal identifier for trial workspace");
  }

  const rootAbs = resolve(trialRootDir);
  const suffix = randomBytes(6).toString("hex");
  const leafName = `${jobId}-${attemptGeneration}-${suffix}`;
  const trialCwd = resolve(rootAbs, connectionKey, memberId, leafName);
  const trialTmpDir = resolve(rootAbs, ".tmp", connectionKey, memberId, leafName);

  for (const candidate of [trialCwd, trialTmpDir]) {
    const rel = relative(rootAbs, candidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("Trial workspace path escaped managed root");
    }
  }

  let createdCwd = false;
  let createdTmp = false;
  try {
    mkdirSync(trialCwd, { recursive: true, mode: 0o700 });
    createdCwd = true;
    chmodSync(trialCwd, 0o700);
    mkdirSync(trialTmpDir, { recursive: true, mode: 0o700 });
    createdTmp = true;
    chmodSync(trialTmpDir, 0o700);
  } catch (error) {
    if (createdCwd) {
      try {
        restoreDirPermissionsSync(trialCwd);
        rmSync(trialCwd, { recursive: true, force: true });
      } catch {
        // 後片付け失敗時は元の例外を優先して伝播する。
      }
    }
    if (createdTmp) {
      try {
        restoreDirPermissionsSync(trialTmpDir);
        rmSync(trialTmpDir, { recursive: true, force: true });
      } catch {
        // 後片付け失敗時は元の例外を優先して伝播する。
      }
    }
    throw error;
  }

  let cleaned = false;

  const cleanupSync = (): void => {
    if (cleaned) return;
    restoreDirPermissionsSync(trialCwd);
    rmSync(trialCwd, { recursive: true, force: true });
    restoreDirPermissionsSync(trialTmpDir);
    rmSync(trialTmpDir, { recursive: true, force: true });
    cleaned = true;
  };

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    await restoreDirPermissions(trialCwd);
    await rm(trialCwd, { recursive: true, force: true });
    await restoreDirPermissions(trialTmpDir);
    await rm(trialTmpDir, { recursive: true, force: true });
    cleaned = true;
  };

  return { trialCwd, trialTmpDir, cleanup, cleanupSync };
}

function restoreDirPermissionsSync(dir: string): void {
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) return;
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        restoreDirPermissionsSync(join(dir, entry.name));
      }
    }
  } catch {
    // すでに削除済みまたは未作成の場合は無視する。
  }
}

async function restoreDirPermissions(dir: string): Promise<void> {
  try {
    await chmod(dir, 0o700);
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await restoreDirPermissions(join(dir, entry.name));
      }
    }
  } catch {
    // すでに削除済みまたは未作成の場合は無視する。
  }
}

/**
 * 書き込み中は 0600、完了後に 0400（読み取り専用）にしてファイルを配置する（B4s1 §1.5）。
 */
export function writeReadOnlyFileSync(filePath: string, content: string): void {
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(filePath, 0o400);
}

/**
 * 許可リスト方式で子プロセス環境を構築する。
 * 空のマップから組み立て、Runner 本体の環境変数・経路②秘密は一切継承しない。
 */
export function buildChildEnv(options: {
  providerHome: string;
  trialTmpDir: string;
  childPath?: string;
  locale?: string;
  extras?: readonly EnvExtraSpec[];
}): Record<string, string> {
  const providerHome = options.providerHome.trim();
  const trialTmpDir = options.trialTmpDir.trim();
  if (!providerHome || !trialTmpDir) {
    throw new Error("providerHome and trialTmpDir are required");
  }

  const env: Record<string, string> = {};
  env.HOME = providerHome;
  env.PATH = options.childPath?.trim() || DEFAULT_CHILD_PATH;
  const locale = options.locale?.trim() || DEFAULT_CHILD_LOCALE;
  env.LANG = locale;
  env.LC_ALL = locale;
  env.TMPDIR = trialTmpDir;

  for (const extra of options.extras ?? []) {
    if (FORBIDDEN_ENV_KEYS.has(extra.key)) {
      throw new Error(`Forbidden environment variable in allowlist: ${extra.key}`);
    }
    if (extra.value !== undefined) {
      env[extra.key] = extra.value;
    }
  }

  return env;
}

/**
 * 本文中の区切り文字列で区画を閉じられないよう、開始・終了トークンをエスケープする。
 */
export function escapeSectionContent(content: string, boundaryToken: string): string {
  if (!boundaryToken) return content;
  return content.replaceAll(boundaryToken, "[escaped-boundary-token]");
}

const HISTORY_HEADER = "# Confirmed Conversation History";

function serializeHistoryEntryChunk(entry: HistoryEntry): string {
  const boundary = "<<<AI_CHAT_HISTORY_ENTRY>>>";
  const endBoundary = "<<<END_AI_CHAT_HISTORY_ENTRY>>>";
  const speaker =
    entry.sender_type === "ai_member" && entry.sender_member_id
      ? `ai_member:${entry.sender_member_id}`
      : entry.sender_type;
  const escapedBody = escapeSectionContent(
    escapeSectionContent(entry.content_md, boundary),
    endBoundary,
  );
  return [
    `${boundary} turn_seq=${entry.turn_seq} server_seq=${entry.server_seq} role=${entry.sender_type} speaker=${speaker}`,
    escapedBody,
    endBoundary,
    "",
  ].join("\n");
}

function buildStructuredHistory(chunks: readonly string[], droppedCount: number): string {
  const header = [HISTORY_HEADER];
  if (droppedCount > 0) header.push(`[older history omitted: ${droppedCount} entries]`);
  header.push("");
  return `${header.join("\n")}\n${chunks.join("\n")}`;
}

/**
 * 構造化履歴を直列化し、実際に出力へ含まれた entry も併せて返す。
 * maxBytes が指定された場合は全体が上限に収まるよう古い側から entry 単位で丸ごと落とす
 * （entry の途中では切らない）。最新 entry は必ず残すため、それ単体で上限を超える場合は
 * そのまま返す。
 */
export function serializeStructuredHistoryWithInclusion(
  entries: readonly HistoryEntry[],
  maxBytes?: number,
): { text: string; included: readonly HistoryEntry[] } {
  if (entries.length === 0) return { text: "", included: [] };
  const chunks = entries.map(serializeHistoryEntryChunk);
  const full = buildStructuredHistory(chunks, 0);
  if (maxBytes === undefined) return { text: full, included: entries };
  if (utf8ByteLength(full) <= maxBytes) return { text: full, included: entries };
  // 最新 entry は必ず残す。entry が 1 件しかない場合、落とせる entry が無いので
  // 上限を超えていてもそのまま返す（entry の途中では切らない）。
  if (entries.length === 1) return { text: full, included: entries };

  // Entry 単位のバイト数から落とす件数を算出する（結合子 "\n" 1 バイトを含む）。
  const chunkBytes = chunks.map((chunk) => utf8ByteLength(chunk));
  let remainingBytes = chunkBytes.reduce((sum, bytes) => sum + bytes, 0) - (chunkBytes[0] ?? 0);
  const headerBytes = utf8ByteLength(HISTORY_HEADER);
  const fits = (count: number, bytes: number): boolean => {
    const markerBytes = utf8ByteLength(`[older history omitted: ${count} entries]`);
    const separators = chunks.length - count - 1;
    // header 行 + マーカー行 + 空行 + 各区画 + 区画間の結合子。
    return headerBytes + 1 + markerBytes + 1 + 1 + bytes + separators <= maxBytes;
  };
  let dropped = 1;
  while (dropped < entries.length - 1 && !fits(dropped, remainingBytes)) {
    remainingBytes -= chunkBytes[dropped] ?? 0;
    dropped += 1;
  }

  let serialized = buildStructuredHistory(chunks.slice(dropped), dropped);
  // 算術結果の安全確認（通常は 1 回も実行されない）。
  while (dropped < entries.length - 1 && utf8ByteLength(serialized) > maxBytes) {
    dropped += 1;
    serialized = buildStructuredHistory(chunks.slice(dropped), dropped);
  }
  return { text: serialized, included: entries.slice(dropped) };
}

/**
 * 構造化履歴を直列化する。maxBytes が指定された場合は全体が上限に収まるよう
 * 古い側から entry 単位で丸ごと落とす（entry の途中では切らない）。
 * 最新 entry は必ず残すため、それ単体で上限を超える場合はそのまま返す。
 */
export function serializeStructuredHistory(
  entries: readonly HistoryEntry[],
  maxBytes?: number,
): string {
  return serializeStructuredHistoryWithInclusion(entries, maxBytes).text;
}

export function serializeSelectedDocuments(documents: readonly SelectedDocument[]): string {
  if (documents.length === 0) return "";
  const boundary = "<<<AI_CHAT_DOCUMENT>>>";
  const endBoundary = "<<<END_AI_CHAT_DOCUMENT>>>";
  const lines: string[] = ["# Selected Reference Documents", ""];
  for (const doc of documents) {
    const escapedBody = escapeSectionContent(
      escapeSectionContent(doc.contentMd, boundary),
      endBoundary,
    );
    const versionPart = doc.version ? ` version=${doc.version}` : "";
    lines.push(`${boundary} id=${doc.id} name=${JSON.stringify(doc.displayName)}${versionPart}`);
    lines.push(escapedBody);
    lines.push(endBoundary);
    lines.push("");
  }
  return lines.join("\n");
}

export function serializeAuxiliaryContext(aux: AuxiliaryContext | undefined): string {
  if (!aux) return "";
  const boundary = "<<<AI_CHAT_AUXILIARY_CONTEXT>>>";
  const endBoundary = "<<<END_AI_CHAT_AUXILIARY_CONTEXT>>>";
  const escapeAux = (text: string) =>
    escapeSectionContent(escapeSectionContent(text, boundary), endBoundary);

  const blocks: string[] = [];

  if (aux.root_message) {
    const root = aux.root_message;
    const speaker =
      root.sender_type === "ai_member" && root.sender_member_id
        ? `ai_member:${root.sender_member_id}`
        : root.sender_type;
    blocks.push(
      `## Thread Root Message (id=${root.id} speaker=${speaker})\n${escapeAux(root.content_md)}`,
    );
  }

  if (aux.project_documents && aux.project_documents.length > 0) {
    const docBlocks = aux.project_documents.map(
      (doc) =>
        `### Document id=${doc.id} title=${JSON.stringify(escapeAux(doc.title))} updated_at=${doc.updated_at}\n${escapeAux(doc.content_md)}`,
    );
    blocks.push(`## Project Reference Documents\n\n${docBlocks.join("\n\n")}`);
  }

  if (aux.cross_reference_pack && aux.cross_reference_pack.length > 0) {
    const projBlocks = aux.cross_reference_pack.map((entry) => {
      const lines: string[] = [
        `### Project id=${entry.project.id} name=${JSON.stringify(escapeAux(entry.project.name))}`,
      ];
      if (entry.project.description) {
        lines.push(`Description: ${escapeAux(entry.project.description)}`);
      }
      lines.push(`Tasks counts: ${JSON.stringify(entry.tasks.counts_by_status)}`);
      for (const task of entry.tasks.items) {
        lines.push(
          `- Task id=${task.id} status=${task.status} owner=${task.owner_type} title=${JSON.stringify(escapeAux(task.title))}`,
        );
      }
      for (const doc of entry.documents) {
        const summaryPart = doc.summary ? ` summary=${JSON.stringify(escapeAux(doc.summary))}` : "";
        lines.push(
          `- Document id=${doc.id} title=${JSON.stringify(escapeAux(doc.title))} updated_at=${doc.updated_at}${summaryPart}`,
        );
      }
      return lines.join("\n");
    });
    blocks.push(`## Cross-Project Reference Pack\n\n${projBlocks.join("\n\n")}`);
  }

  const lessons = aux.lessons;
  if (lessons && (lessons.index.length > 0 || lessons.auto.length > 0)) {
    const sections = ["## Project Lessons"];
    // Opaque inline fields stay unquoted, but cannot introduce another physical index line.
    const inline = (value: string) => JSON.stringify(escapeAux(value)).slice(1, -1);
    if (lessons.index.length > 0) {
      // Stable sort a copy: null first, then topic ascending; retain Worker order within a topic.
      const index = [...lessons.index].sort((a, b) => {
        if (a.topic === b.topic) return 0;
        if (a.topic === null) return -1;
        if (b.topic === null) return 1;
        return a.topic < b.topic ? -1 : 1;
      });
      const rows = index.map((item) => {
        const topic = item.topic === null ? "" : ` topic=${inline(item.topic)}`;
        const summary =
          item.summary === null ? "" : ` summary=${JSON.stringify(escapeAux(item.summary))}`;
        return `- id=${inline(item.id)} revision=${item.revision} category=${inline(item.category)}${topic} title=${JSON.stringify(escapeAux(item.title))}${summary}`;
      });
      sections.push(`### Lesson Index\n${rows.join("\n")}`);
    }
    if (lessons.auto.length > 0) {
      const bodies = lessons.auto.map(
        (item) =>
          `#### Lesson id=${inline(item.id)} revision=${item.revision} title=${JSON.stringify(escapeAux(item.title))}\n${escapeAux(item.content_md)}`,
      );
      sections.push(`### Auto-Included Lessons\n\n${bodies.join("\n\n")}`);
    }
    blocks.push(sections.join("\n\n"));
  }

  if (blocks.length === 0) return "";
  return `${boundary}\n# Auxiliary Context\n\n${blocks.join("\n\n")}\n${endBoundary}`;
}

export function serializeCurrentTurn(entry: HistoryEntry): string {
  const boundary = "<<<AI_CHAT_CURRENT_TURN>>>";
  const endBoundary = "<<<END_AI_CHAT_CURRENT_TURN>>>";
  const escapedBody = escapeSectionContent(
    escapeSectionContent(entry.content_md, boundary),
    endBoundary,
  );
  return `${boundary}\n${escapedBody}\n${endBoundary}`;
}

export type PreSendMeasurementInput = {
  historyBytes: number;
  auxiliaryBytes?: number;
  historyLimitBytes: number;
  checkHistory: boolean;
  currentTurnBytes: number;
  currentTurnLimitBytes: number;
  totalBudgetBytes: number;
  totalBudgetLimitBytes: number;
  transportBytes: number;
  transportLimitBytes: number;
  unit?: MeasurementUnit;
};

export type PreSendMeasurementResult =
  | {
      ok: true;
      measurements: readonly MeasurementEntry[];
    }
  | {
      ok: false;
      measurements: readonly MeasurementEntry[];
      outcome: Extract<ExecutionOutcome, { kind: "failed" }>;
    };

/**
 * 送信前計測（4区分）を評価し、優先順位に従って失敗材料を返す（B4s1 §1.5 補強反映）。
 * 優先順位：
 * 1. SESSION_UNRESUMABLE（履歴再構成上限超過）
 * 2. INPUT_LIMIT_EXCEEDED（現ターン単独超過）
 * 3. INPUT_LIMIT_EXCEEDED（全体予算超過 / 搬送上限超過）
 */
export function evaluatePreSendMeasurements(
  input: PreSendMeasurementInput,
): PreSendMeasurementResult {
  const unit: MeasurementUnit = input.unit ?? "utf8_bytes";
  const auxiliaryBytes = input.auxiliaryBytes ?? 0;
  const combinedHistoryBytes = input.historyBytes + auxiliaryBytes;
  const checkHistoryOrAux = input.checkHistory || auxiliaryBytes > 0;
  const historyEntry: MeasurementEntry = {
    category: "history_reconstruction",
    measured: combinedHistoryBytes,
    limit: input.historyLimitBytes,
    unit,
    exceeded: checkHistoryOrAux && combinedHistoryBytes > input.historyLimitBytes,
  };
  const currentTurnEntry: MeasurementEntry = {
    category: "current_turn",
    measured: input.currentTurnBytes,
    limit: input.currentTurnLimitBytes,
    unit,
    exceeded: input.currentTurnBytes > input.currentTurnLimitBytes,
  };
  const totalBudgetEntry: MeasurementEntry = {
    category: "total_budget",
    measured: input.totalBudgetBytes,
    limit: input.totalBudgetLimitBytes,
    unit,
    exceeded: input.totalBudgetBytes > input.totalBudgetLimitBytes,
  };
  const transportEntry: MeasurementEntry = {
    category: "transport_limit",
    measured: input.transportBytes,
    limit: input.transportLimitBytes,
    unit,
    exceeded: input.transportBytes > input.transportLimitBytes,
  };

  const measurements: readonly MeasurementEntry[] = [
    historyEntry,
    currentTurnEntry,
    totalBudgetEntry,
    transportEntry,
  ];

  const makeFailure = (
    entry: MeasurementEntry,
    errorCode: string,
    reason: string,
  ): PreSendMeasurementResult => {
    const breakdown: MeasurementBreakdown = {
      history: input.historyBytes,
      auxiliary: auxiliaryBytes,
      limit: entry.limit,
      unit: entry.unit,
    };
    return {
      ok: false,
      measurements,
      outcome: {
        kind: "failed",
        errorCode,
        errorMessage: formatFailureDiagnostic({
          stage: "prepare",
          reason,
          side_effect: "confirmed_not_started",
          child: "not_started",
          measurement: {
            category: entry.category,
            measured: entry.measured,
            limit: entry.limit,
            unit: entry.unit,
            breakdown,
          },
        }),
        sessionDirty: false,
        outcomeUnknown: false,
        partialContentMd: null,
        limitBreakdown: breakdown,
      },
    };
  };

  if (historyEntry.exceeded) {
    return makeFailure(historyEntry, "SESSION_UNRESUMABLE", "history_limit_exceeded");
  }
  if (currentTurnEntry.exceeded) {
    return makeFailure(currentTurnEntry, "INPUT_LIMIT_EXCEEDED", "current_turn_limit_exceeded");
  }
  if (totalBudgetEntry.exceeded) {
    return makeFailure(totalBudgetEntry, "INPUT_LIMIT_EXCEEDED", "total_budget_exceeded");
  }
  if (transportEntry.exceeded) {
    return makeFailure(transportEntry, "INPUT_LIMIT_EXCEEDED", "transport_limit_exceeded");
  }

  return { ok: true, measurements };
}

/**
 * 起動前に失敗が確定した場合の ExecutionHandle（子プロセス未起動）。
 */
export function immediateFailureHandle(
  outcome: Extract<ExecutionOutcome, { kind: "failed" }>,
): ExecutionHandle {
  return {
    completion: Promise.resolve(outcome),
    partialContent: () => null,
    stop: async () => "exited",
  };
}

/**
 * processExecutionHandle をラップし、子プロセスの停止確認後にのみ試行 cwd を削除する。
 */
export function managedProcessHandle(
  child: ChildProcess,
  completion: Promise<ExecutionOutcome>,
  partialContent: () => string | null,
  cleanup: () => Promise<void>,
): ExecutionHandle {
  const base = processExecutionHandle(child, completion, partialContent);
  let cleaned = false;
  let inFlightCleanup: Promise<void> | undefined;
  const runCleanup = (): Promise<void> => {
    if (cleaned) return Promise.resolve();
    if (!inFlightCleanup) {
      inFlightCleanup = cleanup()
        .then(() => {
          cleaned = true;
        })
        .catch(() => undefined)
        .finally(() => {
          inFlightCleanup = undefined;
        });
    }
    return inFlightCleanup;
  };

  return {
    pid: base.pid,
    pgid: base.pgid,
    completion: base.completion.then(async (outcome) => {
      // 正常・異常終了ともに、子プロセスグループの消滅を確認できた場合のみ削除する。
      const exitStatus = await base.stop(0, 0);
      if (exitStatus === "exited") {
        await runCleanup();
      }
      return outcome;
    }),
    partialContent: base.partialContent,
    async stop(graceMs, confirmMs) {
      const status = await base.stop(graceMs, confirmMs);
      if (status === "exited") {
        await runCleanup();
      }
      return status;
    },
  };
}

/**
 * 通常ファイル（シンボリックリンク不可）で読み取り可能かを検証する。
 */
export function isReadableRegularFile(filePath: string): boolean {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile()) return false;
    accessSync(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 実行ファイルが通常ファイルとして存在し実行可能かを検証する（シンボリックリンク先も許容）。
 */
export function isExecutableFile(filePath: string): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 数値トークン使用量を正規化する（0 は有効値、非負整数以外は undefined）。
 */
export function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  return undefined;
}
