import { spawn } from "node:child_process";
import { closeSync, type Dirent, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import type { ExecutionHandle, ExecutionOutcome, ProviderAdapter } from "./adapter";
import { guardSpawnHistory, type SpawnHistoryInput } from "./adapter-gemini";
import {
  buildChildEnv,
  buildPreparationFailure,
  createTrialWorkspace,
  DEFAULT_CURRENT_TURN_LIMIT_BYTES,
  DEFAULT_HISTORY_LIMIT_BYTES,
  DEFAULT_STDIN_TRANSPORT_LIMIT_BYTES,
  DEFAULT_TOTAL_BUDGET_BYTES,
  type EnvExtraSpec,
  evaluatePreSendMeasurements,
  extractTurnInput,
  formatFailureDiagnostic,
  immediateFailureHandle,
  isExecutableFile,
  isReadableRegularFile,
  managedProcessHandle,
  type SelectedDocument,
  serializeAuxiliaryContext,
  serializeCurrentTurn,
  serializeSelectedDocuments,
  serializeStructuredHistory,
  toNonNegativeInt,
  utf8ByteLength,
  writeReadOnlyFileSync,
} from "./adapter-runtime";
import type { SessionOutcome } from "./worker-api";

export type CodexExecAdapterOptions = {
  /** CODEX_BIN または既定の恒常配置（~/workspace/tools/codex/codex）から解決した実行ファイルパス。 */
  binaryPath: string;
  /** codex_exec 専用ホームディレクトリ（認証・~/.codex/sessions を格納、試行削除の対象外）。 */
  providerHome: string;
  /** 試行 cwd を作成する Runner 管理ルート。 */
  trialRootDir: string;
  /** 総時間予算（ms）。 */
  timeoutMs: number;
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
 * codex_exec のサンドボックスモード。
 * `codex exec --help` の選択肢（read-only / workspace-write / danger-full-access）のうち、
 * 読み取り中心の最小権限である `read-only` を採用する（B4s1 §1.4）。
 */
export const CODEX_SANDBOX_MODE = "read-only" as const;

/**
 * codex_exec 固有の追加環境変数定義。
 * 現時点では共通候補（HOME / PATH / LANG / LC_ALL / TMPDIR）以外の追加キーは不要。
 * CODEX_BIN は Runner 側の実行ファイル解決にのみ使い、子プロセスへは渡さない（B4s1 §1.4）。
 */
export const CODEX_ENV_EXTRAS: readonly EnvExtraSpec[] = [];

const ROLLOUT_HEADER_SCAN_BYTES = 65_536;
const MAX_ROLLOUT_DEPTH = 6;

type ParsedCodexStream = {
  threadId: string | null;
  actualModel: string | null;
  usage: SessionOutcome["usage"];
  hasErrorEvent: boolean;
  errorStatus: string | null;
  authRequired: boolean;
  messages: string[];
  latestPartial: string | null;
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

function extractCodexUsage(raw: unknown): SessionOutcome["usage"] {
  const obj = asRecord(raw);
  if (!obj) return null;
  const input_tokens = toNonNegativeInt(obj.input_tokens);
  const output_tokens = toNonNegativeInt(obj.output_tokens);
  const thinking_tokens =
    toNonNegativeInt(obj.thinking_tokens) ?? toNonNegativeInt(obj.reasoning_tokens);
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

function rolloutFileMatchesThreadId(filePath: string, targetThreadId: string): boolean {
  if (!isReadableRegularFile(filePath)) return false;

  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(ROLLOUT_HEADER_SCAN_BYTES);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead <= 0) return false;
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const lines = text.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const record = asRecord(parsed);
      if (!record) continue;

      if (record.type === "session_meta") {
        const payload = asRecord(record.payload);
        return payload?.id === targetThreadId;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * 専用ホーム配下の ~/.codex/sessions/（日付別サブディレクトリを含む）を走査し、
 * rollout JSONL のセッションメタデータから thread_id の完全一致を確認する（B4s2 §2.5）。
 */
export function verifyCodexRolloutThreadId(providerHome: string, targetThreadId: string): boolean {
  if (!targetThreadId.trim()) return false;
  const sessionsRoot = join(providerHome, ".codex", "sessions");

  const scanDir = (dir: string, depth: number): boolean => {
    if (depth > MAX_ROLLOUT_DEPTH) return false;
    let entries: Dirent[];
    try {
      const stat = lstatSync(dir);
      if (!stat.isDirectory()) return false;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (scanDir(fullPath, depth + 1)) return true;
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        if (rolloutFileMatchesThreadId(fullPath, targetThreadId)) return true;
      }
    }
    return false;
  };

  return scanDir(sessionsRoot, 0);
}

function parseCodexEventLine(line: string, state: ParsedCodexStream): void {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    state.parseErrors += 1;
    return;
  }
  const event = asRecord(parsed);
  if (!event) {
    state.parseErrors += 1;
    return;
  }

  const eventType = typeof event.type === "string" ? event.type : null;
  const threadId = asNonEmptyString(event.thread_id);
  if (threadId) state.threadId = threadId;

  if (eventType === "turn.completed") {
    const usage = extractCodexUsage(event.usage);
    if (usage) state.usage = usage;
  }

  const turnContext = asRecord(event.turn_context);
  const model = asNonEmptyString(turnContext?.model) ?? asNonEmptyString(event.model);
  if (model) state.actualModel = model;

  if (eventType === "error" || eventType === "turn.failed") {
    state.hasErrorEvent = true;
    state.errorStatus = eventType;
    const code = asNonEmptyString(event.code);
    if (code === "AUTH_REQUIRED" || code === "UNAUTHENTICATED") {
      state.authRequired = true;
    }
  }

  const item = asRecord(event.item);
  if (item) {
    const itemType = typeof item.type === "string" ? item.type : null;
    if (itemType === "error") {
      state.hasErrorEvent = true;
      state.errorStatus = "item_error";
      const code = asNonEmptyString(item.code);
      if (code === "AUTH_REQUIRED" || code === "UNAUTHENTICATED") {
        state.authRequired = true;
      }
    } else if (itemType === "agent_message") {
      const text =
        typeof item.text === "string"
          ? item.text
          : typeof item.content === "string"
            ? item.content
            : null;
      if (text !== null) {
        state.latestPartial = text;
        if (eventType === "item.completed" || eventType === null) {
          state.messages.push(text);
        }
      }
    }
  }
}

export class CodexExecAdapter implements ProviderAdapter {
  readonly providerId = "codex_exec";

  constructor(private readonly options: CodexExecAdapterOptions) {}

  start(input: SpawnHistoryInput): ExecutionHandle {
    return guardSpawnHistory(
      input,
      (id) => verifyCodexRolloutThreadId(this.options.providerHome, id),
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

    // 3. 実行ファイル解決確認（CODEX_BIN / 恒常配置が解決不能なら準備失敗）
    if (!this.options.binaryPath.trim() || !isExecutableFile(this.options.binaryPath)) {
      return immediateFailureHandle(buildPreparationFailure("binary_not_found"));
    }

    // 3. 起動直前の継続セッション検証（~/.codex/sessions/ 配下の rollout JSONL 走査）
    const requestedReuse =
      claim.session_plan.mode === "reuse_provider_session" &&
      typeof claim.session_plan.provider_session_id === "string" &&
      claim.session_plan.provider_session_id.length > 0;
    const verifiedThreadId =
      verifiedId !== undefined
        ? verifiedId
        : requestedReuse &&
            claim.session_plan.provider_session_id !== null &&
            verifyCodexRolloutThreadId(
              this.options.providerHome,
              claim.session_plan.provider_session_id,
            )
          ? claim.session_plan.provider_session_id
          : null;

    const effectiveMode = verifiedThreadId
      ? "reuse_provider_session"
      : fetched || requestedReuse || extracted.priorHistory.length > 0
        ? "fresh_with_history"
        : "fresh_initial";

    // 4. 試行 cwd・ルールファイル・stdin 入力の準備と送信前計測（4区分）
    let workspace: ReturnType<typeof createTrialWorkspace> | undefined;
    try {
      workspace = createTrialWorkspace({
        trialRootDir: this.options.trialRootDir,
        connectionKey: this.providerId,
        memberId: job.target_member_id,
        jobId: job.id,
        attemptGeneration: claim.attempt_generation,
      });

      // メンバーエミュレーション：
      // Codex は AGENTS.md を読むため AGENTS.md にのみ配置し、GEMINI.md は生成しない。
      if (job.effective_custom_prompt && job.effective_custom_prompt.trim().length > 0) {
        writeReadOnlyFileSync(join(workspace.trialCwd, "AGENTS.md"), job.effective_custom_prompt);
      }

      const documents = this.options.documents ?? [];
      const includeHistory =
        effectiveMode !== "reuse_provider_session" && extracted.priorHistory.length > 0;
      const serializedHistory = includeHistory
        ? serializeStructuredHistory(extracted.priorHistory)
        : "";
      const serializedAuxiliary = serializeAuxiliaryContext(claim.auxiliary_context);
      const serializedDocs = serializeSelectedDocuments(documents);
      const serializedCurrentTurn = serializeCurrentTurn(extracted.currentTurn);

      const promptSections = [
        serializedHistory,
        serializedAuxiliary,
        serializedDocs,
        serializedCurrentTurn,
      ].filter((section) => section.length > 0);
      const stdinPayload = promptSections.join("\n\n");

      const historyBytes = utf8ByteLength(serializedHistory);
      const auxiliaryBytes = utf8ByteLength(serializedAuxiliary);
      const currentTurnBytes = utf8ByteLength(serializedCurrentTurn);
      const totalBudgetBytes = utf8ByteLength(stdinPayload);
      const transportBytes = totalBudgetBytes;

      const measurement = evaluatePreSendMeasurements({
        historyBytes,
        auxiliaryBytes,
        historyLimitBytes: this.options.limits?.historyBytes ?? DEFAULT_HISTORY_LIMIT_BYTES,
        checkHistory: includeHistory,
        currentTurnBytes,
        currentTurnLimitBytes:
          this.options.limits?.currentTurnBytes ?? DEFAULT_CURRENT_TURN_LIMIT_BYTES,
        totalBudgetBytes,
        totalBudgetLimitBytes: this.options.limits?.totalBudgetBytes ?? DEFAULT_TOTAL_BUDGET_BYTES,
        transportBytes,
        transportLimitBytes:
          this.options.limits?.transportBytes ?? DEFAULT_STDIN_TRANSPORT_LIMIT_BYTES,
      });

      if (!measurement.ok) {
        workspace.cleanupSync();
        return immediateFailureHandle(measurement.outcome);
      }

      const env = buildChildEnv({
        providerHome: this.options.providerHome,
        trialTmpDir: workspace.trialTmpDir,
        childPath: this.options.childPath,
        locale: this.options.locale,
        extras: [...CODEX_ENV_EXTRAS, ...(this.options.envExtras ?? [])],
      });

      // 実バイナリの `codex exec --help` / `codex exec resume --help` に準拠：
      // `--sandbox` は `codex exec` のオプションであり、`resume` サブコマンドより前に置く。
      const modelAndEffortArgs: string[] = ["-m", effectiveModel];
      if (job.effective_effort && job.effective_effort.trim().length > 0) {
        modelAndEffortArgs.push(
          "-c",
          `model_reasoning_effort=${JSON.stringify(job.effective_effort.trim())}`,
        );
      }

      const args: string[] = verifiedThreadId
        ? [
            "exec",
            "--sandbox",
            CODEX_SANDBOX_MODE,
            "resume",
            "--skip-git-repo-check",
            "--json",
            ...modelAndEffortArgs,
            verifiedThreadId,
            "-",
          ]
        : [
            "exec",
            "--sandbox",
            CODEX_SANDBOX_MODE,
            "--skip-git-repo-check",
            "--json",
            ...modelAndEffortArgs,
            "-",
          ];

      // 5. 子プロセス起動（シェル非経由、プロンプトは stdin `-` で渡す）
      const child = spawn(this.options.binaryPath, args, {
        cwd: workspace.trialCwd,
        env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const streamState: ParsedCodexStream = {
        threadId: null,
        actualModel: null,
        usage: null,
        hasErrorEvent: false,
        errorStatus: null,
        authRequired: false,
        messages: [],
        latestPartial: null,
        parseErrors: 0,
      };

      let stdinWriteFailed = false;
      child.stdin.on("error", () => {
        // B4s1 §1.2 補強反映：stdin 書き込み失敗だけでは未送信と断定しない。
        stdinWriteFailed = true;
      });
      child.stdin.end(stdinPayload, "utf8");

      let stdoutBuffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuffer += chunk;
        let newlineIdx = stdoutBuffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = stdoutBuffer.slice(0, newlineIdx);
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          parseCodexEventLine(line, streamState);
          newlineIdx = stdoutBuffer.indexOf("\n");
        }
      });

      // stderr の警告（モデル一覧リフレッシュ timeout 等）単独では失敗にしない。
      // 未加工 stderr は診断へ含めずドレインのみ行う。
      child.stderr.resume();

      const partialContent = (): string | null => {
        if (streamState.messages.length > 0) {
          return streamState.messages.join("\n\n");
        }
        return streamState.latestPartial && streamState.latestPartial.length > 0
          ? streamState.latestPartial
          : null;
      };

      let timedOut = false;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          try {
            process.kill(-child.pid, "SIGTERM");
          } catch {
            try {
              process.kill(child.pid, "SIGTERM");
            } catch {
              // ignore
            }
          }
        }
      }, this.options.timeoutMs);
      timeoutTimer.unref();

      const completion = new Promise<ExecutionOutcome>((resolve) => {
        let settled = false;
        const finish = (outcome: ExecutionOutcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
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
            parseCodexEventLine(stdoutBuffer, streamState);
            stdoutBuffer = "";
          }

          const finalText = streamState.messages.join("\n\n");
          const hasNonEmptyResponse = finalText.trim().length > 0;
          const succeeded =
            !timedOut &&
            !stdinWriteFailed &&
            code === 0 &&
            signal === null &&
            !streamState.hasErrorEvent &&
            hasNonEmptyResponse;

          if (succeeded) {
            const sessionOutcome: SessionOutcome = {
              mode: effectiveMode,
              provider_session_id:
                streamState.threadId ??
                (effectiveMode === "reuse_provider_session" ? verifiedThreadId : null),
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
            : timedOut
              ? "CLI_TIMEOUT"
              : "CLI_RESPONSE_INVALID";
          const reason = streamState.authRequired
            ? "auth_required"
            : timedOut
              ? "execution_timeout"
              : stdinWriteFailed
                ? "stdin_write_failed"
                : streamState.hasErrorEvent
                  ? "jsonl_error_item"
                  : code !== 0 || signal !== null
                    ? "non_zero_exit"
                    : "empty_response";

          const stage =
            !streamState.authRequired && !timedOut && stdinWriteFailed ? "send" : "collect";

          finish({
            kind: "failed",
            errorCode,
            errorMessage: formatFailureDiagnostic({
              stage,
              reason,
              side_effect: "unknown",
              child: "exited",
              exit_code: code,
              signal,
              provider_status: streamState.errorStatus,
            }),
            sessionDirty: true,
            outcomeUnknown: timedOut || signal !== null || stdinWriteFailed,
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
