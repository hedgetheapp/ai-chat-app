import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import type { ExecutionHandle, ExecutionOutcome, ProviderAdapter } from "./adapter";
import {
  buildChildEnv,
  buildPreparationFailure,
  createTrialWorkspace,
  type EnvExtraSpec,
  escapeSectionContent,
  evaluatePreSendMeasurements,
  extractTurnInput,
  formatFailureDiagnostic,
  immediateFailureHandle,
  isExecutableFile,
  managedProcessHandle,
  type SelectedDocument,
  serializeCurrentTurn,
  serializeSelectedDocuments,
  serializeStructuredHistory,
  utf8ByteLength,
} from "./adapter-runtime";
import type { SessionOutcome } from "./worker-api";

/**
 * musegadget の既定本番パス。
 * アプリ専用デーモン設定が本番パスを指していた場合に、本番デーモンへ誤接続するのを防ぐ
 * 二重の安全策（未設定チェック＋本番パス拒否）として明示的に拒否する。
 */
export const MUSE_PRODUCTION_STATE_DIR = "/var/lib/musegadget";
export const MUSE_PRODUCTION_SOCKET_PATH = "/run/musegadget/musegadget.sock";

export const MUSE_MAX_PAYLOAD_BYTES = 32_768;
export const MUSE_MAX_WAIT_SECONDS = 600;
export const MUSE_SOCKET_TIMEOUT_MARGIN_MS = 30_000;
export const MUSE_RESPONSE_RECOVERY_LIMIT_BYTES = 65_536;

const MUSE_INFO_TIMEOUT_MS = 10_000;
const MUSE_EXECUTION_TIMEOUT_BUFFER_MS = 5_000;
const MAX_STDERR_CLASSIFY_BYTES = 4_096;

export type MuseGadgetAdapterOptions = {
  /** musegadget 実行ファイルの絶対パス（MUSEGADGET_BIN または既定パス）。 */
  binaryPath: string;
  /** muse_gadget 専用ホームディレクトリ（試行削除の対象外）。 */
  providerHome: string;
  /** 試行 cwd を作成する Runner 管理ルート。 */
  trialRootDir: string;
  /** 総時間予算（ms）。--wait 秒数はこの値から決める（上限 600 秒）。 */
  timeoutMs: number;
  /** 専用デーモンの状態ディレクトリ（RUNNER_MUSEGADGET_STATE_DIR）。未設定なら起動しない。 */
  dedicatedStateDir?: string;
  /** 専用デーモンのソケットパス（RUNNER_MUSEGADGET_SOCKET_PATH）。未設定なら起動しない。 */
  dedicatedSocketPath?: string;
  /** 子プロセス用の固定 PATH。 */
  childPath?: string;
  /** 子プロセス用の固定ロケール。 */
  locale?: string;
  /** 宣言された追加環境変数（Runner 設定由来の egress プロキシ等）。 */
  envExtras?: readonly EnvExtraSpec[];
  /** 計測上限（単位: utf8_bytes、既定はいずれも 32,768 B）。 */
  limits?: {
    historyBytes?: number;
    currentTurnBytes?: number;
    totalBudgetBytes?: number;
    transportBytes?: number;
  };
  /** B5/B6 の選定済み資料を受け取る拡張口（既定で空）。 */
  documents?: readonly SelectedDocument[];
  /** アダプタ側実行タイムアウトの上書き（テスト用。既定は wait + 30s より長い値）。 */
  executionTimeoutMs?: number;
};

export type ParsedMuseInfo = {
  nodeId: string;
  paired: boolean;
};

/**
 * `musegadget info` の標準出力から node id とペアリング状態を検証する。
 * 実物出力形式:
 *   node id:   <node_id>                (未ペアリング時は "<node_id> (when paired)")
 *   paired:    yes                      (未ペアリング時は "no"、別トークン時は "yes, with another SDK token...")
 */
export function parseMuseInfoOutput(stdout: string): ParsedMuseInfo | null {
  let nodeId: string | null = null;
  let pairedValue: string | null = null;

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    const nodeMatch = /^node id:\s*(.+)$/i.exec(line);
    if (nodeMatch?.[1]) {
      nodeId = nodeMatch[1].trim();
      continue;
    }
    const pairedMatch = /^paired:\s*(.+)$/i.exec(line);
    if (pairedMatch?.[1]) {
      pairedValue = pairedMatch[1].trim().toLowerCase();
    }
  }

  if (!nodeId || nodeId.includes("(when paired)")) {
    return null;
  }
  if (pairedValue !== "yes") {
    return null;
  }
  return { nodeId, paired: true };
}

