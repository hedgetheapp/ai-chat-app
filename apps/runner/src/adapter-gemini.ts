import { spawn } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExecutionHandle, ExecutionOutcome, ProviderAdapter } from "./adapter";
import {
  buildChildEnv,
  buildPreparationFailure,
  createTrialWorkspace,
  DEFAULT_ARG_TRANSPORT_LIMIT_BYTES,
  DEFAULT_CURRENT_TURN_LIMIT_BYTES,
  DEFAULT_HISTORY_LIMIT_BYTES,
  DEFAULT_TOTAL_BUDGET_BYTES,
  type EnvExtraSpec,
  evaluatePreSendMeasurements,
  extractTurnInput,
  formatFailureDiagnostic,
  immediateFailureHandle,
  isExecutableFile,
  isReadableRegularFile,
  isSafeInternalIdentifier,
  managedProcessHandle,
  type SelectedDocument,
  serializeAuxiliaryContext,
  serializeCurrentTurn,
  serializeStructuredHistory,
  toNonNegativeInt,
  utf8ByteLength,
  writeReadOnlyFileSync,
} from "./adapter-runtime";
import type { FullHistoryResult, SessionOutcome } from "./worker-api";

export type GeminiAgyAdapterOptions = {
  /** agy 実行ファイルの絶対パス（Runner 管理の接続定義から解決）。 */
  binaryPath: string;
  /** gemini_agy 専用ホームディレクトリ（OAuth・継続 DB を格納、試行削除の対象外）。 */
  providerHome: string;
  /** 試行 cwd を作成する Runner 管理ルート。 */
  trialRootDir: string;
  /** 総時間予算（ms）。--print-timeout はこの範囲内に収める。 */
  timeoutMs: number;
  /** 上流からの受信がこの時間（ms）途絶えたら打ち切る。未指定時は 60_000。 */
  streamSilenceMs?: number;
  /** 子プロセス用の固定 PATH。 */
  childPath?: string;
  /** 子プロセス用の固定ロケール。 */
  locale?: string;
  /** 宣言された追加環境変数（例: Runner 設定由来の egress プロキシ）。 */
  envExtras?: readonly EnvExtraSpec[];
  /** 計測上限（受付スナップショットまたは接続定義の固定値）。 */
  limits?: {
    historyBytes?: number;
    currentTurnBytes?: number;
    totalBudgetBytes?: number;
    transportBytes?: number;
  };
  /** B5/B6 の選定済み資料を受け取る拡張口（T-11 では既定で空）。 */
  documents?: readonly SelectedDocument[];
};

/**
 * gemini_agy 固有の追加環境変数定義。
 * 現時点では共通候補（HOME / PATH / LANG / LC_ALL / TMPDIR）以外の追加キーは不要。
 */
export const GEMINI_ENV_EXTRAS: readonly EnvExtraSpec[] = [];

const KNOWN_GEMINI_PROVIDER_STATUSES = new Set([
  "SUCCESS",
  "ERROR",
  "AUTH_REQUIRED",
  "UNAUTHENTICATED",
  "TIMEOUT",
  "DEADLINE_EXCEEDED",
]);

function sanitizeGeminiProviderStatus(status: string | null): string | null {
  if (status === null) return null;
  return KNOWN_GEMINI_PROVIDER_STATUSES.has(status) ? status : "UNKNOWN";
}

