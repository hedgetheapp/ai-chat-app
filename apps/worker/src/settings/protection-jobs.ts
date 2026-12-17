import type { Hono } from "hono";
import type { AppEnv } from "../env";

type ProtectedJob = {
  id: string;
  title: string;
  project_name: string | null;
  target_member_name: string;
  status: "queued" | "running" | "handoff";
  created_at: string;
  started_at: string | null;
};

// 対象の存在判定も同じ SELECT 内。対象なしと、対象は存在するが 0 件とを区別する。
const targets = [
  ["providers", "ai_providers", "provider_id"],
  ["members", "ai_members", "target_member_id"],
] as const;

export function registerProtectionJobs(app: Hono<AppEnv>) {
  for (const [scope, table, owner] of targets) {
    app.get(`/api/v1/${scope}/:id/protection-jobs`, async (c) => {
      const { results } = await c.env.APP_DB.prepare(
        `
      SELECT j.id, j.status, j.created_at, j.started_at,
             p.name AS project_name, m.name AS target_member_name,
             COALESCE(
               (SELECT t.title FROM tasks t
                WHERE t.linked_job_id = j.id AND t.project_id IS j.project_id
                ORDER BY t.id ASC LIMIT 1),
               NULLIF(substr(trim(msg.content_md, char(9,10,13,32,12288)),1,80),''),
               j.job_type
             ) AS title
      FROM ${table} target
      LEFT JOIN ai_jobs j ON j.${owner}=target.id AND j.status IN ('queued','running','handoff')
      LEFT JOIN projects p ON p.id=j.project_id
      LEFT JOIN ai_members m ON m.id=j.target_member_id
      LEFT JOIN messages msg ON msg.id=j.message_id
      WHERE target.id=?
      ORDER BY j.created_at ASC, j.id ASC
    `,
      )
        .bind(c.req.param("id"))
        .all<ProtectedJob | { id: null }>();
      if (!results.length) return c.json({ error: "not_found" }, 404);
      const counts = { queued: 0, working: 0 };
      const jobs: ProtectedJob[] = [];
      for (const row of results) {
        if (row.id === null) continue;
        counts[row.status === "queued" ? "queued" : "working"]++;
        jobs.push(row);
      }
      return c.json({ counts, jobs });
    });
  }
}
