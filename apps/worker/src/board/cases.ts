import { defaultWebCryptoSha256Hex, FactoryEvidenceResponseSchema } from "@ai-chat-app/shared";
import type { Context, Hono } from "hono";
import type { AppEnv } from "../env";
import { auditActor, auditTargetId } from "../observability/audit-projection";
import { newId } from "../settings/members";

export const sections = [
  "awaiting_action",
  "failed",
  "stopped",
  "review",
  "working",
  "completed",
] as const;
export type Section = (typeof sections)[number];
const states = [...sections, "cancelled"] as const;
export type CaseRow = {
  id: string;
  title: string;
  state: (typeof states)[number];
  member_id: string | null;
  project_id: string | null;
  waiting_on: "self" | "member" | "external";
  condition_kind: "deadline" | "event" | "wait";
  condition_text: string;
  conversation_id: string | null;
  job_id: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
};
const fields = [
  "title",
  "state",
  "member_id",
  "project_id",
  "waiting_on",
  "condition_kind",
  "condition_text",
  "conversation_id",
  "job_id",
] as const;
const refs = {
  member_id: "ai_members",
  project_id: "projects",
  conversation_id: "conversations",
  job_id: "ai_jobs",
} as const;
const enums: Record<string, readonly string[]> = {
  state: states,
  waiting_on: ["self", "member", "external"],
  condition_kind: ["deadline", "event", "wait"],
};
const short = (x: unknown, n: number): x is string =>
  typeof x === "string" &&
  x.trim().length > 0 &&
  x.length <= n &&
  Array.from(x).every((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127);
type Op = { request_fingerprint: string; response_json: string };
type EvidenceRow = {
  revision: number;
  summary_lines_json: string | null;
  decision_options_json: string | null;
};

async function revisionFailure(c: Context<AppEnv>, id: string) {
  const existing = await c.env.APP_DB.prepare("SELECT revision FROM board_cases WHERE id=?")
    .bind(id)
    .first<{ revision: number }>();
  return existing
    ? c.json({ error: "revision_conflict", current_revision: existing.revision }, 409)
    : c.json({ error: "not_found" }, 404);
}

export function registerCaseRoutes(app: Hono<AppEnv>, now: () => number) {
  async function write(c: Context<AppEnv>, mode: "create" | "edit" | "state") {
    const body: unknown = await c.req.json().catch(() => null);
    const invalid = (field: string) => c.json({ error: "validation_error", field }, 400);
    if (!body || typeof body !== "object" || Array.isArray(body)) return invalid("body");
    const input = body as Record<string, unknown>,
      op = input.operation_id;
    if (!short(op, 128)) return invalid("operation_id");
    const editing = mode !== "create",
      expected = input.base_revision;
    if (
      editing &&
      !(typeof expected === "number" && Number.isSafeInteger(expected) && expected >= 1)
    )
      return invalid("base_revision");
    const allowed = mode === "state" ? ["state"] : fields;
    if (
      Object.keys(input).some(
        (k) =>
          k !== "operation_id" &&
          !(editing && k === "base_revision") &&
          !(allowed as readonly string[]).includes(k),
      )
    )
      return invalid("unknown_field");
    const values: Record<string, string | null> = {};
    for (const field of fields) {
      const v = input[field];
      if (v === undefined && editing) continue;
      if (field in refs && v == null) {
        values[field] = null;
        continue;
      }
      if (
        !short(v, field === "title" ? 240 : field === "condition_text" ? 300 : 128) ||
        (enums[field] && !enums[field]?.includes(v))
      )
        return invalid(field);
      values[field] = v.trim();
    }
    if (!Object.keys(values).length) return invalid("fields");
    const db = c.env.APP_DB,
      user = c.get("appUserId"),
      pathId = c.req.param("id") ?? null;
    const fingerprint = await defaultWebCryptoSha256Hex(
      JSON.stringify([mode, pathId, expected ?? null, values]),
    );
    const lookup = () =>
      db
        .prepare(
          "SELECT request_fingerprint,response_json FROM operations WHERE app_user_id=? AND operation_id=?",
        )
        .bind(user, op)
        .first<Op>();
    const replay = (o: Op) =>
      o.request_fingerprint === fingerprint
        ? new Response(o.response_json, { headers: { "Content-Type": "application/json" } })
        : c.json({ error: "fingerprint_mismatch" }, 409);
    const previous = await lookup();
    if (previous) return replay(previous);
    for (const [key, table] of Object.entries(refs)) {
      const id = values[key];
      if (id && !(await db.prepare(`SELECT id FROM ${table} WHERE id=?`).bind(id).first()))
        return invalid(key);
    }
    const t = now(),
      stamp = new Date(t).toISOString(),
      id = editing && pathId !== null ? pathId : newId(t);
    const keys = Object.keys(values),
      binds = Object.values(values);
    const rev = editing ? Number(expected) + 1 : 1,
      response = JSON.stringify({ id, revision: rev });
    const stmt = editing
      ? db
          .prepare(
            `UPDATE board_cases SET ${keys.map((k) => k + "=?").join(",")},revision=revision+1,updated_at=? WHERE id=? AND revision=?`,
          )
          .bind(...binds, stamp, id, expected)
      : db
          .prepare(
            `INSERT INTO board_cases (id,${keys.join(",")},created_at,updated_at) VALUES (?,${keys.map(() => "?").join(",")},?,?)`,
          )
          .bind(id, ...binds, stamp, stamp);
    // Same D1 transaction: the receipt follows the successful mutation only.
    // A concurrent winner of the operation key rolls back even a successful UPDATE.
    const receipt = db
      .prepare(
        "INSERT INTO operations(app_user_id,operation_id,command_type,request_fingerprint,response_json,created_at) SELECT ?,?,?,?,?,? WHERE changes()=1",
      )
      .bind(user, op, "board_case_" + mode, fingerprint, response, stamp);
    try {
      const [writeResult] = await db.batch([stmt, receipt]);
      if (writeResult?.meta.changes === 1)
        return new Response(response, {
          status: editing ? 200 : 201,
          headers: { "Content-Type": "application/json" },
        });
    } catch (error) {
      const winner = await lookup();
      if (winner) return replay(winner);
      if (/FOREIGN KEY constraint/i.test(String(error))) return invalid("reference");
      throw error;
    }
    const winner = await lookup();
    if (winner) return replay(winner);
    return revisionFailure(c, id);
  }
  app.post("/api/v1/cases", (c) => write(c, "create"));
  app.patch("/api/v1/cases/:id", (c) => write(c, "edit"));
  app.post("/api/v1/cases/:id/state", (c) => write(c, "state"));
  app.get("/api/v1/cases/:id/evidences", async (c) => {
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const { results } = await db
      .prepare(
        `SELECT c.revision,e.* FROM board_cases c
       LEFT JOIN board_case_evidences e ON e.case_id=c.id
       WHERE c.id=? ORDER BY e.round DESC,e.rowid DESC`,
      )
      .bind(id)
      .all<EvidenceRow>();
    const current = results[0];
    if (!current) return c.json({ error: "not_found" }, 404);
    const evidences = results.flatMap((row) =>
      row.summary_lines_json === null
        ? []
        : FactoryEvidenceResponseSchema.parse({
            ...row,
            summary_lines: JSON.parse(row.summary_lines_json),
            decision_options: row.decision_options_json
              ? JSON.parse(row.decision_options_json)
              : null,
          }),
    );
    return c.json({ revision: current.revision, evidences });
  });

  app.post("/api/v1/cases/:id/decide", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => key !== "revision" && key !== "decision")
    ) {
      return c.json({ error: "validation_error", field: "body" }, 400);
    }
    const { revision, decision } = body as Record<string, unknown>;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
      return c.json({ error: "validation_error", field: "revision" }, 400);
    }
    if (decision !== "approve" && decision !== "reject") {
      return c.json({ error: "validation_error", field: "decision" }, 400);
    }
    const state = decision === "approve" ? "completed" : "stopped";
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const t = now();
    const stamp = new Date(t).toISOString();
    // Keep only the validated decision and version in the audit summary.
    // changes() refers to the CAS immediately before it in this D1 transaction.
    const [update] = await db.batch([
      db
        .prepare(
          "UPDATE board_cases SET state=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?",
        )
        .bind(state, stamp, id, revision),
      db
        .prepare(
          `INSERT INTO audit_logs
           (id,actor_type,actor_id,event_type,target_type,target_id,summary_json,created_at)
         SELECT ?,'user',?,'board_case.decided','board_case',?,?,? WHERE changes()=1`,
        )
        .bind(
          newId(t),
          auditActor(c.get("appUserId")),
          auditTargetId(id),
          JSON.stringify({ decision, revision: revision + 1 }),
          stamp,
        ),
    ]);
    if (update?.meta.changes !== 1) return revisionFailure(c, id);
    return c.json({ id, state, revision: revision + 1 });
  });
}
