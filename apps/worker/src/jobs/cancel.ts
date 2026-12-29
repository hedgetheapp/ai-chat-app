import type { Hono } from "hono";
import type { AppEnv } from "../env";
import {
  AUDIT_EVENT_TYPES,
  type AuditEntry,
  auditInsertStatementGuarded,
} from "../observability/audit";
import type { BudgetTracker } from "../observability/budget";
import { notifyJobCancel, notifySeatJobCancel } from "../runner-hub";
import { newId, type RouteOptions } from "../settings/members";
import { notifyConversationChanged } from "../web-sync-notify";
import {
  actualSecExprSql,
  addTotalActiveSecStatement,
  arrivalRecordStatement,
  getJob,
  nextUpdatedAtSql,
} from "./shared";

export function registerCancelRoutes(
  app: Hono<AppEnv>,
  { now = Date.now, budget }: RouteOptions & { budget?: BudgetTracker } = {},
): void {
  app.post("/api/v1/jobs/:id/cancel", async (c) => {
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const audit = {
      actorType: "user",
      actorId: c.get("appUserId"),
      eventType: AUDIT_EVENT_TYPES.manualCancel,
      targetType: "ai_job",
      targetId: id,
      traceId: id,
    } satisfies Omit<AuditEntry, "summary">;

    for (;;) {
      const job = await getJob(db, id);
      if (!job) return c.json({ error: "not_found" }, 404);

      const { status } = job;
      switch (status) {
        case "cancelled":
          return c.json({ status });
        case "manual_review":
          return c.json({ error: "manual_review_requires_decision", current: { status } }, 409);
        case "completed":
        case "failed":
        case "unresumable":
          return c.json({ error: "already_terminal", current: { status } }, 409);
      }

      const timestamp = now();
      const nowIso = new Date(timestamp).toISOString();
      if (status === "running" && job.lease_token !== null) {
        if (job.cancel_requested === 1) {
          return c.json({ status, cancel_requested: true });
        }
        // 監査 INSERT と取消要求の確定を同じバッチに置く（即時 cancelled と同じ形）。
        // 監査だけ・要求だけが確定する中間状態を作らない。
        const guard = {
          sql: `EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND status = 'running'
                  AND lease_token = ? AND attempt_generation = ? AND cancel_requested = 0)`,
          binds: [id, job.lease_token, job.attempt_generation],
        };
        const results = await db.batch([
          auditInsertStatementGuarded(
            db,
            { ...audit, summary: { result: "cancel_requested", from_status: status } },
            nowIso,
            guard,
          ),
          db
            .prepare(
              `UPDATE ai_jobs SET cancel_requested = 1, updated_at = ${nextUpdatedAtSql}
           WHERE id = ? AND status = 'running' AND lease_token = ?
             AND attempt_generation = ? AND cancel_requested = 0`,
            )
            .bind(nowIso, id, job.lease_token, job.attempt_generation),
        ]);
        if (budget) {
          const auditMeta = results[0]?.meta;
          budget.recordD1("audit", auditMeta?.rows_read ?? 0, auditMeta?.rows_written ?? 0);
        }
        if (results.at(-1)?.meta.changes === 1) {
          await notifyJobCancel(c.env, { job_id: id });
          // U2: 席宛て（muse_gadget）の取消を席へも知らせる。宛先は保持している job 行の provider_id。
          await notifySeatJobCancel(c.env, { job_id: id, provider_id: job.provider_id });
          try {
            await notifyConversationChanged(c.env, [job.conversation_id]);
          } catch {
            // 通知経路の失敗は確定済みの業務応答へ波及させない。
          }
          return c.json({ status, cancel_requested: true });
        }
        continue;
      }

      const predicate = `id = ? AND status = ?${status === "running" ? " AND lease_token IS NULL" : ""}`;
      const binds = [id, status];
      const guard = { sql: `EXISTS (SELECT 1 FROM ai_jobs WHERE ${predicate})`, binds };
      const results = await db.batch([
        ...arrivalRecordStatement(db, {
          conversationId: job.conversation_id,
          job,
          status: "cancelled",
          nowIso,
          newMessageId: newId(timestamp),
          guard,
        }),
        auditInsertStatementGuarded(
          db,
          { ...audit, summary: { result: "cancelled", from_status: status } },
          nowIso,
          guard,
        ),
        db
          .prepare(
            `UPDATE tasks
             SET status = 'cancelled', revision = revision + 1, updated_at = ${nextUpdatedAtSql}
             WHERE linked_job_id = ? AND owner_type = 'ai_member'
               AND status IN ('todo', 'in_progress') AND (${guard.sql})`,
          )
          .bind(nowIso, id, ...guard.binds),
        ...(status === "running" ? [addTotalActiveSecStatement(db, job, nowIso, guard)] : []),
        db
          .prepare(
            `UPDATE ai_jobs
             SET status = 'cancelled',
                 ended_at = COALESCE(ended_at, ?),
                 actual_sec = COALESCE(actual_sec, ${actualSecExprSql}),
                 updated_at = ${nextUpdatedAtSql}
             WHERE ${predicate}`,
          )
          .bind(nowIso, nowIso, nowIso, ...binds),
      ]);
      if (budget) {
        const auditMeta = results[2]?.meta;
        budget.recordD1("audit", auditMeta?.rows_read ?? 0, auditMeta?.rows_written ?? 0);
      }
      if (results.at(-1)?.meta.changes === 1) {
        // U2: 即時取消の確定分岐。席宛て（muse_gadget）の時だけ席へ取消合図を送る
        // （runner への通知は足さない。宛先は保持している job 行の provider_id）。
        await notifySeatJobCancel(c.env, { job_id: id, provider_id: job.provider_id });
        // 到達記録（system 発言）の確定後に、その会話の変更を通知する（親へは通知しない）。
        try {
          await notifyConversationChanged(c.env, [job.conversation_id]);
        } catch {
          // 通知経路の失敗は確定済みの業務応答へ波及させない。
        }
        return c.json({ status: "cancelled" });
      }
    }
  });
}
