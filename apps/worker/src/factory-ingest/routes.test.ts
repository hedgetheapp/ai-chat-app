import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { FactoryEvidenceResponseSchema } from "@ai-chat-app/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Auth } from "../auth";
import type { WorkerEnv } from "../env";
import { createApp } from "../index";
import { createUnauthFailureCounter } from "../observability/unauth-failures";
import { newId } from "../settings/members";

const path = "/api/v1/factory/board-cards";
const token = "dummy-ingest-token";
const sample = {
  task_id: "example-task",
  pr_number: 42,
  head_sha: "a".repeat(40),
  round: 1,
  verdict: "PASS",
  ci_status: "green",
  summary_lines: ["Example"],
  decision_options: [
    { label: "A", description: "First" },
    { label: "B", description: "Second" },
  ],
  evidence_ref: "https://example.invalid/pack",
};

const PUBLIC_ORIGIN = "https://example.invalid";
const RUNNER_AUTH_TOKEN = "dummy-runner-token";
const cookie = "session=dummy-owner";

type Value = string | number | null;

// Execute the production statements, preserving D1 batch atomicity and changes().
function testDatabase(sqlite: DatabaseSync): D1Database {
  function prepare(sql: string, args: Value[] = []) {
    const statement = sqlite.prepare(sql);
    const execute = () => {
      if (statement.columns().length) return { results: statement.all(...args) };
      return { meta: statement.run(...args), results: [] };
    };
    return {
      bind: (...values: Value[]) => prepare(sql, values),
      execute,
      run: execute,
      all: execute,
      first: (key?: string) => {
        const row = statement.get(...args);
        return (key ? row?.[key] : row) ?? null;
      },
    };
  }
  return {
    prepare,
    batch(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}

describe("factory cards and owner decisions", () => {
  let sqlite: DatabaseSync;
  let appDb: D1Database;
  let bindings: WorkerEnv & { FACTORY_INGEST_TOKEN: string };
  let app: ReturnType<typeof createApp>;
  const owner = newId(Date.now());
  const authFor = () =>
    ({
      api: {
        getSession: ({ headers }: { headers: Headers }) => ({
          response: headers.get("Cookie") === cookie ? { user: { id: "subject" } } : null,
        }),
      },
    }) as unknown as Auth;

  beforeEach(() => {
    app = createApp({ authFor });
    sqlite = new DatabaseSync(":memory:");
    for (const name of [
      "0001_phase1_initial",
      "0037_board_cases",
      "0038_board_case_reference_revision",
      "0039_command_center_mvp",
    ]) {
      const file = new URL(`../../../../migrations/app/${name}.sql`, import.meta.url);
      sqlite.exec(readFileSync(file.pathname, "utf8"));
    }
    sqlite
      .prepare(
        "INSERT INTO app_users(id,auth_subject_id,display_name,created_at,updated_at) VALUES (?,'subject','Example','','')",
      )
      .run(owner);
    appDb = testDatabase(sqlite);
    bindings = {
      APP_DB: appDb,
      AUTH_DB: appDb,
      BETTER_AUTH_SECRET: "dummy-test-only",
      PUBLIC_ORIGIN,
      RUNNER_AUTH_TOKEN,
      FACTORY_INGEST_TOKEN: token,
      // Regression tests issue batches of validation/replay requests. Give
      // each isolated fixture its own allowance; the limit itself is tested
      // below with deliberately low settings.
      SIGNIN_RATE_LIMIT_MAX: 100,
    };
  });

  afterEach(() => sqlite.close());

  function submit(
    change: object,
    bearer: string | null = token,
    configured: string | undefined = token,
  ) {
    const env = { ...bindings, FACTORY_INGEST_TOKEN: configured };
    return app.request(
      PUBLIC_ORIGIN + path,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify({ ...sample, ...change }),
      },
      env,
    );
  }

  function request(id: string, decision?: object, authenticated = true) {
    return app.request(
      `${PUBLIC_ORIGIN}/api/v1/cases/${id}/${decision ? "decide" : "evidences"}`,
      {
        method: decision ? "POST" : "GET",
        headers: {
          Origin: PUBLIC_ORIGIN,
          "Content-Type": "application/json",
          ...(authenticated ? { Cookie: cookie } : { Authorization: `Bearer ${token}` }),
        },
        ...(decision ? { body: JSON.stringify(decision) } : {}),
      },
      bindings,
    );
  }

  async function register(task_id: string, change: object = {}) {
    const response = await submit({ task_id, ...change });
    expect(response.status).toBe(201);
    const receipt = (await response.json()) as { id: string; case_id: string };
    expect(receipt).toEqual({
      registered: true,
      id: expect.any(String),
      case_id: expect.any(String),
    });
    return receipt;
  }

  function snapshot() {
    return {
      cards: sqlite.prepare("SELECT * FROM board_cases").all(),
      packs: sqlite.prepare("SELECT * FROM board_case_evidences").all(),
      audits: sqlite.prepare("SELECT * FROM audit_logs").all(),
    };
  }

  it("mounts the endpoint and fails closed without the dedicated credential", async () => {
    expect(app.routes.some((r) => r.path === path && r.method === "POST")).toBe(true);
    expect((await submit({}, null)).status).toBe(401);
    expect((await submit({}, RUNNER_AUTH_TOKEN)).status).toBe(401);
    expect((await submit({}, token, "")).status).toBe(401);
  });

  it("records real factory auth failures, throttles the same IP, and isolates other IPs", async () => {
    let now = 0;
    const failures = createUnauthFailureCounter(() => now);
    app = createApp({ authFor, failures, now: () => now });
    const env = { ...bindings, SIGNIN_RATE_LIMIT_MAX: 2, SIGNIN_RATE_LIMIT_WINDOW_SEC: 60 };
    const post = (ip: string, bearer?: string, configured = token, change: object = {}) =>
      app.request(
        PUBLIC_ORIGIN + path,
        {
          method: "POST",
          headers: {
            "CF-Connecting-IP": ip,
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          },
          body: JSON.stringify({ ...sample, ...change }),
        },
        { ...env, FACTORY_INGEST_TOKEN: configured },
      );
    const a = "203.0.113.10";
    const b = "203.0.113.11";
    const before = snapshot();
    expect((await post(a)).status).toBe(401);
    expect((await post(a, RUNNER_AUTH_TOKEN)).status).toBe(401);
    const limited = await post(a, token);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "too_many_requests" });
    expect(limited.headers.get("Cache-Control")).toBe("private, no-store");
    expect(limited.headers.get("X-Frame-Options")).toBe("DENY");
    expect(snapshot()).toEqual(before);
    expect((await post(b, token, "")).status).toBe(401);
    expect((await post(b, token, token, { round: undefined })).status).toBe(400);
    expect(snapshot()).toEqual(before);
    expect(failures.snapshot()).toEqual([
      {
        windowStart: 0,
        counts: { factory_ingest_unauthorized: 3, factory_ingest_rate_limited: 1 },
      },
    ]);
    // Factory has not exhausted the sign-in allowance for the same IP.
    const signIn = await app.request(
      `${PUBLIC_ORIGIN}/api/auth/sign-in/social`,
      { method: "POST", headers: { Origin: PUBLIC_ORIGIN, "CF-Connecting-IP": a } },
      env,
    );
    expect(signIn.status).toBe(503); // Fixture intentionally has no Google config.
    now += 60_000;
    const accepted = await post(a, token);
    expect(accepted.status).toBe(201);
    expect(snapshot().packs).toHaveLength(1);
    expect(failures.snapshot()[0]?.counts.factory_ingest_unauthorized).toBe(3);
  });

  it("uses the production rate-limit binding with a separate factory IP key", async () => {
    const keys: string[] = [];
    const failures = createUnauthFailureCounter(() => 0);
    app = createApp({ authFor, failures, now: () => 0 });
    const before = snapshot();
    const response = await app.request(
      PUBLIC_ORIGIN + path,
      {
        method: "POST",
        headers: { "CF-Connecting-IP": "203.0.113.12", Authorization: `Bearer ${token}` },
        body: JSON.stringify(sample),
      },
      {
        ...bindings,
        SIGNIN_RATE_LIMITER: {
          async limit({ key }: { key: string }) {
            keys.push(key);
            return { success: false };
          },
        },
      },
    );
    expect(response.status).toBe(429);
    expect(keys).toEqual(["factory_ingest:203.0.113.12"]);
    expect(failures.snapshot()).toEqual([
      { windowStart: 0, counts: { factory_ingest_rate_limited: 1 } },
    ]);
    expect(snapshot()).toEqual(before);
  });

  it("allows only the exact factory POST with its token, retaining host checks", async () => {
    const env = { ...bindings, FACTORY_INGEST_TOKEN: token };
    const init = {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(sample),
    };
    expect((await app.request(`https://other.invalid${path}`, init, env)).status).toBe(404);
    expect((await app.request(`${PUBLIC_ORIGIN}${path}/extra`, init, env)).status).toBe(403);
    expect((await app.request(`${PUBLIC_ORIGIN}/api/v1/cases`, init, env)).status).toBe(403);
    expect((await app.request(`${PUBLIC_ORIGIN}/api/v1/runner/heartbeat`, init, env)).status).toBe(
      401,
    );
    expect(
      (
        await app.request(
          PUBLIC_ORIGIN + path,
          {
            ...init,
            headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN },
          },
          env,
        )
      ).status,
    ).toBe(401);
    const success = await app.request(PUBLIC_ORIGIN + path, init, env);
    expect(success.status).toBe(201);
    expect(success.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(success.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("requires the owner session for both case endpoints", async () => {
    expect((await request("missing", undefined, false)).status).toBe(401);
    expect((await request("missing", { revision: 1, decision: "approve" }, false)).status).toBe(
      401,
    );
    expect((await request("missing")).status).toBe(404);
    expect((await request("missing", { revision: 1, decision: "approve" })).status).toBe(404);
  });

  it("skips FIX_IMPL and rejects invalid evidence before writing", async () => {
    const response = await submit({ verdict: "FIX_IMPL", round: undefined });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ registered: false, reason: "FIX_IMPL" });
    for (const change of [
      { task_id: undefined },
      { pr_number: 0 },
      { verdict: undefined },
      { verdict: "OTHER" },
      { ci_status: undefined },
      { ci_status: "other" },
      { round: undefined },
      { round: null },
      { round: "1" },
      { round: 1.5 },
      { round: 0 },
      { head_sha: undefined },
      { head_sha: "bad" },
      { summary_lines: Array(6).fill("Example") },
      { summary_lines: ["a\nb"] },
      { decision_options: [] },
    ]) {
      expect((await submit(change)).status).toBe(400);
    }
    for (const table of ["board_cases", "board_case_evidences"]) {
      expect(await appDb.prepare(`SELECT count(*) AS n FROM ${table}`).first("n")).toBe(0);
    }
  });

  it("rejects an omitted round even when round 1 exists", async () => {
    await register(sample.task_id);
    const before = snapshot();
    const response = await submit({ round: undefined });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "validation_error", field: "round" });
    expect(snapshot()).toEqual(before);
  });

  it("returns the original receipt on an explicit round 1 retry", async () => {
    const first = await register(sample.task_id);
    const before = snapshot();
    const retry = await submit({ round: 1 });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(first);
    expect(snapshot()).toEqual(before);
  });

  it("stores explicit round 2 as new evidence and advances the revision", async () => {
    const first = await register(sample.task_id);
    const next = await register(sample.task_id, { round: 2 });
    expect(next.id).not.toBe(first.id);
    expect(next.case_id).toBe(first.case_id);
    expect(await (await request(first.case_id)).json()).toMatchObject({
      revision: 2,
      evidences: [
        { id: next.id, round: 2 },
        { id: first.id, round: 1 },
      ],
    });
  });

  it("normalizes whitespace, SHA case and option object keys on retry", async () => {
    const first = await register(sample.task_id);
    // Equivalent stored JSON can have different spacing and property order.
    const options = sample.decision_options.map(({ label, description }) => ({
      description,
      label,
    }));
    sqlite
      .prepare("UPDATE board_case_evidences SET decision_options_json=? WHERE id=?")
      .run(JSON.stringify(options, null, 2), first.id);
    const before = snapshot();
    const retry = await submit({
      task_id: ` ${sample.task_id} `,
      head_sha: sample.head_sha.toUpperCase(),
      summary_lines: [" Example "],
      decision_options: sample.decision_options.map((option) => ({
        ...option,
        label: ` ${option.label} `,
      })),
      evidence_ref: ` ${sample.evidence_ref} `,
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(first);
    expect(snapshot()).toEqual(before);
  });

  it("treats omitted nullable fields and null as the same content", async () => {
    const first = await register(sample.task_id, {
      pr_number: undefined,
      decision_options: null,
      evidence_ref: undefined,
    });
    const retry = await submit({
      pr_number: null,
      decision_options: undefined,
      evidence_ref: null,
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(first);
  });

  it.each([
    ["ci_status", { ci_status: "green" }],
    ["verdict", { verdict: "DESIGN_NG" }],
    ["pr_number", { pr_number: 43 }],
    ["summary_lines", { summary_lines: ["A", "C"] }],
    ["summary order", { summary_lines: ["B", "A"] }],
    ["decision_options", { decision_options: null }],
    [
      "option description",
      { decision_options: [sample.decision_options[0], { label: "B", description: "Changed" }] },
    ],
    ["option order", { decision_options: [...sample.decision_options].reverse() }],
    ["evidence_ref", { evidence_ref: "https://example.invalid/other" }],
  ] as const)("preserves the original on conflicting %s", async (_, change) => {
    const initial = { ci_status: "pending", summary_lines: ["A", "B"] };
    await register(sample.task_id, initial);
    const before = snapshot();
    const response = await submit({ ...initial, ...change });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "fingerprint_mismatch" });
    expect(snapshot()).toEqual(before);
  });

  it("preserves a decided card on both identical and conflicting retries", async () => {
    const first = await register(sample.task_id);
    const decision = await request(first.case_id, { revision: 1, decision: "approve" });
    expect(decision.status).toBe(200);
    const before = snapshot();
    expect(before.cards).toMatchObject([{ state: "completed", revision: 2 }]);
    const retry = await submit({ round: 1 });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(first);
    expect(snapshot()).toEqual(before);
    const conflict = await submit({ verdict: "ESCALATED" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "fingerprint_mismatch" });
    expect(snapshot()).toEqual(before);
  });

  it("serializes concurrent first deliveries, deduplicates retries and orders rounds", async () => {
    const task_id = "example-rounds";
    const responses = await Promise.all([submit({ task_id }), submit({ task_id, round: 1 })]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 201]);
    const [first, second] = await Promise.all(responses.map((r) => r.json()));
    expect(first).toEqual(second);
    const { case_id } = first as { case_id: string };
    expect(
      await appDb
        .prepare("SELECT count(*) AS n FROM board_cases WHERE title=?")
        .bind(task_id)
        .first("n"),
    ).toBe(1);
    const latest = await register(task_id, { round: 3, verdict: "DESIGN_NG" });
    expect(latest.case_id).toBe(case_id);
    const late = await register(task_id, { round: 2, verdict: "ESCALATED" });
    expect(late.case_id).toBe(case_id);
    const response = await request(case_id);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { revision: number; evidences: unknown[] };
    expect(body.revision).toBe(2);
    const packs = body.evidences.map((row) => FactoryEvidenceResponseSchema.parse(row));
    expect(packs.map((p) => p.round)).toEqual([3, 2, 1]);
    expect(packs[0]).toMatchObject({
      ...sample,
      task_id,
      round: 3,
      verdict: "DESIGN_NG",
      id: latest.id,
      case_id: latest.case_id,
    });
    expect(packs[1]?.verdict).toBe("ESCALATED");
    expect(body.evidences).toEqual(packs);
    expect(
      await appDb
        .prepare("SELECT condition_text FROM board_cases WHERE id=?")
        .bind(case_id)
        .first("condition_text"),
    ).toContain("DESIGN_NG");
  });

  it("separates task IDs, ignores supplied case IDs, and versions a new head", async () => {
    const a = await register("example-a");
    const b = await register("example-b", { case_id: a.case_id, state: "completed" });
    expect(b.case_id).not.toBe(a.case_id);
    const next = await register("example-a", { head_sha: "b".repeat(40) });
    expect(next.case_id).toBe(a.case_id);
    expect(await (await request(a.case_id)).json()).toMatchObject({ revision: 2 });
    expect((await request(a.case_id, { revision: 1, decision: "approve" })).status).toBe(409);
    expect(
      await appDb
        .prepare("SELECT state FROM board_cases WHERE id=?")
        .bind(b.case_id)
        .first("state"),
    ).toBe("awaiting_action");
  });

  it("rolls back the card when evidence insertion fails", async () => {
    sqlite.exec(`CREATE TRIGGER fail_pack BEFORE INSERT ON board_case_evidences
      BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    expect((await submit({})).status).toBe(500);
    expect(sqlite.prepare("SELECT count(*) AS n FROM board_cases").get()).toEqual({ n: 0 });
  });

  it("allows just one concurrent decision to write an audit entry", async () => {
    const { case_id } = await register("example-race");
    const responses = await Promise.all([
      request(case_id, { revision: 1, decision: "reject" }),
      request(case_id, { revision: 1, decision: "approve" }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const winner = responses.find((response) => response.status === 200);
    const state = responses[0].status === 200 ? "stopped" : "completed";
    expect(await winner?.json()).toEqual({ id: case_id, state, revision: 2 });
    expect(
      sqlite.prepare("SELECT count(*) AS n FROM audit_logs WHERE target_id=?").get(case_id),
    ).toEqual({ n: 1 });
  });

  it("commits one owner decision and one audit, without jobs or reopening on retry", async () => {
    const task_id = "example-decision";
    const { case_id } = await register(task_id);
    const approve = { revision: 1, decision: "approve" };
    expect((await request(case_id, { ...approve, decision: "unknown" })).status).toBe(400);
    expect((await request(case_id, { decision: "reject" })).status).toBe(400);
    const success = await request(case_id, approve);
    expect(success.status).toBe(200);
    expect(await success.json()).toEqual({ id: case_id, revision: 2, state: "completed" });
    const conflict = await request(case_id, { revision: 1, decision: "reject" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "revision_conflict", current_revision: 2 });
    expect((await submit({ task_id })).status).toBe(200);
    const db = appDb;
    expect(
      await db.prepare("SELECT revision,state FROM board_cases WHERE id=?").bind(case_id).first(),
    ).toEqual({ revision: 2, state: "completed" });
    const audit = await db
      .prepare(
        "SELECT actor_type,actor_id,event_type,summary_json FROM audit_logs WHERE target_id=?",
      )
      .bind(case_id)
      .all();
    expect(audit.results).toEqual([
      {
        actor_type: "user",
        actor_id: owner,
        event_type: "board_case.decided",
        summary_json: JSON.stringify({ decision: "approve", revision: 2 }),
      },
    ]);
    expect(await db.prepare("SELECT count(*) AS n FROM ai_jobs").first("n")).toBe(0);
  });

  it("rolls back the state update if the audit insert fails", async () => {
    const { case_id } = await register("example-rollback");
    const db = appDb;
    await db
      .prepare(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs
      BEGIN SELECT RAISE(ABORT, 'test failure'); END`)
      .run();
    try {
      expect((await request(case_id, { revision: 1, decision: "reject" })).status).toBe(500);
      expect(
        await db.prepare("SELECT state,revision FROM board_cases WHERE id=?").bind(case_id).first(),
      ).toEqual({ state: "awaiting_action", revision: 1 });
    } finally {
      await db.prepare("DROP TRIGGER fail_audit").run();
    }
  });
});
