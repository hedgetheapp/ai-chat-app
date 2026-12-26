import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerJobDetailRoutes } from "../src/board/job-detail";
import { registerBoardRoutes } from "../src/board/routes";
import { registerConversationRoutes } from "../src/conversations/routes";
import type { AppEnv } from "../src/env";
import { createScheduledHandler } from "../src/index";
import { processPendingHandoffs } from "../src/jobs/baton";
import { registerRunnerJobRoutes } from "../src/jobs/runner-api";
import { runLeaseSweep } from "../src/jobs/sweep";
import { AUDIT_EVENT_TYPES, auditInsertStatement } from "../src/observability/audit";
import { projectSqlSummary, projectSummary } from "../src/observability/audit-projection";
import { createBudgetTracker } from "../src/observability/budget";
import { createDenialAggregator } from "../src/observability/denial-aggregation";
import { publicId } from "../src/observability/diagnostics";

const iso = "2026-08-01T00:00:00.000Z";
const id = "00000000-0000-7000-8000-000000000001";
const base = {
  id,
  project_id: "project-1",
  message_id: "message-1",
  target_member_id: "member-1",
  conversation_id: "conv-1",
  turn_seq: 1,
  status: "failed",
  job_type: "reply",
  cancel_requested: 0,
  lease_token: "fake-owned-lease",
  attempt_generation: 1,
  max_attempts: 3,
  retry_policy: "at_least_once",
  baton_hop_count: 0,
  baton_max_hops: 4,
  started_at: iso,
  created_at: iso,
  updated_at: iso,
  ended_at: iso,
  execution_session_id: null,
  error_code: "INPUT_LIMIT_EXCEEDED",
  error_message: null as string | null,
};
const markers = [
  "unused-test-key",
  "unused-test-token",
  "unused-test-password",
  "nobody@example.invalid",
  "raw_exception_sentinel",
];
const raw =
  "api_key=" +
  markers[0] +
  " Bearer " +
  markers[1] +
  " password=" +
  markers[2] +
  " " +
  markers.slice(3).join(" ");
function assertNoRaw(value: unknown) {
  // Error.message/stack are not enumerable. Check real console arguments, not JSON.stringify(error).
  const out = JSON.stringify(value, (_, x) =>
    x instanceof Error ? String(x.stack ?? x.message) : x,
  );
  for (const marker of markers) expect(out).not.toContain(marker);
}
type Stmt = { sql: string; args: unknown[] };
function fake(rows: (sql: string) => unknown[] = () => [], rejectBatch = false) {
  const writes: Stmt[] = [];
  const meta = { changes: 1, rows_read: 1, rows_written: 1 };
  const db = {
    prepare(sql: string) {
      return {
        sql,
        args: [] as unknown[],
        bind(...args: unknown[]) {
          this.args = args;
          return this;
        },
        async all() {
          return { results: rows(sql), meta };
        },
        async first() {
          return rows(sql)[0] ?? null;
        },
        async run() {
          writes.push(this);
          return { results: [], meta };
        },
      };
    },
    async batch(stmts: Stmt[]) {
      if (rejectBatch) throw new Error(raw);
      return stmts.map((st) => {
        if (/^\s*(UPDATE|INSERT|DELETE)\b/i.test(st.sql)) writes.push(st);
        return { results: rows(st.sql), meta };
      });
    },
  };
  return { db: db as unknown as D1Database, writes };
}
const envFor = (db: D1Database) => ({ APP_DB: db }) as AppEnv["Bindings"];
afterEach(() => {
  vi.restoreAllMocks();
});

