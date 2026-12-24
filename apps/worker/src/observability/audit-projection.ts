import { explanation, knownCode, publicId, publicTime, redactCredentials } from "./diagnostics";
import type { AuditEventType } from "./audit";

type Rule = "id" | "time" | "nat" | "flag" | "code" | "fields" | readonly string[];
type Schema = Readonly<Record<string, Rule>>;
const edits = ["is_enabled", "name", "sort_order", "default_model", "default_effort", "is_archived", "status"];
const decision = { lesson_id: "id", revision: "nat", job_id: "id" } as const;
const phases = ["manual_review", "cancelled", "failed", "completed", "approved", "rejected"];
const schemas: Record<AuditEventType, Schema> = {
  "lesson.approved": decision, "lesson.rejected": decision, "lesson.revised": decision, "lesson.deactivated": decision,
  "job.manual_cancel": { job_id: "id", attempt_generation: "nat", previous_status: ["queued","running","handoff","waiting_approval"] },
  "job.disposition_confirmed": { job_id: "id", disposition: phases, attempt_generation: "nat" },
  "job.lease_sweep": { disposition: phases, attempt_generation: "nat", retry_policy: ["manual_review_on_unknown","at_least_once"], cancel_requested: "flag" },
  "auth.config_anomaly": { count: "nat", user_count: "nat" },
  "authz.denied_aggregated": { operation: ["read","write","create","update","delete","access","list","get","settings.read","settings.write"], reason: ["forbidden","unauthorized","not_owner","not_authenticated","not_allowed","owner_mismatch"], count: "nat", window_start: "time", window_end: "time" },
  "admin.operation": { operation: ["provider.enabled","provider.update","project.update","member.update","runtime_env.update"], result: ["ok","failed","denied"], changed_fields: "fields" },
  "history.reconstruction_failed": { job_id: "id", attempt_generation: "nat", reason_code: "code" },
  "document.revision_approved": { document_id: "id", revision_id: "id", base_document_id: "id", proposal_document_id: "id", approved_revision: "nat", revision: "nat", previous_revision: "nat", base_revision: "nat", approved_at: "time" },
  "task.organization_applied": { job_id: "id", proposal_id: "id", project_id: "id", task_id: "id", version: "nat", created_count: "nat", updated_count: "nat", applied_count: "nat", applied_at: "time" },
  "job.approval_granted": { job_id: "id", successor_job_id: "id", approval_message_id: "id", approved_at: "time" },
  "job.handoff_confirm_deferred": { reason_code: "code", deferred_at: "time", next_retry_at: "time" },
};

export function auditActor(value: string): string {
  return publicId(value) ?? (["worker", "lease-sweep", "watchdog", "system"].includes(value) ? value : "redacted");
}
export function auditTarget(value?: string): string | null {
  return value && ["ai_job","ai_provider","ai_member","conversation","document","task","lesson","project","runtime_env","app_user","job","provider","member","runner"].includes(value) ? value : null;
}
export function projectSummary(event: AuditEventType, raw: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, rule] of Object.entries(schemas[event] ?? {})) {
    const v = raw[key];
    if (v == null) continue;
    if (rule === "id") { const id = publicId(v); if (id) clean[key] = id; }
    else if (rule === "time") { const t = publicTime(v); if (t) clean[key] = t; }
    else if (rule === "nat") { if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) clean[key] = v; }
    else if (rule === "flag") { if (v === 0 || v === 1 || typeof v === "boolean") clean[key] = v; }
    else if (rule === "code") { if (knownCode(v)) clean[key] = redactCredentials(v); }
    else if (rule === "fields") { if (Array.isArray(v)) clean[key] = v.filter((x) => typeof x === "string" && edits.includes(x)); }
    else if (typeof v === "string" && rule.includes(v)) clean[key] = redactCredentials(v);
  }
  if (event === "job.handoff_confirm_deferred" && knownCode(clean.reason_code)) clean.reason_detail = explanation(clean.reason_code);
  return clean;
}

// D1 JSON-producing inserts stay atomic: project INSIDE the same SQL statement, without a
// second read, running an audit script, interpolating a bound value, or evaluating the source twice.
// The two SQL-summary callers are document revision approval / task organization (IDs, counts, times).
export function projectSqlSummary(event: AuditEventType, expression: string): string {
  const schema = schemas[event];
  const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'";
  const rules: string[] = [];
  for (const [key, rule] of Object.entries(schema ?? {})) {
    let test: string;
    if (rule === "nat") test = "j.type='integer' AND j.atom BETWEEN 0 AND 9007199254740991";
    else if (rule === "id") {
      // Internal SQL-generated identifiers: canonical UUID or 32 hexadecimal digits.
      test = "j.type='text' AND ((length(j.atom)=32 AND j.atom NOT GLOB '*[^0-9a-fA-F]*') OR (length(j.atom)=36 AND substr(j.atom,9,1)='-' AND substr(j.atom,14,1)='-' AND substr(j.atom,19,1)='-' AND substr(j.atom,24,1)='-' AND length(replace(j.atom,'-',''))=32 AND replace(j.atom,'-','') NOT GLOB '*[^0-9a-fA-F]*'))";
    } else if (rule === "time") {
      test = "j.type='text' AND (strftime('%Y-%m-%dT%H:%M:%fZ',j.atom)=j.atom OR strftime('%Y-%m-%dT%H:%M:%SZ',j.atom)=j.atom)";
    } else if (Array.isArray(rule)) {
      test = "j.type='text' AND j.atom IN (" + rule.map(literal).join(",") + ")";
    } else continue; // No free text, nested JSON, non-approved type or unknown field.
    rules.push("(j.key=" + literal(key) + " AND " + test + ")");
  }
  return "(WITH raw(doc) AS MATERIALIZED (SELECT (" + expression + ")) SELECT COALESCE(json_group_object(j.key,j.atom),'{}') FROM raw,json_each(CASE WHEN json_valid(raw.doc) THEN raw.doc ELSE '{}' END) AS j WHERE " + (rules.join(" OR ") || "0") + ")";
}
