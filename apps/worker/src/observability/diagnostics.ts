// No exception, stack, runner prose or provider body is part of the output schema.
const explanations = {
  INPUT_LIMIT_EXCEEDED: "入力が上限を超えました。",
  PROVIDER_CONFIG_INVALID: "プロバイダー設定を確認してください。",
  CLI_INCOMPATIBLE: "実行環境の互換性を確認してください。",
  PROVIDER_AUTH_REQUIRED: "プロバイダーの認証が必要です。",
  SESSION_UNRESUMABLE: "セッションを再開できません。",
  EXECUTION_OUTCOME_UNKNOWN: "実行結果を確認できません。",
  ATTEMPTS_EXHAUSTED: "再試行の上限に達しました。",
  BATON_HOP_LIMIT: "引き継ぎ回数が上限に達しました。",
  HANDOFF_PAYLOAD_MISSING: "引き継ぎペイロードが結果メッセージにありません",
  HANDOFF_ACCEPTANCE_CHANGED: "受付条件が確定処理中に変わりました",
  HANDOFF_ACCEPTANCE_FAILED: "引き継ぎを受理できませんでした。",
  HANDOFF_CONFIRM_ERROR: "引き継ぎの確定に失敗しました。",
  RUNNER_TIMEOUT: "実行がタイムアウトしました。",
  PROVIDER_TIMEOUT: "プロバイダーが応答しません。",
  PROVIDER_ERROR: "プロバイダーでエラーが発生しました。",
  RUNNER_ERROR: "実行に失敗しました。",
} as const;

export type DiagnosticCode = keyof typeof explanations;
export function knownCode(value: unknown): value is DiagnosticCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(explanations, value);
}

// Last line of defence. Callers never pass unbounded prose through even if no rule matches.
export function redactCredentials(text: string): string {
  return text
    .replace(/\b(?:bearer|basic)\s+[^\s,;]+/gi, "[redacted]")
    .replace(/(?:["']?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|password|passwd|client[-_]?secret|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, "[redacted]")
    .replace(/\b(?:sk-[a-z\d_-]{6,}|gh[pousr]_[a-z\d_]{6,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/gi, "[redacted]");
}

export function publicCode(v: unknown): DiagnosticCode | null {
  return v == null ? null : knownCode(v) ? v : "RUNNER_ERROR";
}

export function explanation(v: unknown): string {
  return redactCredentials(explanations[knownCode(v) ? v : "RUNNER_ERROR"]);
}

// Input IDs are never mined from exception text. Keep the application's generated ID formats.
export function publicId(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 64 || v !== redactCredentials(v)) return null;
  return /^(?:[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|[a-f\d]{32}|(?:job|trace|actor|user|runner|member|task|document|message|project|provider|revision)[-_]\d{1,16})$/i.test(v)
    ? v : null;
}

export function publicTime(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(v)) return null;
  return Number.isFinite(Date.parse(v)) ? redactCredentials(v) : null;
}

export function displayError(code: unknown, diagnostic: unknown) {
  const c = publicCode(code);
  if (diagnostic == null) return { code: c, message: null };
  // Recover only an enumerated cause from the canonical / legacy fail prefix, never its tail.
  const prefix = typeof diagnostic === "string" ? /^\["([A-Z_]{1,48})"\](?: |$)/.exec(diagnostic)?.[1] : null;
  const message = knownCode(prefix) && prefix !== c
    ? "[" + JSON.stringify(prefix) + "] " + explanation(prefix) : explanation(c);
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

export function safeBreakdown(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const { history, auxiliary, limit, unit } = v;
  if (![history, auxiliary, limit].every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
    || typeof unit !== "string" || !["token","tokens","char","chars","characters","byte","bytes"].includes(unit)) return undefined;
  return { history, auxiliary, limit, unit: redactCredentials(unit) };
}

// Retain normal messages and arbitrary user-authored content. Only application-generated
// diagnostic fields of structured system arrivals are projected, including historical rows.
export function safeArrival(actions: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!actions || !("error_code" in actions || "error_message" in actions || "limit_breakdown" in actions)) return actions;
  if (actions.error_code == null && actions.error_message == null && actions.limit_breakdown == null) return actions;
  const copy: Record<string, unknown> = {};
  const enums: Record<string, readonly string[]> = {
    kind: ["job_arrival","job_arrival_record","job_status","arrival_record","job_event","job_result"],
    status: ["failed","manual_review","unresumable","cancelled","completed","handoff","queued","running","waiting_approval"],
    disposition: ["failed","manual_review","unresumable","cancelled","completed"],
    baton_source_type: ["ai_handoff","user_approval","user","none"],
  };
  for (const [key, values] of Object.entries(enums)) {
    const v=actions[key]; if (typeof v === "string" && values.includes(v)) copy[key]=redactCredentials(v);
  }
  for (const key of ["job_id","member_id","target_member_id","message_id","conversation_id","project_id","source_job_id","successor_job_id","trace_id","correlation_id"]) {
    if (key in actions) copy[key] = publicId(actions[key]);
  }
  for (const key of ["turn_seq","attempt_generation","actual_sec","baton_hop_count"]) {
    const v=actions[key]; if(typeof v==="number" && Number.isSafeInteger(v) && v>=0) copy[key]=v;
  }
  if ("error_code" in actions) copy.error_code = publicCode(actions.error_code);
  if ("error_message" in actions) copy.error_message = displayError(actions.error_code, actions.error_message).message;
  const safe = safeBreakdown(actions.limit_breakdown);
  if (safe) copy.limit_breakdown = safe;
  return copy;
}

export function safeSystemMessage<T extends { sender_type: string; content_md: string; structured_actions_json: string | null }>(row: T): T {
  if (row.sender_type !== "system" || row.structured_actions_json == null) return row;
  try {
    const parsed: unknown = JSON.parse(row.structured_actions_json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return row;
    const projected = safeArrival(parsed as Record<string, unknown>);
    if (projected === parsed) return row;
    // A historical diagnostic system message may contain runner prose in the text itself.
    return { ...row, content_md: explanation(projected?.error_code), structured_actions_json: JSON.stringify(projected) };
  } catch {
    return { ...row, content_md: explanation(null), structured_actions_json: null };
  }
}
