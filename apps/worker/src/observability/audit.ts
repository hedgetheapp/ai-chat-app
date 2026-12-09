import { generateUuidV7 } from "@ai-chat-app/shared";

export const AUDIT_EVENT_TYPES = {
  manualCancel: "job.manual_cancel",
  dispositionConfirmed: "job.disposition_confirmed",
  leaseSweep: "job.lease_sweep",
  configAnomaly: "auth.config_anomaly",
  deniedAggregated: "authz.denied_aggregated",
  adminOperation: "admin.operation",
  reconstructionFailed: "history.reconstruction_failed",
} as const;

export type AuditActorType = "user" | "runner" | "worker" | "watchdog";
export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[keyof typeof AUDIT_EVENT_TYPES];

export type AuditEntry = {
  actorType: AuditActorType;
  actorId: string;
  eventType: AuditEventType;
  targetType?: string;
  targetId?: string;
  traceId?: string;
  // 呼び出し側はマスク済みメタデータだけを渡し、秘密情報を含めない。
  summary: Record<string, unknown>;
};

type AuditGuard = { sql: string; binds: unknown[] };

function buildAuditInsert(
  db: D1Database,
  entry: AuditEntry,
  nowIso: string,
  guard?: AuditGuard,
): D1PreparedStatement {
  const id = generateUuidV7({
    timestampMs: Date.parse(nowIso),
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
  const placeholders = "?, ?, ?, ?, ?, ?, ?, ?, ?";
  const values = guard ? `SELECT ${placeholders} WHERE ${guard.sql}` : `VALUES (${placeholders})`;

  return db
    .prepare(
      `INSERT INTO audit_logs (
        id, actor_type, actor_id, event_type, target_type, target_id,
        trace_id, summary_json, created_at
      ) ${values}`,
    )
    .bind(
      id,
      entry.actorType,
      entry.actorId,
      entry.eventType,
      entry.targetType ?? null,
      entry.targetId ?? null,
      entry.traceId ?? null,
      JSON.stringify(entry.summary),
      nowIso,
      ...(guard?.binds ?? []),
    );
}

export function auditInsertStatement(
  db: D1Database,
  entry: AuditEntry,
  nowIso: string,
): D1PreparedStatement {
  return buildAuditInsert(db, entry, nowIso);
}

export function auditInsertStatementGuarded(
  db: D1Database,
  entry: AuditEntry,
  nowIso: string,
  guard: AuditGuard,
): D1PreparedStatement {
  return buildAuditInsert(db, entry, nowIso, guard);
}

export async function recordAudit(
  db: D1Database,
  entry: AuditEntry,
  nowIso: string,
): Promise<void> {
  await auditInsertStatement(db, entry, nowIso).run();
}