type ParsedGeminiStream = {
  conversationId: string | null;
  actualModel: string | null;
  usage: SessionOutcome["usage"];
  resultStatus: string | null;
  resultText: string | null;
  accumulatedText: string;
  authRequired: boolean;
  timedOut: boolean;
  parseErrors: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function extractUsage(raw: unknown): SessionOutcome["usage"] {
  const obj = asRecord(raw);
  if (!obj) return null;
  const input_tokens = toNonNegativeInt(obj.input_tokens);
  const output_tokens = toNonNegativeInt(obj.output_tokens);
  const thinking_tokens = toNonNegativeInt(obj.thinking_tokens);
  const total_tokens = toNonNegativeInt(obj.total_tokens);
  if (
    input_tokens === undefined &&
    output_tokens === undefined &&
    thinking_tokens === undefined &&
    total_tokens === undefined
  ) {
    return null;
  }
  return {
    ...(input_tokens !== undefined ? { input_tokens } : {}),
    ...(output_tokens !== undefined ? { output_tokens } : {}),
    ...(thinking_tokens !== undefined ? { thinking_tokens } : {}),
    ...(total_tokens !== undefined ? { total_tokens } : {}),
  };
}

function parseGeminiEventLine(line: string, state: ParsedGeminiStream): void {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    state.parseErrors += 1;
    return;
  }
  const record = asRecord(parsed);
  if (!record) {
    state.parseErrors += 1;
    return;
  }

  const eventName = typeof record.event === "string" ? record.event : null;
  if (eventName === "init") {
    const convId = asNonEmptyString(record.conversation_id);
    if (convId) state.conversationId = convId;
    const initObj = asRecord(record.init);
    if (initObj) {
      const model = asNonEmptyString(initObj.model);
      if (model) state.actualModel = model;
    }
    return;
  }

  if (eventName === "step_update") {
    const stepUpdate = asRecord(record.step_update);
    if (!stepUpdate) return;
    if (stepUpdate.step_type === "agent_response" && typeof stepUpdate.text_delta === "string") {
      state.accumulatedText += stepUpdate.text_delta;
    }
    const usage = extractUsage(stepUpdate.usage);
    if (usage) state.usage = usage;
    return;
  }

  if (eventName === "result") {
    const resultObj = asRecord(record.result);
    if (!resultObj) return;
    const convId = asNonEmptyString(resultObj.conversation_id);
    if (convId) state.conversationId = convId;
    const status = asNonEmptyString(resultObj.status);
    if (status) {
      state.resultStatus = status;
      if (status === "AUTH_REQUIRED" || status === "UNAUTHENTICATED") {
        state.authRequired = true;
      }
      if (status === "TIMEOUT" || status === "DEADLINE_EXCEEDED") {
        state.timedOut = true;
      }
    }
    if (typeof resultObj.response === "string") {
      state.resultText = resultObj.response;
    }
    const usage = extractUsage(resultObj.usage);
    if (usage) state.usage = usage;
  }
}

function measureArgvAndEnvBytes(
  binaryPath: string,
  args: readonly string[],
  env: Record<string, string>,
): number {
  let total = utf8ByteLength(binaryPath) + 1;
  for (const arg of args) {
    total += utf8ByteLength(arg) + 1;
  }
  for (const [key, value] of Object.entries(env)) {
    total += utf8ByteLength(key) + 1 + utf8ByteLength(value) + 1;
  }
  return total;
}

/**
 * agy 継続実体（~/.gemini/antigravity-cli/conversations/<provider_session_id>.db）の存在確認。
 */
export function verifyGeminiSessionDb(providerHome: string, providerSessionId: string): boolean {
  if (!isSafeInternalIdentifier(providerSessionId)) return false;
  const dbPath = join(
    providerHome,
    ".gemini",
    "antigravity-cli",
    "conversations",
    `${providerSessionId}.db`,
  );
  return isReadableRegularFile(dbPath);
}

// Both spawn providers use the same fail-closed transition. The legacy ExecutionInput
// predates U-R3; only its optional history-fetch capability is needed here.
export type SpawnHistoryInput = Omit<Parameters<ProviderAdapter["start"]>[0], "contextFetch"> & {
  contextFetch?: { fetchFullHistory(): Promise<FullHistoryResult> };
};

