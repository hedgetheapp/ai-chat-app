import { spawn } from "node:child_process";
import { join } from "node:path";
import type { ExecutionHandle, ExecutionOutcome, ProviderAdapter } from "./adapter";
import {
  buildChildEnv,
  buildPreparationFailure,
  type ChatGptErrorAtoms,
  createTrialWorkspace,
  type EnvExtraSpec,
  evaluatePreSendMeasurements,
  extractTurnInput,
  formatFailureDiagnostic,
  immediateFailureHandle,
  isExecutableFile,
  isNonZeroProcessExit,
  isReadableRegularFile,
  managedProcessHandle,
  type SelectedDocument,
  serializeAuxiliaryContext,
  serializeSelectedDocuments,
  toNonNegativeInt,
  utf8ByteLength,
  writeReadOnlyFileSync,
} from "./adapter-runtime";
import { processGroupHasLiveMembers } from "./state-files";
import type { HistoryEntry, SessionOutcome } from "./worker-api";

/**
 * chatgpt_plan の入力トークン上限（B4s2 §2.4）。
 * 上限は本アプリが定める保守的見積り（本文テキストに対する UTF-8 バイト長）に対するもの。
 * 本文テキスト（ASCII は 1B/文字、日本語は 3B/文字）については実トークン数に対して
 * 過小評価にならないが、メッセージ構造分（ロール・境界・プロバイダ側構造）は計測対象に含まない。
 */
export const CHATGPT_HISTORY_LIMIT_TOKENS = 16_384;
export const CHATGPT_TOTAL_BUDGET_TOKENS = 32_768;
export const CHATGPT_CURRENT_TURN_LIMIT_TOKENS = CHATGPT_TOTAL_BUDGET_TOKENS;
export const CHATGPT_TRANSPORT_LIMIT_TOKENS = CHATGPT_TOTAL_BUDGET_TOKENS;

/**
 * chatgpt_plan 固有の追加環境変数定義。
 * 現時点では共通候補（HOME / PATH / LANG / LC_ALL / TMPDIR）と Runner 設定由来の
 * egress プロキシ以外の追加キーは不要。
 */
export const CHATGPT_ENV_EXTRAS: readonly EnvExtraSpec[] = [];

const DEFAULT_TIMEOUT_KILL_GRACE_MS = 5_000;
const MAX_STDERR_CLASSIFY_CHARS = 4_096;

export type ChatGptMessage = {
  role: "user" | "assistant" | "system";
  content: string;
};

export type ChatGptPlanAdapterOptions = {
  /** chatgpt_plan.py ラッパーの絶対パス（CHATGPT_PLAN_BIN または既定パス）。 */
  binaryPath: string;
  /** chatgpt_plan 専用ホームディレクトリ（試行削除の対象外）。 */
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
  /** 計測上限（単位: input_tokens）。 */
  limits?: {
    historyTokens?: number;
    currentTurnTokens?: number;
    totalBudgetTokens?: number;
    transportTokens?: number;
  };
  /** B5/B6 の選定済み資料を受け取る拡張口（既定で空）。 */
  documents?: readonly SelectedDocument[];
  /** 内部タイムアウト時の SIGTERM から SIGKILL までの猶予（ms、既定 5,000）。 */
  timeoutKillGraceMs?: number;
};

/**
 * 本文テキストに対する保守的トークン見積り（推定トークン数 = UTF-8 バイト長）。
 * マルチバイト文字（日本語等）が 3 バイト/文字として計上されるため、
 * 本文テキスト単体の実トークン数に対して過小評価にならない。
 * なお、メッセージ構造分（ロール・境界・プロバイダ側構造）は含まない。
 */
export function estimateChatGptTokens(text: string): number {
  return utf8ByteLength(text);
}

export type CappedChatGptHistory = {
  messages: readonly ChatGptMessage[];
  droppedCount: number;
};

/**
 * 省略マーカー（他アダプタの構造化履歴の省略表示と同一文言）。
 */
function chatGptHistoryMarker(droppedCount: number): string {
  return `[older history omitted: ${droppedCount} entries]`;
}