function isProductionMusePath(stateDir: string, socketPath: string): boolean {
  const trimmedState = stateDir.trim();
  const trimmedSocket = socketPath.trim();
  const resolvedState = resolvePath(trimmedState);
  const resolvedSocket = resolvePath(trimmedSocket);
  return (
    trimmedState === MUSE_PRODUCTION_STATE_DIR ||
    resolvedState === MUSE_PRODUCTION_STATE_DIR ||
    trimmedSocket === MUSE_PRODUCTION_SOCKET_PATH ||
    resolvedSocket === MUSE_PRODUCTION_SOCKET_PATH
  );
}

function serializePromptContext(prompt: string): string {
  const boundary = "<<<AI_CHAT_PROMPT_CONTEXT>>>";
  const endBoundary = "<<<END_AI_CHAT_PROMPT_CONTEXT>>>";
  const escaped = escapeSectionContent(escapeSectionContent(prompt, boundary), endBoundary);
  return `# Prompt Context\n\n${boundary}\n${escaped}\n${endBoundary}`;
}

type MuseExit1Classification = {
  errorCode: string;
  reason: string;
  sideEffect: "confirmed_not_started" | "unknown";
  sessionDirty: boolean;
  outcomeUnknown: boolean;
};

/**
 * `musegadget send-user-msg` の exit 1 stderr を接頭辞で分類する。
 * 本文は診断文字列へ一切転記しない。
 */
function classifyMuseExit1Stderr(stderrSample: string): MuseExit1Classification {
  const firstLine = stderrSample.trim().split("\n", 1)[0]?.trim() ?? "";
  if (firstLine.startsWith("May not have been delivered")) {
    return {
      errorCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "delivery_outcome_unknown",
      sideEffect: "unknown",
      sessionDirty: true,
      outcomeUnknown: true,
    };
  }
  if (firstLine.startsWith("Not delivered")) {
    return {
      errorCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "send_not_delivered",
      sideEffect: "confirmed_not_started",
      sessionDirty: false,
      outcomeUnknown: false,
    };
  }
  if (firstLine.startsWith("Could not reach the musegadget service")) {
    return {
      errorCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "daemon_unreachable",
      sideEffect: "confirmed_not_started",
      sessionDirty: false,
      outcomeUnknown: false,
    };
  }
  return {
    errorCode: "CLI_RESPONSE_INVALID",
    reason: "non_zero_exit",
    sideEffect: "unknown",
    sessionDirty: true,
    outcomeUnknown: false,
  };
}

export class MuseGadgetAdapter implements ProviderAdapter {
  readonly providerId = "muse_gadget";

  constructor(private readonly options: MuseGadgetAdapterOptions) {}

