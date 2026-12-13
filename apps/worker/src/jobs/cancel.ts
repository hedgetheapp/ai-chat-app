import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { notifyJobCancel } from "../runner-hub";
import { newId, type RouteOptions } from "../settings/members";
import { arrivalRecordStatement, getJob, nextUpdatedAtSql } from "./shared";

export function registerCancelRoutes(
  app: Hono<AppEnv>,
  { now = Date.now }: RouteOptions = {},
): void {
  app.post("/api/v1/jobs/:id/cancel", async (c) => {
    const db = c.env.APP_DB;
    const id = c.req.param("id");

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
        const { meta } = await db
          .prepare(
            `UPDATE ai_jobs SET cancel_requested = 1, updated_at = ${nextUpdatedAtSql}
           WHERE id = ? AND status = 'running' AND lease_token = ?
             AND attempt_generation = ? AND cancel_requested = 0`,
          )
          .bind(nowIso, id, job.lease_token, job.attempt_generation)
          .run();
        if (meta.changes === 1) {
          await notifyJobCancel(c.env, { job_id: id });
          return c.json({ status, cancel_requested: true });
        }
        continue;
      }

      const predicate = `id = ? AND status = ?${status === "running" ? " AND lease_token IS NULL" : ""}`;
      const binds = [id, status];
      const results = await db.batch([
        ...arrivalRecordStatement(db, {
          conversationId: job.conversation_id,
          job,
          status: "cancelled",
          nowIso,
          newMessageId: newId(timestamp),
          guard: { sql: `EXISTS (SELECT 1 FROM ai_jobs WHERE ${predicate})`, binds },
        }),
        db
          .prepare(
            `UPDATE ai_jobs SET status = 'cancelled', ended_at = ?, updated_at = ${nextUpdatedAtSql}
           WHERE ${predicate}`,
          )
          .bind(nowIso, nowIso, ...binds),
      ]);
      if (results.at(-1)?.meta.changes === 1) return c.json({ status: "cancelled" });
    }
  });
}
