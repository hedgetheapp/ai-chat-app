import { explanation, isAcceptanceDetail, knownCode, publicId, publicTime, redactCredentials } from "./diagnostics";
import type { AuditEventType } from "./audit";

// Schemas are aligned with what each event's producers actually generate
// (verified against every audit call site). Fields a producer never emits are
// not listed; values outside the enumerated forms are dropped, never stored.
type Rule = "id" | "time" | "date" | "nat" | "flag" | "code" | "fields" | "keys" | "detail" | readonly string[];
type Schema = Readonly<Record<string, Rule>>;
// Union of the column names the settings patches can change (members / projects /
// assignments / providers), as recorded in admin.operation changed_fields.
const edits = [
  "name", "role_title", "icon_preset_id", "description", "sort_order",
  "default_model", "default_effort", "default_custom_prompt",
  "override_model", "override_effort", "override_custom_prompt", "project_prompt_append",
  "provider_id", "is_active", "is_enabled",
];
const lessonDecision = { revision: "nat", status: ["draft", "approved", "rejected", "inactive", "superseded"] } as const;
const jobStatuses = ["queued", "running", "handoff", "waiting_approval", "manual_review", "unresumable", "completed", "failed", "cancelled"];
const schemas: Record<AuditEventType, Schema> = {
  "lesson.approved": lessonDecision, "lesson.rejected": lessonDecision, "lesson.revised": lessonDecision, "lesson.deactivated": lessonDecision,
  "job.manual_cancel": { result: ["cancel_requested", "cancelled"], from_status: jobStatuses },
  "job.disposition_confirmed": { job_id: "id", disposition: ["manual_review", "cancelled", "failed", "completed"], attempt_generation: "nat" },
  "job.lease_sweep": { disposition: ["manual_review", "cancelled", "failed"], attempt_generation: "nat", retry_policy: ["manual_review_on_unknown", "at_least_once"], cancel_requested: "flag" },
  "auth.config_anomaly": { count: "nat", user_count: "nat" },
  "authz.denied_aggregated": { operation: ["require_single_user"], reason: ["single_user_mismatch"], count: "nat", window_start: "time", window_end: "time" },
  "admin.operation": {
    operation: [
      "assignment.create", "assignment.activate", "assignment.update", "assignment.reorder",
      "member.create", "member.update", "member.archive", "member.switch_provider",
      "project.create", "project.update", "project.archive",
      "provider.enabled",
    ],
    result: ["ok"],
    changed_fields: "fields",
    count: "nat",
  },
  "history.reconstruction_failed": { job_id: "id", attempt_generation: "nat", reason_code: "code" },
  "document.revision_approved": { base_document_id: "id", approval_message_id: "id", approved_at: "time", inherit_pinned_context: "flag" },
  "task.organization_applied": { operation_id: "id", target_date: "date", approval_basis_kind: ["card", "instruction"], applied_item_keys: "keys", approved_at: "time" },
  "job.approval_granted": { job_id: "id", successor_job_id: "id", approval_message_id: "id", approved_at: "time" },
  "job.handoff_confirm_deferred": { reason_code: "code", reason_detail: "detail", deferred_at: "time", next_retry_at: "time" },
};

const reservedActors = ["worker", "lease-sweep", "watchdog", "system", "__overflow__"];
export function auditActor(value: string): string {
  return publicId(value) ?? (reservedActors.includes(value) ? value : "redacted");
}
const targetTypes = ["ai_job", "ai_provider", "ai_member", "conversation", "document", "task", "lesson", "project", "project_assignment", "message", "runtime_env", "app_user", "job", "provider", "member", "runner", "__overflow__"];
export function auditTarget(value?: string): string | null {
  return value && targetTypes.includes(value) ? value : null;
}
// The denial aggregator's overflow marker is a legitimate generated value for
// actor / target identifiers of aggregated rows; every other value must be an ID.
export function auditTargetId(value?: string): string | null {
  return value === "__overflow__" ? value : publicId(value);
}

function isDateValue(v: unknown): v is string {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v));
}
function isItemKey(v: unknown): v is string {
  return typeof v === "string" && v.length >= 1 && v.length <= 64
    && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(v) && v === redactCredentials(v);
}