  start(input: Parameters<ProviderAdapter["start"]>[0]): ExecutionHandle {
    const { claim } = input;
    const { job } = claim;

    // 1. 現ターン入力と先行履歴の抽出（muse_gadget にはモデル指定の概念がないため effective_model は不問）
    const extracted = extractTurnInput(claim);
    if (!extracted.ok) {
      return immediateFailureHandle(extracted.outcome);
    }

    // 2. 専用デーモン設定の検証（未設定および既定の本番パスへのフォールバックを二重に拒否）
    const dedicatedStateDir = this.options.dedicatedStateDir?.trim() ?? "";
    const dedicatedSocketPath = this.options.dedicatedSocketPath?.trim() ?? "";
    if (
      !dedicatedStateDir ||
      !dedicatedSocketPath ||
      isProductionMusePath(dedicatedStateDir, dedicatedSocketPath)
    ) {
      return immediateFailureHandle(buildPreparationFailure("dedicated_daemon_not_configured"));
    }

    // 3. 実行ファイルの解決確認（未起動・未送信の準備失敗）
    if (!this.options.binaryPath.trim() || !isExecutableFile(this.options.binaryPath)) {
      return immediateFailureHandle(buildPreparationFailure("binary_not_found"));
    }

    // 4. 試行 cwd・本文インライン化・送信前計測（4区分、上限 32,768 UTF-8 バイト）
    // ルールファイル（GEMINI.md / AGENTS.md 等）は生成しない。
    let workspace: ReturnType<typeof createTrialWorkspace> | undefined;
    try {
      workspace = createTrialWorkspace({
        trialRootDir: this.options.trialRootDir,
        connectionKey: this.providerId,
        memberId: job.target_member_id,
        jobId: job.id,
        attemptGeneration: claim.attempt_generation,
      });

      const promptContext =
        job.effective_custom_prompt && job.effective_custom_prompt.trim().length > 0
          ? serializePromptContext(job.effective_custom_prompt)
          : "";
      const includeHistory = extracted.priorHistory.length > 0;
      const serializedHistory = includeHistory
        ? serializeStructuredHistory(extracted.priorHistory)
        : "";
      const serializedDocs = serializeSelectedDocuments(this.options.documents ?? []);
      const serializedCurrentTurn = serializeCurrentTurn(extracted.currentTurn);

      const sections = [
        promptContext,
        serializedHistory,
        serializedDocs,
        serializedCurrentTurn,
      ].filter((section) => section.length > 0);
      const stdinPayload = sections.join("\n\n");

      const historyBytes = utf8ByteLength(serializedHistory);
      const currentTurnBytes = utf8ByteLength(serializedCurrentTurn);
      const totalBudgetBytes = utf8ByteLength(stdinPayload);
      const transportBytes = totalBudgetBytes;

      const measurement = evaluatePreSendMeasurements({
        historyBytes,
        historyLimitBytes: this.options.limits?.historyBytes ?? MUSE_MAX_PAYLOAD_BYTES,
        checkHistory: includeHistory,
        currentTurnBytes,
        currentTurnLimitBytes: this.options.limits?.currentTurnBytes ?? MUSE_MAX_PAYLOAD_BYTES,
        totalBudgetBytes,
        totalBudgetLimitBytes: this.options.limits?.totalBudgetBytes ?? MUSE_MAX_PAYLOAD_BYTES,
        transportBytes,
        transportLimitBytes: this.options.limits?.transportBytes ?? MUSE_MAX_PAYLOAD_BYTES,
      });

      if (!measurement.ok) {
        workspace.cleanupSync();
        return immediateFailureHandle(measurement.outcome);
      }

      const museEnvExtras: EnvExtraSpec[] = [
        {
          key: "MUSEGADGET_STATE_DIR",
          value: dedicatedStateDir,
          reason: "dedicated_muse_state_dir",
          source: "runner_config",
        },
        {
          key: "MUSEGADGET_SOCKET",
          value: dedicatedSocketPath,
          reason: "dedicated_muse_socket",
          source: "runner_config",
        },
        ...(this.options.envExtras ?? []),
      ];

      const env = buildChildEnv({
        providerHome: this.options.providerHome,
        trialTmpDir: workspace.trialTmpDir,
        childPath: this.options.childPath,
        locale: this.options.locale,
        extras: museEnvExtras,
      });

      // 5. 送信前の専用デーモン同一性確認（`musegadget info` で node id と paired: yes を確認）
      const infoResult = spawnSync(this.options.binaryPath, ["info"], {
        cwd: workspace.trialCwd,
        env,
        encoding: "utf8",
        timeout: Math.min(MUSE_INFO_TIMEOUT_MS, this.options.timeoutMs),
        stdio: ["ignore", "pipe", "pipe"],
      });

      const parsedInfo =
        !infoResult.error && infoResult.status === 0 && infoResult.signal === null
          ? parseMuseInfoOutput(infoResult.stdout ?? "")
          : null;

      if (!parsedInfo) {
        workspace.cleanupSync();
        return immediateFailureHandle(buildPreparationFailure("dedicated_daemon_not_ready"));
      }

      // 6. 継続セッション再利用は無効化し、毎回新規 UUID を発行して stdin `-` で送信する。
      const sessionId = randomUUID();
      const waitSeconds = Math.max(
        1,
        Math.min(MUSE_MAX_WAIT_SECONDS, Math.floor(this.options.timeoutMs / 1_000)),
      );
      const args: string[] = [
        "send-user-msg",
        "--session-id",
        sessionId,
        "--wait",
        String(waitSeconds),
        "-",
      ];

      const effectiveMode = includeHistory ? "fresh_with_history" : "fresh_initial";

      const child = spawn(this.options.binaryPath, args, {
        cwd: workspace.trialCwd,
        env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdinWriteFailed = false;
      child.stdin.on("error", () => {
        stdinWriteFailed = true;
      });
      child.stdin.end(stdinPayload, "utf8");

      const stdoutChunks: Buffer[] = [];
      let stdoutByteLength = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk);
        stdoutByteLength += chunk.byteLength;
      });

      // stderr は分類用の接頭辞照合にのみ使い、診断へ未加工転記しない。
      let stderrSample = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (stderrSample.length < MAX_STDERR_CLASSIFY_BYTES) {
          stderrSample += chunk.slice(0, MAX_STDERR_CLASSIFY_BYTES - stderrSample.length);
        }
      });

      const readStdoutText = (): string => Buffer.concat(stdoutChunks).toString("utf8");
      const partialContent = (): string | null => {
        if (stdoutByteLength === 0) return null;
        const text = readStdoutText();
        return text.length > 0 ? text : null;
      };

      // CLI ソケットタイムアウト（wait + 30 秒）より長い実行タイムアウトを設定する。
      const executionTimeoutMs =
        this.options.executionTimeoutMs ??
        Math.max(
          this.options.timeoutMs,
          waitSeconds * 1_000 + MUSE_SOCKET_TIMEOUT_MARGIN_MS + MUSE_EXECUTION_TIMEOUT_BUFFER_MS,
        );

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
      }, executionTimeoutMs);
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
          const stdoutText = readStdoutText();
          const currentPartial = stdoutText.length > 0 ? stdoutText : null;

          if (timedOut) {
            finish({
              kind: "failed",
              errorCode: "CLI_TIMEOUT",
              errorMessage: formatFailureDiagnostic({
                stage: "collect",
                reason: "execution_timeout",
                side_effect: "unknown",
                child: "exited",
                exit_code: code,
                signal,
              }),
              sessionDirty: true,
              outcomeUnknown: true,
              partialContentMd: currentPartial,
            });
            return;
          }

          if (stdinWriteFailed) {
            finish({
              kind: "failed",
              errorCode: "CLI_RESPONSE_INVALID",
              errorMessage: formatFailureDiagnostic({
                stage: "send",
                reason: "stdin_write_failed",
                side_effect: "unknown",
                child: "exited",
                exit_code: code,
                signal,
              }),
              sessionDirty: true,
              outcomeUnknown: true,
              partialContentMd: currentPartial,
            });
            return;
          }

          if (code === 0 && signal === null) {
            // 64 KiB 以上は CLI 側の回収上限により完全性を証明できないため completed にしない。
            if (stdoutByteLength >= MUSE_RESPONSE_RECOVERY_LIMIT_BYTES) {
              finish({
                kind: "failed",
                errorCode: "CLI_RESPONSE_INVALID",
                errorMessage: formatFailureDiagnostic({
                  stage: "collect",
                  reason: "response_recovery_incomplete",
                  side_effect: "confirmed_occurred",
                  child: "exited",
                  exit_code: code,
                  signal,
                }),
                sessionDirty: true,
                outcomeUnknown: false,
                partialContentMd: currentPartial,
              });
              return;
            }

            if (stdoutText.trim().length === 0) {
              finish({
                kind: "failed",
                errorCode: "CLI_RESPONSE_INVALID",
                errorMessage: formatFailureDiagnostic({
                  stage: "collect",
                  reason: "empty_response",
                  side_effect: "confirmed_occurred",
                  child: "exited",
                  exit_code: code,
                  signal,
                }),
                sessionDirty: true,
                outcomeUnknown: false,
                partialContentMd: null,
              });
              return;
            }

            const sessionOutcome: SessionOutcome = {
              mode: effectiveMode,
              provider_session_id: null,
              actual_model: null,
              usage: null,
            };
            finish({
              kind: "completed",
              contentMd: stdoutText,
              sessionOutcome,
              partialContentMd: stdoutText,
            });
            return;
          }

          if (code === 3 && signal === null) {
            finish({
              kind: "failed",
              errorCode: "CLI_RESPONSE_INVALID",
              errorMessage: formatFailureDiagnostic({
                stage: "collect",
                reason: "response_recovery_incomplete",
                side_effect: "confirmed_occurred",
                child: "exited",
                exit_code: code,
                signal,
              }),
              sessionDirty: true,
              outcomeUnknown: false,
              partialContentMd: currentPartial,
            });
            return;
          }

          if (code === 1 && signal === null) {
            const classified = classifyMuseExit1Stderr(stderrSample);
            finish({
              kind: "failed",
              errorCode: classified.errorCode,
              errorMessage: formatFailureDiagnostic({
                stage: "send",
                reason: classified.reason,
                side_effect: classified.sideEffect,
                child: "exited",
                exit_code: code,
                signal,
              }),
              sessionDirty: classified.sessionDirty,
              outcomeUnknown: classified.outcomeUnknown,
              partialContentMd: currentPartial,
            });
            return;
          }

          finish({
            kind: "failed",
            errorCode: "CLI_RESPONSE_INVALID",
            errorMessage: formatFailureDiagnostic({
              stage: "collect",
              reason: "non_zero_exit",
              side_effect: "unknown",
              child: "exited",
              exit_code: code,
              signal,
            }),
            sessionDirty: true,
            outcomeUnknown: signal !== null,
            partialContentMd: currentPartial,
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
