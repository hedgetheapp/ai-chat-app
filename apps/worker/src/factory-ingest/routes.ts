import { FactoryEvidenceInputSchema } from "@ai-chat-app/shared";
import { Hono } from "hono";
import type { AppEnv, WorkerEnv } from "../env";
import { timingSafeEqual } from "../security/runner-auth";
import { newId } from "../settings/members";

type FactoryBindings = WorkerEnv & { FACTORY_INGEST_TOKEN?: string };

// The factory must supply the round. Only the server assigns the case.
const registrationSchema = FactoryEvidenceInputSchema.omit({ case_id: true })
  .extend({ round: FactoryEvidenceInputSchema.shape.round.unwrap() })
  // Give incoming and stored packs the same property order and nulls.
  // The order of lines and choices is significant.
  .transform((pack) => ({
    task_id: pack.task_id,
    head_sha: pack.head_sha.toLowerCase(),
    round: pack.round,
    pr_number: pack.pr_number ?? null,
    verdict: pack.verdict,
    ci_status: pack.ci_status,
    summary_lines: pack.summary_lines,
    decision_options: pack.decision_options ?? null,
    evidence_ref: pack.evidence_ref ?? null,
  }));

type EvidenceRow = {
  id: string;
  case_id: string;
  summary_lines_json: string;
  decision_options_json: string | null;
};

export function registerFactoryIngestRoutes(app: Hono<AppEnv>): void {
  const factory = new Hono<AppEnv>();
  factory.post("/api/v1/factory/board-cards", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const expected = (c.env as FactoryBindings).FACTORY_INGEST_TOKEN;
    const token = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(
      c.req.header("Authorization") ?? "",
    )?.[1];
    if (!expected || !token || !timingSafeEqual(token, expected)) {
      return c.json({ error: "unauthorized" }, 401);
    }

    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "validation_error", field: "body" }, 400);
    }
    if ("verdict" in body && body.verdict === "FIX_IMPL") {
      return c.json({ registered: false, reason: "FIX_IMPL" });
    }

    const parsed = registrationSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: "validation_error", field: parsed.error.issues[0]?.path[0] }, 400);
    }
    const input = parsed.data;
    const task = input.task_id;
    if (
      task.length > 240 ||
      Array.from(task).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
    ) {
      return c.json({ error: "validation_error", field: "task_id" }, 400);
    }

    const db = c.env.APP_DB;
    const now = Date.now();
    const candidate = newId(now);
    const stamp = new Date(now).toISOString();
    const id = newId(now);
    const condition = `${input.verdict} · CI ${input.ci_status} · round ${input.round}`;
    // 0037 has no task_id column. Resolve the mapping through 0039 inside the
    // same D1 batch as both inserts, including concurrent first deliveries.
    const results = await db.batch<EvidenceRow>([
      db
        .prepare(
          `INSERT INTO board_cases
           (id,title,state,waiting_on,condition_kind,condition_text,created_at,updated_at)
         SELECT ?,?,'awaiting_action','self','event',?,?,?
         WHERE NOT EXISTS (SELECT 1 FROM board_case_evidences WHERE task_id=?)`,
        )
        .bind(candidate, task, condition, stamp, stamp, task),
      db
        .prepare(
          `INSERT INTO board_case_evidences
           (id,case_id,task_id,pr_number,head_sha,round,verdict,ci_status,
            summary_lines_json,decision_options_json,evidence_ref,created_at,updated_at)
         VALUES (?,COALESCE((SELECT case_id FROM board_case_evidences WHERE task_id=? LIMIT 1),?),
                 ?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(task_id,head_sha,round) DO NOTHING`,
        )
        .bind(
          id,
          task,
          candidate,
          task,
          input.pr_number,
          input.head_sha,
          input.round,
          input.verdict,
          input.ci_status,
          JSON.stringify(input.summary_lines),
          input.decision_options ? JSON.stringify(input.decision_options) : null,
          input.evidence_ref,
          stamp,
          stamp,
        ),
      // Only a newly inserted, current pack on an existing case invalidates
      // the user's revision. A retry or late older round cannot undo a decision.
      db
        .prepare(
          `UPDATE board_cases SET state='awaiting_action',waiting_on='self',condition_kind='event',
           condition_text=?,revision=revision+1,updated_at=?
         WHERE id=(SELECT case_id FROM board_case_evidences WHERE id=?) AND id<>?
           AND NOT EXISTS (SELECT 1 FROM board_case_evidences WHERE task_id=? AND round>?)`,
        )
        .bind(condition, stamp, id, candidate, task, input.round),
      db
        .prepare(
          `SELECT id,case_id,task_id,head_sha,round,pr_number,verdict,ci_status,
                  summary_lines_json,decision_options_json,evidence_ref
           FROM board_case_evidences WHERE task_id=? AND head_sha=? AND round=?`,
        )
        .bind(task, input.head_sha, input.round),
    ]);
    const row = results[3]?.results[0];
    if (!row) throw new Error("Missing evidence receipt");
    const inserted = results[1]?.meta.changes === 1;
    if (!inserted) {
      const stored = registrationSchema.safeParse({
        ...row,
        summary_lines: JSON.parse(row.summary_lines_json),
        decision_options: row.decision_options_json ? JSON.parse(row.decision_options_json) : null,
      });
      if (!stored.success || JSON.stringify(stored.data) !== JSON.stringify(input)) {
        return c.json({ error: "fingerprint_mismatch" }, 409);
      }
    }
    return c.json({ registered: true, id: row.id, case_id: row.case_id }, inserted ? 201 : 200);
  });

  // The mount point follows the UI session gate. Insert only this exact POST
  // before /api/v1/* at startup. Keep host checks, counters and the relative
  // order of every existing route. Hono indexes handlers when added, so the
  // public route list and matcher must be populated in the same order.
  const gate = app.routes.findIndex((r) => r.method === "ALL" && r.path === "/api/v1/*");
  if (gate < 0) {
    app.route("/", factory);
    return;
  }
  const routes = [...app.routes.slice(0, gate), ...factory.routes, ...app.routes.slice(gate)];
  const { router } = new Hono<AppEnv>();
  for (const route of routes) {
    router.add(route.method, route.path, [route.handler, route]);
  }
  app.routes = routes;
  app.router = router;
}