export function guardSpawnHistory(
  input: SpawnHistoryInput,
  verifyLocal: (id: string) => boolean,
  startPrepared: (
    input: SpawnHistoryInput,
    verifiedId?: string | null,
    fetched?: boolean,
  ) => ExecutionHandle,
): ExecutionHandle {
  const { claim, contextFetch } = input;
  const { history_transfer: transfer, ...plan } = claim.session_plan;
  if (transfer?.mode !== "delta_verified") return startPrepared(input);
  if (!contextFetch || typeof contextFetch.fetchFullHistory !== "function")
    return immediateFailureHandle(buildPreparationFailure("history_fetch_unavailable"));

  const id = plan.provider_session_id;
  if (
    transfer.delta_entry_count === 0 &&
    plan.mode === "reuse_provider_session" &&
    typeof id === "string" &&
    id.length > 0 &&
    verifyLocal(id)
  ) {
    // Pass the actual verification result through; never re-decide reuse as unguarded fresh.
    return startPrepared(input, id);
  }

  // A fetch can outlive a cancellation or lease. A stopped handle must never start a late child.
  let child: ExecutionHandle | undefined;
  let stopped = false;
  let cancelPending!: (outcome: ExecutionOutcome) => void;
  const cancelled = new Promise<ExecutionOutcome>((resolve) => {
    cancelPending = resolve;
  });
  const pendingStop = () => buildPreparationFailure("history_preparation_stopped");
  const listeners = new Set<(pid: number, pgid?: number) => void>();
  const launch = async (): Promise<ExecutionOutcome> => {
    let result: FullHistoryResult;
    try {
      result = await contextFetch.fetchFullHistory();
    } catch {
      return buildPreparationFailure("history_fetch_failed");
    }
    if (stopped) return pendingStop();
    if (result.kind !== "ok") {
      return buildPreparationFailure(
        result.kind === "too_large" ? "history_entry_too_large" : "history_fetch_failed",
      );
    }
    const base = transfer.base_entry_ids;
    const entries = result.entries;
    if (
      entries.length !== base.length + 1 ||
      base.includes(claim.job.message_id) ||
      !base.every((key, index) => entries[index]?.id === key) ||
      entries.at(-1)?.id !== claim.job.message_id
    ) {
      return buildPreparationFailure("history_identity_mismatch");
    }
    child = startPrepared(
      {
        ...input,
        claim: {
          ...claim,
          confirmed_history: entries,
          session_plan: { ...plan, mode: "fresh_with_history", provider_session_id: null },
        },
      },
      null,
      true,
    );
    if (child.pid !== undefined) {
      for (const listener of listeners) listener(child.pid, child.pgid);
    }
    listeners.clear();
    return child.completion;
  };
  return {
    get pid() {
      return child?.pid;
    },
    get pgid() {
      return child?.pgid;
    },
    onChildStarted(listener) {
      if (child?.pid !== undefined) listener(child.pid, child.pgid);
      else if (!stopped && !child) listeners.add(listener);
    },
    completion: Promise.race([launch(), cancelled]),
    partialContent: () => child?.partialContent() ?? null,
    cancellationOutcomeUnknown: () => (child ? child.cancellationOutcomeUnknown?.() : false),
    stop(graceMs, confirmMs) {
      if (child) return child.stop(graceMs, confirmMs);
      stopped = true;
      listeners.clear();
      cancelPending(pendingStop());
      return Promise.resolve("exited");
    },
  };
}

export class GeminiAgyAdapter implements ProviderAdapter {
  readonly providerId = "gemini_agy";

  constructor(private readonly options: GeminiAgyAdapterOptions) {}

  start(input: SpawnHistoryInput): ExecutionHandle {
    return guardSpawnHistory(
      input,
      (id) => verifyGeminiSessionDb(this.options.providerHome, id),
      (ready, verifiedId, fetched) => this.startPrepared(ready, verifiedId, fetched),
    );
  }

