// No exception, stack, runner prose or provider body is part of the output schema.
// The code dictionary is aligned with the common enumeration source: the codes the
// Runner adapters actually emit, the Worker classifier's own disposition codes and
// the handoff deferral codes. Codes that no producer emits are not listed.
const explanations = {
  INPUT_LIMIT_EXCEEDED: "入力が上限を超えました。",
  PROVIDER_CONFIG_INVALID: "プロバイダー設定を確認してください。",
  CLI_INCOMPATIBLE: "実行環境の互換性を確認してください。",
  PROVIDER_AUTH_REQUIRED: "プロバイダーの認証が必要です。",
  PROVIDER_RATE_LIMITED: "プロバイダーのレート制限に達しました。",
  PROVIDER_TEMPORARILY_UNAVAILABLE: "プロバイダーが一時的に利用できません。",
  CLI_TIMEOUT: "実行がタイムアウトしました。",
  CLI_RESPONSE_INVALID: "実行結果の形式が不正でした。",
  EXECUTION_STOPPED: "実行が停止されました。",
  ADAPTER_START_FAILED: "実行を開始できませんでした。",
  SESSION_UNRESUMABLE: "セッションを再開できません。",
  EXECUTION_OUTCOME_UNKNOWN: "実行結果を確認できません。",
  ATTEMPTS_EXHAUSTED: "再試行の上限に達しました。",
  BATON_HOP_LIMIT: "引き継ぎ回数が上限に達しました。",
  HANDOFF_PAYLOAD_MISSING: "引き継ぎペイロードが結果メッセージにありません",
  HANDOFF_ACCEPTANCE_CHANGED: "受付条件が確定処理中に変わりました",
  HANDOFF_ACCEPTANCE_FAILED: "引き継ぎを受理できませんでした。",
  HANDOFF_CONFIRM_ERROR: "引き継ぎの確定に失敗しました。",
  RUNNER_ERROR: "実行に失敗しました。",
} as const;

export type DiagnosticCode = keyof typeof explanations;
export function knownCode(value: unknown): value is DiagnosticCode {
  return typeof value === "string" && Object.hasOwn(explanations, value);
}

