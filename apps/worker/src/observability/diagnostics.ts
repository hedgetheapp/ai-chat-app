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
    !("error_code" in actions || "error_message" in actions || "limit_breakdown" in actions)
  )
    return actions;
  const copy: Record<string, unknown> = { ...actions };
  let changed = false;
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
