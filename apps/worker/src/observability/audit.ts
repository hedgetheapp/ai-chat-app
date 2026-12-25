import { generateUuidV7 } from "@ai-chat-app/shared";
import {
  auditActor,
  auditTarget,
  auditTargetId,
  projectSqlSummary,
  projectSummary,
} from "./audit-projection";
import type { BudgetTracker } from "./budget";
import { publicId } from "./diagnostics";

export const AUDIT_EVENT_TYPES = {
  lessonApproved: "lesson.approved",
  lessonRejected: "lesson.rejected",
  lessonRevised: "lesson.revised",
  lessonDeactivated: "lesson.deactivated",
  manualCancel: "job.manual_cancel",
  dispositionConfirmed: "job.disposition_confirmed",
  leaseSweep: "job.lease_sweep",
  configAnomaly: "auth.config_anomaly",
  deniedAggregated: "authz.denied_aggregated",
  adminOperation: "admin.operation",
  reconstructionFailed: "history.reconstruction_failed",
  documentRevisionApproved: "document.revision_approved",
  taskOrganizationApplied: "task.organization_applied",
  approvalGranted: "job.approval_granted",
  handoffConfirmDeferred: "job.handoff_confirm_deferred",
  mcpWriteTool: "mcp.write_tool",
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
  // イベント別の投影を監査境界でも実施する。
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
      auditActor(entry.actorId),
      entry.eventType,
      auditTarget(entry.targetType),
      auditTargetId(entry.targetId),
      publicId(entry.traceId),
      JSON.stringify(projectSummary(entry.eventType, entry.summary)),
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

/**
 * summarySql.sql はアプリケーション内部で構築した信頼済みの SQL 式に限定する。
 * リクエスト値等の可変データは必ず binds で渡す。
 */
export function auditInsertStatementSqlSummary(
  db: D1Database,
  entry: Omit<AuditEntry, "summary">,
  summarySql: { sql: string; binds: readonly unknown[] },
  nowIso: string,
): D1PreparedStatement {
  const id = generateUuidV7({
    timestampMs: Date.parse(nowIso),
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
  return db
    .prepare(
      `INSERT INTO audit_logs (
        id, actor_type, actor_id, event_type, target_type, target_id,
        trace_id, summary_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ${projectSqlSummary(entry.eventType, summarySql.sql)}, ?)`,
    )
    .bind(
      id,
      entry.actorType,
      auditActor(entry.actorId),
      entry.eventType,
      auditTarget(entry.targetType),
      auditTargetId(entry.targetId),
      publicId(entry.traceId),
      ...summarySql.binds,
      nowIso,
    );
}

export async function recordAudit(
  db: D1Database,
  entry: AuditEntry,
  nowIso: string,
): Promise<void> {
  await auditInsertStatement(db, entry, nowIso).run();
}

// 監査の書き込み失敗は操作自体を失敗扱いにしない経路（管理操作・拒否 flush）で使う。
// 失敗は握りつぶす代わりに件数だけを観測可能にする（操作名や値は保持しない）。
let auditWriteFailures = 0;

export function auditWriteFailureCount(): number {
  return auditWriteFailures;
}

/**
 * 監査文を組み立てて実行することを、recordAuditCounted とまったく同じ意味論で行う（N6）。
 *
 * recordAuditCounted は AuditEntry の形から文を組み立てるが、対象の可視性判定を
 * CASE WHEN として文の中に埋め込んだ専用の INSERT ... SELECT（write-tools の書き込み道具の監査）は
 * その形に落ちない。落とせない文でも、失敗の計数と予算の記録を同じ場所で行えるようにする。
 * 文の組み立て（prepare / bind）も実行も同じ try の中で行う。組み立てだけが try の外に
 * あると、そこで落ちた例外が計数の外へ抜けて呼び出し側の結果を変えてしまう（N6）。
 * 例外は投げず、失敗は件数だけを観測可能にして false を返す。
 *
 * db は recordAuditCounted と呼び出し形を揃えるために受け取る（文は呼び出し側が
 * その db から組み立てる）。
 */
export async function recordAuditStatementCounted(
  _db: D1Database,
  build: () => D1PreparedStatement,
  budget?: BudgetTracker,
): Promise<boolean> {
  try {
    // 文の組み立て（prepare / bind）もここから外へ出さない。
    const statement = build();
    // 帰属は固定値ではなく監査文自身の meta（インデックス更新を含む実績）を使う。
    const result = await statement.run();
    budget?.recordD1("audit", result.meta.rows_read ?? 0, result.meta.rows_written ?? 0);
    return true;
  } catch {
    auditWriteFailures += 1;
    return false;
  }
}

export async function recordAuditCounted(
  db: D1Database,
  entry: AuditEntry,
  nowIso: string,
  budget?: BudgetTracker,
): Promise<boolean> {
  // 組み立て（auditInsertStatement）も recordAuditStatementCounted の try の中で走る（N6）。
  return recordAuditStatementCounted(db, () => auditInsertStatement(db, entry, nowIso), budget);
}