  private startPrepared(
    input: SpawnHistoryInput,
    verifiedId?: string | null,
    fetched = false,
  ): ExecutionHandle {
    const { claim } = input;
    const { job } = claim;

    // 1. 現ターン入力と先行履歴の抽出（現ターン欠落時は起動せず失敗材料を返す）
    const extracted = extractTurnInput(claim);
    if (!extracted.ok) {
      return immediateFailureHandle(extracted.outcome);
    }

    // 2. effective_model の必須確認（CLI 既定への黙示フォールバックを禁止）
    const effectiveModel = job.effective_model?.trim() ?? "";
    if (effectiveModel.length === 0) {
      return immediateFailureHandle(buildPreparationFailure("effective_model_missing"));
    }

    // 3. 実行ファイルの解決確認（未起動・未送信の準備失敗）
    if (!this.options.binaryPath.trim() || !isExecutableFile(this.options.binaryPath)) {
      return immediateFailureHandle(buildPreparationFailure("binary_not_found"));
    }

    // 3. 起動直前の継続セッション検証（専用ホーム配下の .db が読み取り可能な通常ファイルか）
    const requestedReuse =
      claim.session_plan.mode === "reuse_provider_session" &&
      typeof claim.session_plan.provider_session_id === "string" &&
      claim.session_plan.provider_session_id.length > 0;
    const verifiedSessionId =
      verifiedId !== undefined
        ? verifiedId
        : requestedReuse &&
            claim.session_plan.provider_session_id !== null &&
            verifyGeminiSessionDb(this.options.providerHome, claim.session_plan.provider_session_id)
          ? claim.session_plan.provider_session_id
          : null;

    const effectiveMode = verifiedSessionId
      ? "reuse_provider_session"
      : fetched || requestedReuse || extracted.priorHistory.length > 0
        ? "fresh_with_history"
        : "fresh_initial";

    // 4. 試行 cwd・環境・配置ファイルの準備（失敗時は未起動・未送信として即座に後片付け）
    let workspace: ReturnType<typeof createTrialWorkspace> | undefined;
    try {
      workspace = createTrialWorkspace({
        trialRootDir: this.options.trialRootDir,
        connectionKey: this.providerId,
        memberId: job.target_member_id,
        jobId: job.id,
        attemptGeneration: claim.attempt_generation,
      });

      // 権限制限設定：permissions.allow をゼロ化した Runner 生成設定を試行 cwd に配置する。
      // VM の AppArmor 制約のため agy --sandbox は使用しない（B4s1 §1.4）。
      const settingsPath = join(workspace.trialCwd, ".agy-settings.json");
      writeReadOnlyFileSync(settingsPath, JSON.stringify({ permissions: { allow: [] } }, null, 2));

      // メンバーエミュレーション：
      // agy は AGENTS.md と GEMINI.md の両方を読み込むため、重複適用を防ぐ目的で
      // カスタムプロンプトは GEMINI.md にのみ配置し、AGENTS.md は生成しない。
      if (job.effective_custom_prompt && job.effective_custom_prompt.trim().length > 0) {
        writeReadOnlyFileSync(join(workspace.trialCwd, "GEMINI.md"), job.effective_custom_prompt);
      }

      // 履歴・資料の配置（読み取り専用）と送信前計測（4区分）
      const documents = this.options.documents ?? [];
      const needHistoryFile =
        effectiveMode !== "reuse_provider_session" && extracted.priorHistory.length > 0;
      const serializedHistory = needHistoryFile
        ? serializeStructuredHistory(extracted.priorHistory)
        : "";
      const serializedAuxiliary = serializeAuxiliaryContext(claim.auxiliary_context);
      const needAuxiliaryFile = serializedAuxiliary.length > 0;
      const serializedCurrentTurn = serializeCurrentTurn(extracted.currentTurn);

      const stagedReferences: string[] = [];
      let documentsTotalBytes = 0;

      if (needHistoryFile || needAuxiliaryFile || documents.length > 0) {
        const contextDir = join(workspace.trialCwd, "context");
        mkdirSync(contextDir, { recursive: true, mode: 0o700 });

        if (needHistoryFile) {
          writeReadOnlyFileSync(join(contextDir, "history.md"), serializedHistory);
          stagedReferences.push("context/history.md (confirmed conversation history)");
        }

        if (needAuxiliaryFile) {
          writeReadOnlyFileSync(join(contextDir, "auxiliary.md"), serializedAuxiliary);
          stagedReferences.push("context/auxiliary.md (auxiliary context)");
        }

        for (let idx = 0; idx < documents.length; idx += 1) {
          const doc = documents[idx];
          if (!doc) continue;
          const fileName = `doc-${String(idx + 1).padStart(3, "0")}.md`;
          const header = `# Document: ${doc.displayName}\n\n`;
          const fileContent = `${header}${doc.contentMd}`;
          documentsTotalBytes += utf8ByteLength(fileContent);
          writeReadOnlyFileSync(join(contextDir, fileName), fileContent);
          stagedReferences.push(`context/${fileName} (${doc.displayName})`);
        }

        chmodSync(contextDir, 0o500);
      }

      const promptParts: string[] = [];
      if (stagedReferences.length > 0) {
        promptParts.push(
          "Reference files staged in this workspace (read-only):",
          ...stagedReferences.map((ref) => `- ${ref}`),
          "",
        );
      }
      promptParts.push(serializedCurrentTurn);
      const promptText = promptParts.join("\n");

      const env = buildChildEnv({
        providerHome: this.options.providerHome,
        trialTmpDir: workspace.trialTmpDir,
        childPath: this.options.childPath,
        locale: this.options.locale,
        extras: [...GEMINI_ENV_EXTRAS, ...(this.options.envExtras ?? [])],
      });

      const printTimeoutSec = Math.max(1, Math.floor(this.options.timeoutMs / 1_000));
      const args: string[] = [
        "--output-format",
        "stream-json",
        "--settings",
        settingsPath,
        "--print-timeout",
        `${printTimeoutSec}s`,
        "--model",
        effectiveModel,
      ];
      if (job.effective_effort && job.effective_effort.trim().length > 0) {
        args.push("--effort", job.effective_effort.trim());
      }
      if (verifiedSessionId) {
        args.push("--conversation", verifiedSessionId);
      }
      args.push("--print", promptText);

      // B4s1 §1.5 補強反映：ファイル渡し資料は参照文字列長ではなく実ファイルサイズで計測する。
      const historyBytes = utf8ByteLength(serializedHistory);
      const auxiliaryBytes = utf8ByteLength(serializedAuxiliary);
      const currentTurnBytes = utf8ByteLength(serializedCurrentTurn);
      const totalBudgetBytes =
        historyBytes + auxiliaryBytes + documentsTotalBytes + currentTurnBytes;
      const transportBytes = measureArgvAndEnvBytes(this.options.binaryPath, args, env);

      const measurement = evaluatePreSendMeasurements({
        historyBytes,
        auxiliaryBytes,
        historyLimitBytes: this.options.limits?.historyBytes ?? DEFAULT_HISTORY_LIMIT_BYTES,
        checkHistory: needHistoryFile,
        currentTurnBytes,
        currentTurnLimitBytes:
          this.options.limits?.currentTurnBytes ?? DEFAULT_CURRENT_TURN_LIMIT_BYTES,
        totalBudgetBytes,
        totalBudgetLimitBytes: this.options.limits?.totalBudgetBytes ?? DEFAULT_TOTAL_BUDGET_BYTES,
        transportBytes,
        transportLimitBytes:
          this.options.limits?.transportBytes ?? DEFAULT_ARG_TRANSPORT_LIMIT_BYTES,
      });

      if (!measurement.ok) {
        workspace.cleanupSync();
        return immediateFailureHandle(measurement.outcome);
      }

      // 5. 子プロセス起動（シェル非経由、専用 HOME、試行 cwd）
      const child = spawn(this.options.binaryPath, args, {
        cwd: workspace.trialCwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const streamState: ParsedGeminiStream = {
        conversationId: null,
        actualModel: null,
        usage: null,
        resultStatus: null,
        resultText: null,
        accumulatedText: "",
        authRequired: false,
        timedOut: false,
        parseErrors: 0,
      };

      let stdoutBuffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuffer += chunk;
        let newlineIdx = stdoutBuffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = stdoutBuffer.slice(0, newlineIdx);
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          parseGeminiEventLine(line, streamState);
          newlineIdx = stdoutBuffer.indexOf("\n");
        }
      });

      // stderr は診断へ未加工転記せずドレインのみ行う。
      child.stderr.resume();

      const partialContent = (): string | null => {
        const current = streamState.resultText ?? streamState.accumulatedText;
        return current.length > 0 ? current : null;
      };

      const completion = new Promise<ExecutionOutcome>((resolve) => {
        let settled = false;
        const finish = (outcome: ExecutionOutcome) => {
          if (settled) return;
          settled = true;
          resolve(outcome);
        };

        child.once("error", () => {
          const notStarted = child.pid === undefined;
          finish({
            kind: "failed",
            errorCode: "CLI_INCOMPATIBLE",
            errorMessage: formatFailureDiagnostic({
              stage: "launch",
              reason: "spawn_error",
              side_effect: notStarted ? "confirmed_not_started" : "unknown",
              child: notStarted ? "not_started" : "unconfirmed",
            }),
            sessionDirty: !notStarted,
            outcomeUnknown: !notStarted,
            partialContentMd: null,
          });
        });

        child.once("close", (code, signal) => {
          if (stdoutBuffer.length > 0) {
            parseGeminiEventLine(stdoutBuffer, streamState);
            stdoutBuffer = "";
          }

          const finalText = streamState.resultText ?? streamState.accumulatedText;
          const hasNonEmptyResponse = finalText.trim().length > 0;
          const succeeded =
            code === 0 &&
            signal === null &&
            streamState.resultStatus === "SUCCESS" &&
            hasNonEmptyResponse;

          if (succeeded) {
            const sessionOutcome: SessionOutcome = {
              mode: effectiveMode,
              provider_session_id:
                streamState.conversationId ??
                (effectiveMode === "reuse_provider_session" ? verifiedSessionId : null),
              actual_model: streamState.actualModel,
              usage: streamState.usage,
            };
            finish({
              kind: "completed",
              contentMd: finalText,
              sessionOutcome,
              partialContentMd: finalText,
            });
            return;
          }

          const errorCode = streamState.authRequired
            ? "PROVIDER_AUTH_REQUIRED"
            : streamState.timedOut
              ? "CLI_TIMEOUT"
              : "CLI_RESPONSE_INVALID";
          const reason = streamState.authRequired
            ? "auth_required"
            : streamState.timedOut
              ? "print_timeout"
              : code !== 0 || signal !== null
                ? "non_zero_exit"
                : streamState.resultStatus !== "SUCCESS"
                  ? "status_not_success"
                  : "empty_response";

          finish({
            kind: "failed",
            errorCode,
            errorMessage: formatFailureDiagnostic({
              stage: "collect",
              reason,
              side_effect: "unknown",
              child: "exited",
              exit_code: code,
              signal,
              provider_status: sanitizeGeminiProviderStatus(streamState.resultStatus),
            }),
            sessionDirty: true,
            outcomeUnknown: streamState.timedOut || signal !== null,
            partialContentMd: partialContent(),
          });
        });
      });

      return managedProcessHandle(child, completion, partialContent, workspace.cleanup);
    } catch {
      workspace?.cleanupSync();
      return immediateFailureHandle(buildPreparationFailure("isolation_prepare_failed"));
    }
  }
}