describe("T-31: bound storage, captured logs and outgoing HTTP bodies; no live services", () => {
  it("keeps the scheduled outer logger and per-job sweep logger free of raw exceptions", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = fake(() => {
      throw new Error(raw);
    });
    const scheduled = createScheduledHandler({
      budget: createBudgetTracker(),
      denials: createDenialAggregator(),
    });
    await scheduled({} as ScheduledEvent, envFor(broken.db), {} as ExecutionContext);
    const rejected = fake(() => [{ ...base, status: "running", lease_expires_at: iso }], true);
    await runLeaseSweep(rejected.db, { now: () => Date.parse(iso) });
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
    assertNoRaw(spy.mock.calls);
    expect(JSON.stringify(spy.mock.calls)).toContain(id);
  });

  it("runner fail writes the reason code and not the runner's free text (including forged breakdown.unit)", async () => {
    const f = fake((sql) => (/FROM ai_jobs/i.test(sql) ? [{ ...base, status: "running" }] : []));
    const app = new Hono<AppEnv>();
    registerRunnerJobRoutes(app);
    const res = await app.request(
      "/api/v1/runner/jobs/" + id + "/fail",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          lease_token: base.lease_token,
          attempt_generation: 1,
          error_code: base.error_code,
          error_message: raw,
          limit_breakdown: { history: 2, auxiliary: 3, limit: 4, unit: markers[0] },
        }),
      },
      envFor(f.db),
    );
    expect(res.status).toBe(200);
    const update = f.writes.find((st) => /UPDATE ai_jobs\s+SET status/.test(st.sql));
    expect(update?.args).toContain("INPUT_LIMIT_EXCEEDED");
    assertNoRaw(f.writes.map((st) => st.args));
    assertNoRaw(await res.text());
  });

  it("handoff exception goes to job AND audit binds without the exception text", async () => {
    const f = fake((sql) => {
      if (/SELECT \* FROM ai_jobs/.test(sql))
        return [{ ...base, status: "handoff", result_message_id: "message-1" }];
      if (/SELECT structured_actions_json FROM messages/.test(sql)) throw new Error(raw);
      return [];
    });
    await processPendingHandoffs(envFor(f.db), Date.parse(iso));
    const update = f.writes.find((st) => /UPDATE ai_jobs/.test(st.sql));
    const audit = f.writes.find((st) => /INSERT INTO audit_logs/.test(st.sql));
    expect(update?.args).toContain("HANDOFF_CONFIRM_ERROR");
    expect(JSON.stringify(audit?.args)).toContain("HANDOFF_CONFIRM_ERROR");
    assertNoRaw(f.writes.map((st) => st.args));
  });

  it("central audit rejects undeclared fields, unknown values in declared fields and nested secrets", async () => {
    const f = fake();
    await auditInsertStatement(
      f.db,
      {
        actorType: "worker",
        actorId: "worker",
        targetType: "ai_job",
        targetId: id,
        traceId: id,
        eventType: AUDIT_EVENT_TYPES.leaseSweep,
        summary: {
          disposition: "failed",
          retry_policy: raw,
          attempt_generation: 2,
          detail: { token: markers[1] },
        },
      },
      iso,
    ).run();
    const args = f.writes[0]?.args;
    expect(args).toContain(id);
    expect(JSON.parse(String(args?.[7]))).toEqual({ disposition: "failed", attempt_generation: 2 });
    assertNoRaw(args);
  });

  it("sweep does not copy a legacy diagnostic into a new failed job write", async () => {
    const f = fake((sql) =>
      /INDEXED BY idx_ai_jobs_claim/.test(sql)
        ? [{ ...base, status: "running", lease_expires_at: iso, error_message: raw }]
        : [],
    );
    expect((await runLeaseSweep(f.db)).processed).toBe(1);
    expect(f.writes.some((st) => /UPDATE ai_jobs/.test(st.sql))).toBe(true);
    assertNoRaw(f.writes.map((st) => st.args));
  });

  it.each([
    "/api/v1/projects/project-1/board/cards?member_id=member-1&group=failed",
    "/api/v1/jobs/" + id,
    "/api/v1/conversations/conv-1/sync",
  ])("legacy DB errors are projected without changing stored rows: %s", async (url) => {
    const legacy = { ...base, error_message: raw };
    const f = fake((sql) => {
      if (/FROM ai_jobs/.test(sql) && !/WHERE baton_source_job_id/.test(sql)) return [legacy];
      if (/FROM projects/.test(sql)) return [{ id: "project-1", status: "active" }];
      if (/last_server_seq.*FROM conversations WHERE id/.test(sql) && !/FROM messages/.test(sql))
        return [{ id: "conv-1", last_server_seq: 0, b9_revision: 0 }];
      return [];
    });
    const app = new Hono<AppEnv>();
    registerBoardRoutes(app);
    registerJobDetailRoutes(app);
    registerConversationRoutes(app);
    const res = await app.request(url, {}, envFor(f.db));
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain(id);
    expect(body).toContain("INPUT_LIMIT_EXCEEDED");
    assertNoRaw(body);
    expect(legacy.error_message).toBe(raw);
    expect(f.writes).toHaveLength(0);
  });

  it("normal system/user messages are untouched and legacy nested error replies are not echoed", async () => {
    const f = fake((sql) =>
      /FROM messages/.test(sql)
        ? [
            {
              id: "message-1",
              sender_type: "system",
              content_md: "完了通知",
              structured_actions_json: JSON.stringify({
                kind: "job_arrival",
                status: "failed",
                error_code: "PROVIDER_CONFIG_INVALID",
                error_message: raw,
                limit_breakdown: { history: 1, auxiliary: 0, limit: 2, unit: markers[1] },
              }),
            },
          ]
        : [],
    );
    const app = new Hono<AppEnv>();
    registerConversationRoutes(app);
    const res = await app.request(
      "/api/v1/conversations/conv-1/messages/message-1",
      {},
      envFor(f.db),
    );
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain("接続先の設定を確認してください。");
    expect(body).toContain("PROVIDER_CONFIG_INVALID");
    assertNoRaw(body);
    const normal = {
      id: "message-1",
      sender_type: "user",
      content_md: "普通の会話",
      structured_actions_json: null,
    };
    const res2 = await app.request(
      "/api/v1/conversations/conv-1/messages/message-1",
      {},
      envFor(fake(() => [normal]).db),
    );
    expect(await res2.json()).toEqual(normal);
  });

  it("normal approved provider change retains its evidence, rejects non-allowlisted values", async () => {
    const f = fake();
    await auditInsertStatement(
      f.db,
      {
        actorType: "user",
        actorId: id,
        targetType: "ai_provider",
        targetId: id,
        traceId: id,
        eventType: AUDIT_EVENT_TYPES.adminOperation,
        summary: {
          operation: "provider.enabled",
          result: "ok",
          changed_fields: ["is_enabled", raw],
          other: raw,
        },
      },
      iso,
    ).run();
    expect(f.writes[0]?.args.slice(1, 7)).toEqual([
      "user",
      id,
      "admin.operation",
      "ai_provider",
      id,
      id,
    ]);
    expect(JSON.parse(String(f.writes[0]?.args[7]))).toEqual({
      operation: "provider.enabled",
      result: "ok",
      changed_fields: ["is_enabled"],
    });
    assertNoRaw(f.writes[0]?.args);
  });

  it("legitimate runner failure codes keep their identity and fixed explanation", async () => {
    const app = new Hono<AppEnv>();
    registerRunnerJobRoutes(app);
    const timeout = fake((sql) =>
      /FROM ai_jobs/i.test(sql) ? [{ ...base, status: "running" }] : [],
    );
    const res = await app.request(
      "/api/v1/runner/jobs/" + id + "/fail",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          lease_token: base.lease_token,
          attempt_generation: 1,
          error_code: "CLI_TIMEOUT",
          error_message: raw,
        }),
      },
      envFor(timeout.db),
    );
    expect(res.status).toBe(200);
    const update = timeout.writes.find((st) => /UPDATE ai_jobs\s+SET status/.test(st.sql));
    expect(update?.args).toContain("CLI_TIMEOUT");
    expect(update?.args).toContain("処理が制限時間内に完了しませんでした。");
    assertNoRaw(timeout.writes.map((st) => st.args));

    const unavailable = fake((sql) =>
      /FROM ai_jobs/i.test(sql)
        ? [{ ...base, status: "running", retry_policy: "manual_review_on_unknown" }]
        : [],
    );
    const res2 = await app.request(
      "/api/v1/runner/jobs/" + id + "/fail",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          lease_token: base.lease_token,
          attempt_generation: 1,
          error_code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
          error_message: raw,
          limit_breakdown: { history: 20000, auxiliary: 0, limit: 50000, unit: "utf8_bytes" },
        }),
      },
      envFor(unavailable.db),
    );
    expect(res2.status).toBe(200);
    const update2 = unavailable.writes.find((st) => /UPDATE ai_jobs\s+SET status/.test(st.sql));
    expect(update2?.args).toContain("manual_review");
    expect(update2?.args).toContain("EXECUTION_OUTCOME_UNKNOWN");
    expect(
      update2?.args.some(
        (a) => typeof a === "string" && a.includes("PROVIDER_TEMPORARILY_UNAVAILABLE"),
      ),
    ).toBe(true);
    // The measured input breakdown survives in the arrival record with its real unit.
    expect(JSON.stringify(unavailable.writes.map((st) => st.args))).toContain("utf8_bytes");
    expect(JSON.stringify(unavailable.writes.map((st) => st.args))).toContain("20000");
    assertNoRaw(unavailable.writes.map((st) => st.args));
  });

  it("legitimate audit actors, operations and summaries survive the projection", async () => {
    const betterAuthId = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
    const f = fake();
    await auditInsertStatement(
      f.db,
      {
        actorType: "user",
        actorId: betterAuthId,
        targetType: "ai_member",
        targetId: id,
        traceId: id,
        eventType: AUDIT_EVENT_TYPES.adminOperation,
        summary: {
          operation: "member.create",
          result: "ok",
          changed_fields: ["name", "default_model"],
        },
      },
      iso,
    ).run();
    expect(f.writes[0]?.args.slice(1, 7)).toEqual([
      "user",
      betterAuthId,
      "admin.operation",
      "ai_member",
      id,
      id,
    ]);
    expect(JSON.parse(String(f.writes[0]?.args[7]))).toEqual({
      operation: "member.create",
      result: "ok",
      changed_fields: ["name", "default_model"],
    });

    const g = fake();
    await auditInsertStatement(
      g.db,
      {
        actorType: "user",
        actorId: id,
        targetType: "lesson",
        targetId: id,
        traceId: id,
        eventType: AUDIT_EVENT_TYPES.lessonApproved,
        summary: { revision: 3, status: "approved" },
      },
      iso,
    ).run();
    expect(JSON.parse(String(g.writes[0]?.args[7]))).toEqual({ revision: 3, status: "approved" });

    const h = fake();
    await auditInsertStatement(
      h.db,
      {
        actorType: "user",
        actorId: betterAuthId,
        targetType: "app_user",
        targetId: betterAuthId,
        traceId: id,
        eventType: AUDIT_EVENT_TYPES.deniedAggregated,
        summary: {
          operation: "require_single_user",
          reason: "single_user_mismatch",
          count: 2,
          window_start: iso,
          window_end: iso,
        },
      },
      iso,
    ).run();
    expect(h.writes[0]?.args.slice(1, 7)).toEqual([
      "user",
      betterAuthId,
      "authz.denied_aggregated",
      "app_user",
      betterAuthId,
      id,
    ]);
    expect(JSON.parse(String(h.writes[0]?.args[7]))).toEqual({
      operation: "require_single_user",
      reason: "single_user_mismatch",
      count: 2,
      window_start: iso,
      window_end: iso,
    });
  });

  it("validated handoff acceptance detail is stored; a forged detail is replaced", async () => {
    const f = fake();
    await auditInsertStatement(
      f.db,
      {
        actorType: "worker",
        actorId: "worker",
        targetType: "ai_job",
        targetId: id,
        traceId: id,
        eventType: AUDIT_EVENT_TYPES.handoffConfirmDeferred,
        summary: {
          reason_code: "HANDOFF_ACCEPTANCE_FAILED",
          reason_detail: "member_not_nominatable (member_archived)",
          deferred_at: iso,
          next_retry_at: iso,
        },
      },
      iso,
    ).run();
    expect(JSON.parse(String(f.writes[0]?.args[7]))).toEqual({
      reason_code: "HANDOFF_ACCEPTANCE_FAILED",
      reason_detail: "member_not_nominatable (member_archived)",
      deferred_at: iso,
      next_retry_at: iso,
    });
    const g = fake();
    await auditInsertStatement(
      g.db,
      {
        actorType: "worker",
        actorId: "worker",
        targetType: "ai_job",
        targetId: id,
        traceId: id,
        eventType: AUDIT_EVENT_TYPES.handoffConfirmDeferred,
        summary: {
          reason_code: "HANDOFF_ACCEPTANCE_FAILED",
          reason_detail: raw,
          deferred_at: iso,
          next_retry_at: iso,
        },
      },
      iso,
    ).run();
    expect(JSON.parse(String(g.writes[0]?.args[7]))).toEqual({
      reason_code: "HANDOFF_ACCEPTANCE_FAILED",
      reason_detail: "引き継ぎを受理できませんでした。",
      deferred_at: iso,
      next_retry_at: iso,
    });
    assertNoRaw(g.writes[0]?.args);
  });

  it("arrival records keep their non-secret generated fields while diagnostics are projected", async () => {
    const f = fake((sql) =>
      /FROM messages/.test(sql)
        ? [
            {
              id: "message-1",
              sender_type: "system",
              content_md: "",
              structured_actions_json: JSON.stringify({
                type: "job_state",
                job_id: id,
                status: "manual_review",
                target_member_id: "member-1",
                approval_payload: { decision: "approved" },
                error_code: "EXECUTION_OUTCOME_UNKNOWN",
                error_message: raw,
                limit_breakdown: { history: 20000, auxiliary: 0, limit: 50000, unit: "utf8_bytes" },
              }),
            },
          ]
        : [],
    );
    const app = new Hono<AppEnv>();
    registerConversationRoutes(app);
    const res = await app.request(
      "/api/v1/conversations/conv-1/messages/message-1",
      {},
      envFor(f.db),
    );
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain("job_state");
    expect(body).toContain("member-1");
    expect(body).toContain("approved");
    expect(body).toContain("utf8_bytes");
    expect(body).toContain("処理の成否を確認できませんでした。");
    assertNoRaw(body);
  });

  it("digit-leading 32-char Better Auth IDs survive as audit actor and target; other digit-leading tokens do not", async () => {
    const digitId = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d";
    expect(publicId(digitId)).toBe(digitId);
    expect(publicId("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6")).toBe("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6");
    expect(publicId("123abc")).toBeNull();
    const f = fake();
    await auditInsertStatement(
      f.db,
      {
        actorType: "user",
        actorId: digitId,
        targetType: "app_user",
        targetId: digitId,
        traceId: id,
        eventType: AUDIT_EVENT_TYPES.deniedAggregated,
        summary: {
          operation: "require_single_user",
          reason: "single_user_mismatch",
          count: 1,
          window_start: iso,
          window_end: iso,
        },
      },
      iso,
    ).run();
    expect(f.writes[0]?.args.slice(1, 7)).toEqual([
      "user",
      digitId,
      "authz.denied_aggregated",
      "app_user",
      digitId,
      id,
    ]);
    expect(JSON.parse(String(f.writes[0]?.args[7]))).toEqual({
      operation: "require_single_user",
      reason: "single_user_mismatch",
      count: 1,
      window_start: iso,
      window_end: iso,
    });
  });

  it("SQL and JS audit projections agree on task item keys (isolated D1)", async () => {
    const { Miniflare } = await import("miniflare");
    const mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok') } }",
      d1Databases: { DB: "secret-egress-projection" },
    });
    const d1 = await mf.getD1Database("DB");
    try {
      const sqlSummary = async (
        rawDoc: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        const row = await d1
          .prepare("SELECT " + projectSqlSummary("task.organization_applied", "?") + " AS summary")
          .bind(JSON.stringify(rawDoc))
          .first<{ summary: string }>();
        return JSON.parse(String(row?.summary)) as Record<string, unknown>;
      };
      const baseDoc = {
        operation_id: id,
        target_date: "2026-08-01",
        approval_basis_kind: "card",
        approved_at: iso,
      };
      const mixed: Record<string, unknown> = {
        ...baseDoc,
        applied_item_keys: [
          "add-1",
          "sk-dummy123456",
          "SK-DUMMY123456",
          "ghp_dummy123456",
          "AKIA1234567890ABCDEF",
          "akia1234567890abcdef",
          "ab-sk-dummy1234",
          "AKIA1234567890ABCDEF-x",
          "_lead",
          "-lead",
          "has space",
          "with.dot",
          "a".repeat(65),
          42,
          "sk-abcde-",
          "AKIA1234567890ABCDEFG",
          "xghp_dummy123456",
          "add-2",
        ],
      };
      const cases: Record<string, unknown>[] = [
        { ...baseDoc, applied_item_keys: ["add-1", "add-2", "reorder-3"] },
        { ...baseDoc, applied_item_keys: ["add-1", "add-1", "add-2"] },
        { ...baseDoc, applied_item_keys: [] },
        mixed,
        { ...baseDoc },
        { ...baseDoc, applied_item_keys: "add-1" },
      ];
      for (const rawDoc of cases) {
        expect(await sqlSummary(rawDoc)).toEqual(
          projectSummary("task.organization_applied", rawDoc),
        );
      }
      // Credential-shaped and malformed keys are absent from BOTH summaries;
      // the boundary-exact shapes the JS credential filter keeps are kept by both.
      const expectedKept = [
        "add-1",
        "sk-abcde-",
        "AKIA1234567890ABCDEFG",
        "xghp_dummy123456",
        "add-2",
      ];
      expect(projectSummary("task.organization_applied", mixed).applied_item_keys).toEqual(
        expectedKept,
      );
      expect((await sqlSummary(mixed)).applied_item_keys).toEqual(expectedKept);
    } finally {
      await mf.dispose();
    }
  }, 60_000);

  it("drops whole out-of-alphabet keys and preserves valid neighbors in order (JS and isolated D1)", async () => {
    const { Miniflare } = await import("miniflare");
    const mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok') } }",
      d1Databases: { DB: "item-key-whole-value" },
    });
    try {
      const db = await mf.getD1Database("DB");
      const query = db.prepare(
        "SELECT " + projectSqlSummary("task.organization_applied", "?") + " AS summary",
      );
      const boundary = "a".repeat(64);
      const controls = Array.from({ length: 32 }, (_, n) => String.fromCharCode(n));
      for (const ch of [...controls, String.fromCharCode(127), "あ"]) {
        const input = {
          applied_item_keys: [
            "add-2",
            ch + "x",
            "add-2",
            "x" + ch + "y",
            boundary,
            "x" + ch,
            "a".repeat(65),
            "add-1",
          ],
        };
        const expected = { applied_item_keys: ["add-2", "add-2", boundary, "add-1"] };
        expect(projectSummary("task.organization_applied", input)).toEqual(expected);
        const row = await query.bind(JSON.stringify(input)).first<{ summary: string }>();
        expect(JSON.parse(String(row?.summary))).toEqual(expected);
      }
    } finally {
      await mf.dispose();
    }
  }, 60_000);

  it("opaque runner code is not persisted; replay distinguishes different unknown reports", async () => {
    let state: Record<string, unknown> = { ...base, status: "running", max_attempts: 1 };
    const f = fake((sql) => (/FROM ai_jobs/.test(sql) ? [state] : []));
    const app = new Hono<AppEnv>();
    registerRunnerJobRoutes(app);
    const report = (code: string) =>
      app.request(
        "/api/v1/runner/jobs/" + id + "/fail",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            lease_token: base.lease_token,
            attempt_generation: 1,
            error_code: code,
            error_message: raw,
          }),
        },
        envFor(f.db),
      );
    expect((await report(raw)).status).toBe(200);
    const st = f.writes.find((entry) => /UPDATE ai_jobs\s+SET status/.test(entry.sql));
    expect(st?.args[1]).toBe("ATTEMPTS_EXHAUSTED");
    assertNoRaw(f.writes.map((entry) => entry.args));
    state = {
      ...state,
      status: st?.args[0],
      error_code: st?.args[1],
      error_message: st?.args[2],
      lease_token: null,
      ended_at: iso,
    };
    const count = f.writes.length;
    expect((await report(raw)).status).toBe(200);
    expect((await report("another-unlisted-fake-cause")).status).toBe(409);
    expect(f.writes).toHaveLength(count);
  });
});