// Last line of defence. Callers never pass unbounded prose through even if no rule matches.
export function redactCredentials(text: string): string {
  return text
    .replace(/\b(?:bearer|basic)\s+[^\s,;]+/gi, "[redacted]")
    .replace(
      /(?:["']?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|password|passwd|client[-_]?secret|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      "[redacted]",
    )
    .replace(
      /\b(?:sk-[a-z\d_-]{6,}|gh[pousr]_[a-z\d_]{6,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/gi,
      "[redacted]",
    );
}

export function publicCode(v: unknown): DiagnosticCode | null {
  return v == null ? null : knownCode(v) ? v : "RUNNER_ERROR";
}

export function explanation(v: unknown): string {
  return redactCredentials(explanations[knownCode(v) ? v : "RUNNER_ERROR"]);
}

// Input IDs are never mined from exception text. Keep the identifier shapes the
// legitimate issuers and the app's own records use: application UUIDs (incl.
// UUIDv7), Better Auth subject IDs (32 alphanumeric characters), and bounded
// business tokens (letters / digits / "-" / "_", no spaces or prose punctuation).
// Anything matching a known credential pattern is rejected by the identity check
// against redactCredentials above the pattern test.
export function publicId(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 64 || v !== redactCredentials(v)) return null;
  // The 32-alphanumeric branch is independent of the business-token branch:
  // a legitimate Better Auth subject ID may start with a digit, while other
  // digit-leading tokens are not an ID shape any issuer generates.
  return /^(?:[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[A-Za-z\d]{32}|[A-Za-z][A-Za-z\d_-]{0,63})$/i.test(
    v,
  )
    ? v
    : null;
}

export function publicTime(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(v))
    return null;
  return Number.isFinite(Date.parse(v)) ? redactCredentials(v) : null;
}

export function displayError(code: unknown, diagnostic: unknown) {
  const c = publicCode(code);
  if (diagnostic == null) return { code: c, message: null };
  // A validated issuer-defined acceptance detail is an enumerated value, safe to show as-is.
  if (c === "HANDOFF_ACCEPTANCE_FAILED" && isAcceptanceDetail(diagnostic)) {
    return { code: c, message: redactCredentials(diagnostic) };
  }
  // Recover only an enumerated cause from the canonical / legacy fail prefix, never its tail.
  const prefix =
    typeof diagnostic === "string" ? /^\["([A-Z_]{1,48})"\](?: |$)/.exec(diagnostic)?.[1] : null;
  const message =
    knownCode(prefix) && prefix !== c
      ? "[" + JSON.stringify(prefix) + "] " + explanation(prefix)
      : explanation(c);
  return { code: c, message: redactCredentials(message) };
}

const operations = {
  sweep: "LEASE_SWEEP_FAILED",
  disposition: "LEASE_DISPOSITION_FAILED",
  denialRestore: "DENIAL_AUDIT_RESTORED",
  denialFlush: "DENIAL_FLUSH_FAILED",
  request: "WORKER_REQUEST_FAILED",
} as const;

export function logFailure(operation: keyof typeof operations, correlation?: unknown): void {
  console.error({
    operation,
    code: redactCredentials(operations[operation]),
    correlation_id: publicId(correlation) ?? crypto.randomUUID(),
  });
}

// The only breakdown units the measurement producers emit (MeasurementUnit).
const breakdownUnits = ["utf8_bytes", "input_tokens"] as const;

export function safeBreakdown(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const { history, auxiliary, limit, unit } = v;
  if (
    ![history, auxiliary, limit].every(
      (n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0,
    ) ||
    typeof unit !== "string" ||
    !(breakdownUnits as readonly string[]).includes(unit)
  )
    return undefined;
  return { history, auxiliary, limit, unit: redactCredentials(unit) };
}

// Accept issuer-defined constants, not merely token-shaped strings supplied by a caller.
const failureReasons = new Set([
  "auth_required",
  "auth_refresh_failed",
  "network_error",
  "provider_bad_request",
  "usage_limit_reached",
  "provider_unavailable",
  "effective_model_missing",
  "binary_not_found",
  "spawn_error",
  "execution_timeout",
  "invalid_json",
  "empty_response",
  "non_zero_exit",
  "isolation_prepare_failed",
  "diagnostic_oversize",
  "current_turn_missing",
  "history_limit_exceeded",
  "current_turn_limit_exceeded",
  "total_budget_exceeded",
  "transport_limit_exceeded",
]);
const failureStatuses = new Set([
  "AUTH_REQUIRED",
  "HTTP_400",
  "RATE_LIMITED",
  "TEMPORARILY_UNAVAILABLE",
]);
const failureSignals = new Set([
  "SIGHUP",
  "SIGINT",
  "SIGQUIT",
  "SIGILL",
  "SIGTRAP",
  "SIGABRT",
  "SIGBUS",
  "SIGFPE",
  "SIGKILL",
  "SIGUSR1",
  "SIGSEGV",
  "SIGUSR2",
  "SIGPIPE",
  "SIGALRM",
  "SIGTERM",
  "SIGCHLD",
  "SIGCONT",
  "SIGSTOP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
  "SIGXCPU",
  "SIGXFSZ",
  "SIGSYS",
]);

function diagObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function choice(value: unknown, values: readonly string[]): value is string {
  return typeof value === "string" && values.includes(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function safeSummary(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 120 || /[^\x20-\x7e]/.test(value)) return false;
  return (
    /^type=http_error http_status=[1-5][0-9]{2}(?: host=(?:api|auth)\.openai\.com)?$/.test(value) ||
    /^type=(?:urlopen_error|os_error)(?: errno=(?:-3 category=dns_temporary|-2 category=dns_not_found|32 category=broken_pipe|101 category=network_unreachable|104 category=connection_reset|110 category=timed_out|111 category=connection_refused|113 category=host_unreachable))?$/.test(
      value,
    ) ||
    /^type=(?:tls_error|timeout_error|auth_error|usage_limit|usage_unavailable)$/.test(value)
  );
}

function safeMeasurement(value: unknown) {
  if (!diagObject(value)) return undefined;
  const { category, measured, limit, unit } = value;
  if (
    !choice(category, [
      "history_reconstruction",
      "current_turn",
      "total_budget",
      "transport_limit",
    ]) ||
    !count(measured) ||
    !count(limit) ||
    !choice(unit, breakdownUnits)
  )
    return undefined;
  const breakdown = safeBreakdown(value.breakdown);
  if ("breakdown" in value && !breakdown) return undefined;
  return { category, measured, limit, unit, ...(breakdown ? { breakdown } : {}) };
}

export function safeFailureDiagnostic(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || raw.length > 500) return undefined;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!diagObject(obj)) return undefined;
  const { stage, reason, side_effect, child, exit_code, signal, provider_status, error_summary } =
    obj;
  if (
    !choice(stage, ["prepare", "launch", "send", "collect", "unknown"]) ||
    typeof reason !== "string" ||
    !failureReasons.has(reason) ||
    !choice(side_effect, ["confirmed_not_started", "confirmed_occurred", "unknown"]) ||
    !choice(child, ["not_started", "exited", "unconfirmed"]) ||
    ("exit_code" in obj && exit_code !== null && !Number.isSafeInteger(exit_code)) ||
    ("signal" in obj &&
      signal !== null &&
      (typeof signal !== "string" || !failureSignals.has(signal))) ||
    ("provider_status" in obj &&
      provider_status !== null &&
      (typeof provider_status !== "string" || !failureStatuses.has(provider_status))) ||
    ("error_summary" in obj && !safeSummary(error_summary))
  )
    return undefined;
  const measurement = safeMeasurement(obj.measurement);
  return {
    stage,
    reason,
    side_effect,
    child,
    ...("exit_code" in obj ? { exit_code } : {}),
    ...("signal" in obj ? { signal } : {}),
    ...("provider_status" in obj ? { provider_status } : {}),
    ...("error_summary" in obj ? { error_summary } : {}),
    ...(measurement ? { measurement } : {}),
  };
}

// Handoff acceptance is an internal endpoint whose error / reason values are a
// finite set defined by the issuer (jobs/acceptance.ts). A detail is storable only
// when it is exactly one of those codes, optionally with one of those reasons.
const acceptanceErrors = new Set([
  "fingerprint_mismatch",
  "project_not_found",
  "project_archived",
  "member_not_nominatable",
  "settings_require_adjustment",
  "not_found",
  "conversation_archived",
  "job_type_not_integrated",
  "acceptance_conditions_changed",
]);
const acceptanceReasons = new Set([
  "member_not_found",
  "member_archived",
  "assignment_inactive",
  "provider_disabled",
]);

export function acceptanceDetail(error: unknown, reason: unknown): string | null {
  if (typeof error !== "string" || !acceptanceErrors.has(error)) return null;
  if (typeof reason === "string" && reason.length > 0) {
    return acceptanceReasons.has(reason) ? `${error} (${reason})` : null;
  }
  return error;
}

export function isAcceptanceDetail(text: unknown): text is string {
  if (typeof text !== "string") return false;
  const m = /^([a-z][a-z0-9_]*)(?: \(([a-z][a-z0-9_]*)\))?$/.exec(text);
  return m !== null && acceptanceDetail(m[1], m[2]) === text;
}

// Project only the diagnostic keys of a structured arrival record. Every other key
// follows the arrival generation contract (type / job_id / status / target_member_id /
// approval_payload / ...) and is preserved as generated; the diagnostic values are
// replaced by their enumerated forms and never pass through as free text.
export function safeArrival(
  actions: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (
    !actions ||
    !(
      "error_code" in actions ||
      "error_message" in actions ||
      "limit_breakdown" in actions ||
      "failure_diagnostic" in actions
    )
  )
    return actions;
  const copy: Record<string, unknown> = { ...actions };
  let changed = false;
  if ("failure_diagnostic" in copy) {
    delete copy.failure_diagnostic;
    changed = true;
  }
  if ("error_code" in actions) {
    const code = publicCode(actions.error_code);
    if (code !== actions.error_code) changed = true;
    copy.error_code = code;
  }
  if ("error_message" in actions) {
    const message =
      actions.error_message == null
        ? null
        : displayError(actions.error_code, actions.error_message).message;
    if (message !== actions.error_message) changed = true;
    copy.error_message = message;
  }
  if ("limit_breakdown" in actions) {
    const safe = safeBreakdown(actions.limit_breakdown);
    if (safe) {
      if (JSON.stringify(safe) !== JSON.stringify(actions.limit_breakdown)) changed = true;
      copy.limit_breakdown = safe;
    } else if (actions.limit_breakdown != null) {
      delete copy.limit_breakdown;
      changed = true;
    }
  }
  return changed ? copy : actions;
}

export function safeSystemMessage<
  T extends { sender_type: string; content_md: string; structured_actions_json: string | null },
>(row: T): T {
  if (row.sender_type !== "system" || row.structured_actions_json == null) return row;
  try {
    const parsed: unknown = JSON.parse(row.structured_actions_json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return row;
    const projected = safeArrival(parsed as Record<string, unknown>);
    if (projected === parsed) return row;
    // Only the structured diagnostic payload is projected; the message text itself
    // is generated content (arrival records carry an empty body) and stays untouched.
    return { ...row, structured_actions_json: JSON.stringify(projected) };
  } catch {
    return { ...row, structured_actions_json: null };
  }
}