/**
 * 履歴メッセージ列を上限（推定トークン数 = 本文の UTF-8 バイト長）に収まるよう
 * 古い側からメッセージ単位で丸ごと落とす（メッセージの途中では切らない）。
 * 落とした場合は先頭に省略マーカーを 1 件の system メッセージとして付与し、
 * 省略が送信内容から見えるようにする（無言で落とさない）。
 * 最新メッセージは必ず残すため、それ単体で上限を超える場合はそのまま返す
 * （下流の送信前計測が従来どおり失敗させる）。
 */
export function capChatGptHistoryMessages(
  messages: readonly ChatGptMessage[],
  maxTokens: number,
): CappedChatGptHistory {
  if (messages.length === 0) return { messages: [], droppedCount: 0 };
  const costs = messages.map((message) => estimateChatGptTokens(message.content));
  const total = costs.reduce((sum, cost) => sum + cost, 0);
  if (total <= maxTokens) return { messages, droppedCount: 0 };
  // メッセージが 1 件しかない場合、落とせるメッセージが無いので上限を超えていてもそのまま返す。
  if (messages.length === 1) return { messages, droppedCount: 0 };

  // 落とす件数ごとに判定する。省略マーカー自身の長さも送信内容に含まれるため、
  // 桁上がり（9 -> 10）で増える分も含めて候補ごとに見積る。
  let remaining = total - (costs[0] ?? 0);
  const fits = (droppedCount: number): boolean =>
    estimateChatGptTokens(chatGptHistoryMarker(droppedCount)) + remaining <= maxTokens;
  let dropped = 1;
  while (dropped < messages.length - 1 && !fits(dropped)) {
    remaining -= costs[dropped] ?? 0;
    dropped += 1;
  }
  // どの件数でも収まらない場合も最新メッセージは落とさず、この件数で打ち切る。
  return {
    messages: [
      { role: "system", content: chatGptHistoryMarker(dropped) },
      ...messages.slice(dropped),
    ],
    droppedCount: dropped,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function mapHistoryRole(senderType: string): ChatGptMessage["role"] {
  if (senderType === "ai_member") return "assistant";
  if (senderType === "system") return "system";
  return "user";
}

function toChatGptMessage(entry: HistoryEntry): ChatGptMessage {
  return {
    role: mapHistoryRole(entry.sender_type),
    content: entry.content_md,
  };
}

function buildCurrentTurnContent(
  currentTurn: HistoryEntry,
  documents: readonly SelectedDocument[],
): string {
  const serializedDocs = serializeSelectedDocuments(documents);
  if (!serializedDocs) {
    return currentTurn.content_md;
  }
  return `${serializedDocs}\n\n${currentTurn.content_md}`;
}

function extractChatGptUsage(raw: unknown): SessionOutcome["usage"] {
  const obj = asRecord(raw);
  if (!obj) return null;
  const input_tokens = toNonNegativeInt(obj.input_tokens);
  const output_tokens = toNonNegativeInt(obj.output_tokens);
  const outputDetails = asRecord(obj.output_tokens_details);
  const thinking_tokens =
    toNonNegativeInt(obj.thinking_tokens) ??
    toNonNegativeInt(obj.reasoning_tokens) ??
    toNonNegativeInt(outputDetails?.reasoning_tokens);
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

type StderrClassification = {
  errorCode: string;
  reason: string;
  providerStatus: string;
};

const HTTP_ERROR_TARGET_RE = /^HTTP\s+\d+\s+from\s+(\S+?)(?::(?:\s|$)|$)/;
const OAUTH_TOKEN_TARGET_RE = /(?:^|\/)oauth\/token(?:$|[/?#])/;
const HELPER_TOKEN_ENDPOINT_HTTP_400_PREFIX = "HTTP 400 from token endpoint: ";

function isOAuthTokenHttpError(errorText: string): boolean {
  const match = HTTP_ERROR_TARGET_RE.exec(errorText);
  const target = match?.[1];
  return target !== undefined && OAUTH_TOKEN_TARGET_RE.test(target);
}

function isHelperTokenEndpointInvalidGrant(errorText: string): boolean {
  if (!errorText.startsWith(HELPER_TOKEN_ENDPOINT_HTTP_400_PREFIX)) return false;

  // http_form の固定ターゲットと、JSON 本文の直下の OAuth エラーコードを両方照合。
  // 説明文・別ターゲット・不完全な本文の部分文字列を根拠にしない。
  try {
    const body = JSON.parse(errorText.slice(HELPER_TOKEN_ENDPOINT_HTTP_400_PREFIX.length));
    return asRecord(body)?.error === "invalid_grant";
  } catch {
    return false;
  }
}

/**
 * chatgpt_plan.py の stderr（`{"error": msg}`）を分類するための接頭辞・既知文言照合。
 * 本文は診断文字列へ一切転記しない。
 */
function classifyChatGptStderr(stderrSample: string): StderrClassification | null {
  const trimmed = stderrSample.trim();
  if (!trimmed) return null;

  let errorText = "";
  let structuredHelperError = false;
  let tokenServiceFault = false;
  let helperTokenEndpointInvalidGrant = false;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const rec = asRecord(parsed);
    if (typeof rec?.error === "string") {
      structuredHelperError = true;
      errorText = rec.error.trim();
      helperTokenEndpointInvalidGrant = isHelperTokenEndpointInvalidGrant(errorText);
      if (errorText.startsWith(HELPER_TOKEN_ENDPOINT_HTTP_400_PREFIX)) {
        try {
          const body = asRecord(
            JSON.parse(errorText.slice(HELPER_TOKEN_ENDPOINT_HTTP_400_PREFIX.length)),
          );
          tokenServiceFault =
            body?.error === "server_error" || body?.error === "temporarily_unavailable";
        } catch {
          // Unparseable token-endpoint errors do not establish a transient condition.
        }
      }
    }
  } catch {
    errorText = trimmed.split("\n", 1)[0]?.trim() ?? "";
  }
  if (!errorText) return null;

  if (
    helperTokenEndpointInvalidGrant ||
    (structuredHelperError &&
      ((!tokenServiceFault && /^HTTP 4(?!29)\d\d from token endpoint:(?: |$)/.test(errorText)) ||
        errorText.startsWith("refresh response missing access_token") ||
        errorText.startsWith("token response missing access_token"))) ||
    isOAuthTokenHttpError(errorText) ||
    errorText.startsWith("HTTP 401") ||
    errorText.includes("no refresh token stored") ||
    errorText.includes("re-authorization") ||
    errorText.includes("not authorized yet")
  ) {
    return {
      errorCode: "PROVIDER_AUTH_REQUIRED",
      reason: "auth_required",
      providerStatus: "AUTH_REQUIRED",
    };
  }
  // トークンエンドポイントの一時的失敗（429 / 5xx）は再認証ではなく再試行対象。
  // 400 + server_error / temporarily_unavailable は上記 auth 分岐を通過して
  // 直後の HTTP 400 分岐（PROVIDER_CONFIG_INVALID）へ落ちる（この規則に含めない）。
  if (structuredHelperError && /^HTTP (?:429|5\d\d) from token endpoint:(?: |$)/.test(errorText)) {
    return {
      errorCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "auth_refresh_failed",
      providerStatus: "TEMPORARILY_UNAVAILABLE",
    };
  }
  if (errorText.startsWith("HTTP 400")) {
    return {
      errorCode: "PROVIDER_CONFIG_INVALID",
      reason: "provider_bad_request",
      providerStatus: "HTTP_400",
    };
  }
  if (
    errorText.startsWith("利用上限に到達しました") ||
    errorText.startsWith("使用可否を一時的に確認できませんでした")
  ) {
    return {
      errorCode: "PROVIDER_RATE_LIMITED",
      reason: "usage_limit_reached",
      providerStatus: "RATE_LIMITED",
    };
  }
  // ネットワーク例外（接続拒否・TLS・DNS・タイムアウト等）は送信前の一時障害。
  if (structuredHelperError && errorText.startsWith("request failed: ")) {
    return {
      errorCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      reason: "network_error",
      providerStatus: "TEMPORARILY_UNAVAILABLE",
    };
  }
  // Negative rule: any API 5xx target counts as a recoverable outage, except the
  // token-endpoint form (handled by the dedicated branches above) and oauth/token
  // targets (which stay auth-required via the earlier branch). Permission,
  // rate-limit and ambiguous transport errors are not reinterpreted here.
  if (structuredHelperError) {
    const target = /^HTTP 5\d\d from (.+?):(?: |$)/.exec(errorText)?.[1];
    if (
      target !== undefined &&
      target !== "token endpoint" &&
      !OAUTH_TOKEN_TARGET_RE.test(target)
    ) {
      return {
        errorCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
        reason: "provider_unavailable",
        providerStatus: "TEMPORARILY_UNAVAILABLE",
      };
    }
  }
  return null;
}

/**
 * Read only the helper's complete JSON envelope. Never mine response bodies,
 * malformed samples, free text, or later lines for tokens. Classification is separate.
 */
function collectChatGptErrorAtoms(sample: string): ChatGptErrorAtoms | undefined {
  // A full-length prefix cannot establish that the JSON line was complete.
  if (sample.length >= MAX_STDERR_CLASSIFY_CHARS) return;
  let message: string;
  try {
    const row = asRecord(JSON.parse(sample));
    if (!row || Object.keys(row).length !== 1 || typeof row.error !== "string") return;
    message = row.error;
  } catch {
    return;
  }
  const http = /^HTTP ([1-5][0-9]{2}) from (token endpoint|[^\s]+?):(?:[ \t]|$)/.exec(message);
  if (http) {
    const status = Number(http[1]);
    const target = http[2];
    // A syntactically valid hostname can itself contain secrets. Map to constants,
    // not arbitrary hostnames, and never search the body for a substitute target.
    if (
      target &&
      /^https?:\/\//i.test(target) &&
      [...target].every((ch) => ch !== "\\" && ch.charCodeAt(0) > 32 && ch.charCodeAt(0) !== 127)
    ) {
      try {
        const name = new URL(target).hostname;
        if (name === "api.openai.com") {
          return { kind: "http_error", status, host: "api.openai.com" };
        }
        if (name === "auth.openai.com") {
          return { kind: "http_error", status, host: "auth.openai.com" };
        }
      } catch {
        // Status is independently identified by the anchored helper prefix.
      }
    }
    return { kind: "http_error", status };
  }
  const prefix = "request failed: ";
  if (message.startsWith(prefix)) {
    const detail = message.slice(prefix.length);
    const wrapped = detail.startsWith("<urlopen error ") && detail.endsWith(">");
    const reason = wrapped ? detail.slice("<urlopen error ".length, -1) : detail;
    const os = /^\[Errno (-?[0-9]{1,3})\](?: |$)/.exec(reason);
    if (os) return { kind: wrapped ? "urlopen_error" : "os_error", errno: Number(os[1]) };
    if (reason.startsWith("[SSL:")) return { kind: "tls_error" };
    if (reason === "timed out" || reason === "The read operation timed out") {
      return { kind: "timeout_error" };
    }
    if (wrapped) return { kind: "urlopen_error" };
  }
  // Narrow, canonical prefixes. The existing classifier may use wider checks;
  // its verdict is deliberately not a source of diagnostic text.
  if (message.startsWith("no refresh token stored; re-authorization needed")) {
    return { kind: "auth_error" };
  }
  if (message.startsWith("利用上限に到達しました")) return { kind: "usage_limit" };
  if (message.startsWith("使用可否を一時的に確認できませんでした")) {
    return { kind: "usage_unavailable" };
  }
  return;
}

function resolveSpawnCommand(
  binaryPath: string,
  args: readonly string[],
): { command: string; spawnArgs: string[] } | null {
  if (!binaryPath.trim()) return null;
  if (isExecutableFile(binaryPath)) {
    return { command: binaryPath, spawnArgs: [...args] };
  }
  // 実物の chatgpt_plan.py が +x なしで配置されている場合は python3 経由で起動する。
  if (binaryPath.endsWith(".py") && isReadableRegularFile(binaryPath)) {
    return { command: "python3", spawnArgs: [binaryPath, ...args] };
  }
  return null;
}

export class ChatGptPlanAdapter implements ProviderAdapter {
  readonly providerId = "chatgpt_plan";

  constructor(private readonly options: ChatGptPlanAdapterOptions) {}

  start(input: Parameters<ProviderAdapter["start"]>[0]): ExecutionHandle {
    const { claim } = input;
    const { job } = claim;

    // 1. 現ターン入力と先行履歴の抽出（現ターン欠落時は起動せず失敗材料を返す）
    const extracted = extractTurnInput(claim);
    if (!extracted.ok) {
      return immediateFailureHandle(extracted.outcome);
    }

    // 2. effective_model の必須確認（CLI 既定への黙示フォールバックを禁止、T-11 Q-01 準拠）
    const effectiveModel = job.effective_model?.trim() ?? "";
    if (effectiveModel.length === 0) {
      return immediateFailureHandle(buildPreparationFailure("effective_model_missing"));
    }

    // 3. 実行ファイルの解決確認（未起動・未送信の準備失敗）
    if (resolveSpawnCommand(this.options.binaryPath, []) === null) {
      return immediateFailureHandle(buildPreparationFailure("binary_not_found"));
    }

    // 4. 試行 cwd・配置ファイル・送信前計測（4区分、単位: input_tokens）
    let workspace: ReturnType<typeof createTrialWorkspace> | undefined;
    try {
      workspace = createTrialWorkspace({
        trialRootDir: this.options.trialRootDir,
        connectionKey: this.providerId,
        memberId: job.target_member_id,
        jobId: job.id,
        attemptGeneration: claim.attempt_generation,
      });

      const instructionsText =
        job.effective_custom_prompt && job.effective_custom_prompt.trim().length > 0
          ? job.effective_custom_prompt
          : "";
      // 補助コンテキストは履歴と同じ上限に合算で計測される。再送する履歴の上限は
      // 補助コンテキストの推定トークン数を差し引いた残りにする（0 未満にはしない）。
      const auxiliaryText = serializeAuxiliaryContext(claim.auxiliary_context);
      const auxiliaryTokens = auxiliaryText ? estimateChatGptTokens(auxiliaryText) : 0;
      const auxiliaryMessages: ChatGptMessage[] = auxiliaryText
        ? [{ role: "user", content: auxiliaryText }]
        : [];
      const historyLimitTokens = this.options.limits?.historyTokens ?? CHATGPT_HISTORY_LIMIT_TOKENS;
      const historyCapTokens = Math.max(0, historyLimitTokens - auxiliaryTokens);
      const priorMessages = capChatGptHistoryMessages(
        extracted.priorHistory.map(toChatGptMessage),
        historyCapTokens,
      ).messages;
      const currentTurnContent = buildCurrentTurnContent(
        extracted.currentTurn,
        this.options.documents ?? [],
      );
      const currentTurnMessage: ChatGptMessage = {
        role: mapHistoryRole(extracted.currentTurn.sender_type),
        content: currentTurnContent,
      };
      const allMessages: ChatGptMessage[] = [
        ...priorMessages,
        ...auxiliaryMessages,
        currentTurnMessage,
      ];

      const instructionsTokens = instructionsText ? estimateChatGptTokens(instructionsText) : 0;
      const historyTokens = priorMessages.reduce(
        (sum, message) => sum + estimateChatGptTokens(message.content),
        0,
      );
      const currentTurnTokens = estimateChatGptTokens(currentTurnContent);
      const totalBudgetTokens =
        instructionsTokens + historyTokens + auxiliaryTokens + currentTurnTokens;
      const transportTokens = totalBudgetTokens;

      const measurement = evaluatePreSendMeasurements({
        historyBytes: historyTokens,
        auxiliaryBytes: auxiliaryTokens,
        historyLimitBytes: historyLimitTokens,
        checkHistory: priorMessages.length > 0,
        currentTurnBytes: currentTurnTokens,
        currentTurnLimitBytes:
          this.options.limits?.currentTurnTokens ?? CHATGPT_CURRENT_TURN_LIMIT_TOKENS,
        totalBudgetBytes: totalBudgetTokens,
        totalBudgetLimitBytes:
          this.options.limits?.totalBudgetTokens ?? CHATGPT_TOTAL_BUDGET_TOKENS,
        transportBytes: transportTokens,
        transportLimitBytes: this.options.limits?.transportTokens ?? CHATGPT_TRANSPORT_LIMIT_TOKENS,
        unit: "input_tokens",
      });

      if (!measurement.ok) {
        workspace.cleanupSync();
        return immediateFailureHandle(measurement.outcome);
      }

      const messagesPath = join(workspace.trialCwd, "messages.json");
      writeReadOnlyFileSync(messagesPath, JSON.stringify(allMessages));

      const args: string[] = ["ask", "--model", effectiveModel];
      if (job.effective_effort && job.effective_effort.trim().length > 0) {
        args.push("--effort", job.effective_effort.trim());
      }
      if (instructionsText) {
        const instructionsPath = join(workspace.trialCwd, "instructions.md");
        writeReadOnlyFileSync(instructionsPath, instructionsText);
        args.push("--instructions-file", instructionsPath);
      }
      args.push("--messages-file", messagesPath);

      const resolvedCommand = resolveSpawnCommand(this.options.binaryPath, args);
      if (!resolvedCommand) {
        workspace.cleanupSync();
        return immediateFailureHandle(buildPreparationFailure("binary_not_found"));
      }

      const env = buildChildEnv({
        providerHome: this.options.providerHome,
        trialTmpDir: workspace.trialTmpDir,
        childPath: this.options.childPath,
        locale: this.options.locale,
        extras: [...CHATGPT_ENV_EXTRAS, ...(this.options.envExtras ?? [])],
      });

      // 5. 子プロセス起動（シェル非経由、--messages-file 利用のため stdin は ignore）
      const child = spawn(resolvedCommand.command, resolvedCommand.spawnArgs, {
        cwd: workspace.trialCwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdoutText = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutText += chunk;
      });

      // stderr は分類用の先頭サンプルのみ採取し、診断へ未加工転記しない。
      let stderrSample = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (stderrSample.length < MAX_STDERR_CLASSIFY_CHARS) {
          stderrSample += chunk.slice(0, MAX_STDERR_CLASSIFY_CHARS - stderrSample.length);
        }
      });

      const partialContent = (): string | null => null;

      const killGraceMs = this.options.timeoutKillGraceMs ?? DEFAULT_TIMEOUT_KILL_GRACE_MS;
      const sendSignal = (signal: NodeJS.Signals): void => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, signal);
        } catch {
          try {
            process.kill(child.pid, signal);
          } catch {
            // ignore
          }
        }
      };

      let timedOut = false;
      let killTimer: NodeJS.Timeout | undefined;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          sendSignal("SIGTERM");
          killTimer = setTimeout(() => {
            if (
              child.pid !== undefined &&
              ((child.exitCode === null && child.signalCode === null) ||
                processGroupHasLiveMembers(child.pid))
            ) {
              sendSignal("SIGKILL");
            }
          }, killGraceMs);
          killTimer.unref();
        }
      }, this.options.timeoutMs);
      timeoutTimer.unref();

      const completion = new Promise<ExecutionOutcome>((resolve) => {
        let settled = false;
        const finish = (outcome: ExecutionOutcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          if (killTimer !== undefined) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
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
              partialContentMd: null,
            });
            return;
          }

          if (code === 0 && signal === null) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(stdoutText);
            } catch {
              finish({
                kind: "failed",
                errorCode: "CLI_RESPONSE_INVALID",
                errorMessage: formatFailureDiagnostic({
                  stage: "collect",
                  reason: "invalid_json",
                  side_effect: "unknown",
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

            const record = asRecord(parsed);
            const text = typeof record?.text === "string" ? record.text : "";
            if (!record || text.trim().length === 0) {
              finish({
                kind: "failed",
                errorCode: "CLI_RESPONSE_INVALID",
                errorMessage: formatFailureDiagnostic({
                  stage: "collect",
                  reason: "empty_response",
                  side_effect: "unknown",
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
              mode: "client_history_replay",
              provider_session_id: null,
              actual_model: asNonEmptyString(record.response_model),
              usage: extractChatGptUsage(record.usage),
            };
            finish({
              kind: "completed",
              contentMd: text,
              sessionOutcome,
              partialContentMd: text,
            });
            return;
          }

          const classified = classifyChatGptStderr(stderrSample);
          const atoms = isNonZeroProcessExit(code)
            ? collectChatGptErrorAtoms(stderrSample)
            : undefined;
          finish({
            kind: "failed",
            errorCode: classified?.errorCode ?? "CLI_RESPONSE_INVALID",
            errorMessage: formatFailureDiagnostic({
              stage: "collect",
              reason: classified?.reason ?? "non_zero_exit",
              side_effect: "unknown",
              child: "exited",
              exit_code: code,
              signal,
              ...(classified ? { provider_status: classified.providerStatus } : {}),
              ...(atoms ? { chatgpt_error: atoms } : {}),
            }),
            sessionDirty: true,
            outcomeUnknown: signal !== null,
            partialContentMd: null,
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