export function projectSummary(event: AuditEventType, raw: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, rule] of Object.entries(schemas[event] ?? {})) {
    const v = raw[key];
    if (v == null) continue;
    if (rule === "id") { const id = publicId(v); if (id) clean[key] = id; }
    else if (rule === "time") { const t = publicTime(v); if (t) clean[key] = t; }
    else if (rule === "date") { if (isDateValue(v)) clean[key] = v; }
    else if (rule === "nat") { if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) clean[key] = v; }
    else if (rule === "flag") { if (v === 0 || v === 1 || typeof v === "boolean") clean[key] = v; }
    else if (rule === "code") { if (knownCode(v)) clean[key] = redactCredentials(v); }
    else if (rule === "fields") { if (Array.isArray(v)) clean[key] = v.filter((x) => typeof x === "string" && edits.includes(x)); }
    else if (rule === "keys") { if (Array.isArray(v)) clean[key] = v.filter(isItemKey); }
    else if (rule === "detail") {
      // Only the fixed explanation for the reason code, or a validated
      // issuer-defined acceptance detail, may be stored as the detail.
      if (v === explanation(raw.reason_code) || isAcceptanceDetail(v)) clean[key] = v;
    }
    else if (typeof v === "string" && rule.includes(v)) clean[key] = redactCredentials(v);
  }
  if (event === "job.handoff_confirm_deferred" && knownCode(clean.reason_code) && !("reason_detail" in clean)) {
    clean.reason_detail = explanation(clean.reason_code);
  }
  return clean;
}

// D1 JSON-producing inserts stay atomic: project INSIDE the same SQL statement, without a
// second read, running an audit script, interpolating a bound value, or evaluating the source twice.
// The only SQL-summary caller is task organization; its generated fields are operation_id
// (UUID), target_date (YYYY-MM-DD), approval_basis_kind (card / instruction),
// applied_item_keys (client-chosen item-key tokens) and approved_at (timestamp).
export function projectSqlSummary(event: AuditEventType, expression: string): string {
  const schema = schemas[event];
  const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";
  const doc = "CASE WHEN json_valid(raw.doc) THEN raw.doc ELSE '{}' END";
  const scalarRules: string[] = [];
  const branches: string[] = [];
  for (const [key, rule] of Object.entries(schema ?? {})) {
    if (rule === "keys") {
      // Array values have no scalar atom in json_each; rebuild the array text from
      // the surviving item-key tokens (same character class as the JS projection)
      // and mark it so the aggregate re-parses it as JSON instead of a string.
      branches.push(
        "SELECT " + literal(key) + " AS k, (SELECT '[' || COALESCE(group_concat(json_quote(e.value), ',' ORDER BY e.key), '') || ']' FROM json_each(j.value) AS e WHERE e.type='text' AND length(e.value) BETWEEN 1 AND 64 AND e.value NOT GLOB '*[^A-Za-z0-9_-]*') AS v, 1 AS isjson FROM raw, json_each(" + doc + ") AS j WHERE j.key=" + literal(key) + " AND j.type='array'",
      );
      continue;
    }
    let test: string;
    if (rule === "nat") test = "j.type='integer' AND j.atom BETWEEN 0 AND 9007199254740991";
    else if (rule === "id") {
      // Internal SQL-generated identifiers: canonical UUID or 32 hexadecimal digits.
      test = "j.type='text' AND ((length(j.atom)=32 AND j.atom NOT GLOB '*[^0-9a-fA-F]*') OR (length(j.atom)=36 AND substr(j.atom,9,1)='-' AND substr(j.atom,14,1)='-' AND substr(j.atom,19,1)='-' AND substr(j.atom,24,1)='-' AND length(replace(j.atom,'-',''))=32 AND replace(j.atom,'-','') NOT GLOB '*[^0-9a-fA-F]*'))";
    } else if (rule === "time") {
      test = "j.type='text' AND (strftime('%Y-%m-%dT%H:%M:%fZ',j.atom)=j.atom OR strftime('%Y-%m-%dT%H:%M:%SZ',j.atom)=j.atom)";
    } else if (rule === "date") {
      test = "j.type='text' AND j.atom GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'";
    } else if (Array.isArray(rule)) {
      test = "j.type='text' AND j.atom IN (" + rule.map(literal).join(",") + ")";
    } else continue; // No free text, nested JSON, non-approved type or unknown field.
    scalarRules.push("(j.key=" + literal(key) + " AND " + test + ")");
  }
  if (scalarRules.length > 0) {
    branches.unshift("SELECT j.key AS k, j.atom AS v, 0 AS isjson FROM raw, json_each(" + doc + ") AS j WHERE " + scalarRules.join(" OR "));
  }
  const union = branches.length > 0 ? branches.join(" UNION ALL ") : "SELECT NULL AS k, NULL AS v, 0 AS isjson WHERE 0";
  return "(WITH raw(doc) AS MATERIALIZED (SELECT (" + expression + ")) SELECT COALESCE(json_group_object(k, CASE WHEN isjson THEN json(v) ELSE v END), '{}') FROM (" + union + "))";
}
