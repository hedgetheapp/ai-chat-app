import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv, WorkerEnv } from "../src/env";
import { registerRunnerJobRoutes, runCommittedSummaryRepairs } from "../src/jobs/runner-api";

// Real registered route, real SQL/guards and migrated, in-memory SQLite. This
// is a deterministic cap on changed rows, not an estimate of D1 billing.
describe("Fix E: claim takes precedence over disposable summary repairs", () => {
  const stamp = "2026-01-01T00:00:00.000Z";
  let sql: DatabaseSync;
  let db: D1Database;
  let rowsLeft: number;
  let race: string | undefined;
  let blockRepair: Promise<void> | undefined;
  let events: string[];
  let attempts: number[];
  let scheduled: Promise<unknown>[];
  function stmt(query: string, values: SQLInputValue[] = []) {
    const write = /^\s*(?:update|insert|delete)\b/i.test(query);
    const repair = /^\s*UPDATE documents SET summary_cache/i.test(query);
    const claim = /^\s*UPDATE ai_jobs AS j\s+SET status = 'running'/i.test(query);
    const execute = () => {
      const results = sql.prepare(query).all(...values);
      const changes = write ? Number(sql.prepare("SELECT changes() n").get()?.n) : 0;
      return { results, meta: { changes, rows_read: results.length, rows_written: changes } };
    };
    return {
      bind: (...args: SQLInputValue[]) => stmt(query, args),
      all: async () => execute(),
      first: async () => execute().results[0] ?? null,
      run: async () => {
        if (write) throw Error(`unexpected direct write: ${query}`);
        return execute();
      },
      execute,
      query,
      repair,
      claim,
      write,
    };
  }
  beforeEach(() => {
    sql = new DatabaseSync(":memory:");
    const dir = new URL("../../../migrations/app/", import.meta.url);
    for (const f of readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort()) {
      sql.exec(readFileSync(new URL(f, dir), "utf8"));
    }
    sql.exec(
      "INSERT INTO ai_providers(id,provider_key,display_name,adapter_type,created_at,updated_at) VALUES('p','k','Test','test','2025-12-31T00:00:00.000Z','2025-12-31T00:00:00.000Z'); INSERT INTO ai_members(id,name,provider_id,created_at,updated_at) VALUES('member','M','p','2025-12-31T00:00:00.000Z','2025-12-31T00:00:00.000Z')",
    );
    rowsLeft = 1_000;
    events = [];
    attempts = [];
    scheduled = [];
    race = undefined;
    blockRepair = undefined;
    db = {
      prepare: stmt,
      batch: async (xs: ReturnType<typeof stmt>[]) => {
        const isRepair = xs.some((x) => x.repair);
        const isClaim = xs.some((x) => x.claim);
        if (isClaim && race) {
          // Another request wins/disposes this candidate after selection and assembly.
          sql.prepare("UPDATE ai_jobs SET status='cancelled' WHERE id=?").run(race);
          race = undefined;
        }
        if (isRepair) {
          expect(xs.every((x) => x.repair)).toBe(true);
          attempts.push(xs.length);
          events.push("repair");
          if (blockRepair) await blockRepair;
        }
        sql.exec("SAVEPOINT wrapped_batch");
        try {
          const result = xs.map((x) => x.execute());
          const n = result.reduce((sum, row) => sum + row.meta.changes, 0);
          if (n > rowsLeft) throw Error("injected row-write limit");
          sql.exec("RELEASE wrapped_batch");
          rowsLeft -= n;
          if (isClaim) events.push(n ? "claimed" : "lost");
          return result;
        } catch (error) {
          sql.exec("ROLLBACK TO wrapped_batch; RELEASE wrapped_batch");
          if (isRepair) events.push("repair-rejected");
          if (isClaim) events.push("claim-rejected");
          throw error;
        }
      },
    } as unknown as D1Database;
  });
  afterEach(() => sql.close());

  function seed(k: string, n: number) {
    sql
      .prepare(
        "INSERT INTO projects(id,name,created_at,updated_at) VALUES(?,?,'2025-12-31T00:00:00.000Z','2025-12-31T00:00:00.000Z')",
      )
      .run(k, k);
    sql
      .prepare(
        "INSERT INTO conversations(id,scope_type,last_server_seq,last_turn_seq,created_at,updated_at) VALUES(?,'main',1,1,'2025-12-31T00:00:00.000Z','2025-12-31T00:00:00.000Z')",
      )
      .run(`c${k}`);
    sql
      .prepare(
        "INSERT INTO messages(id,conversation_id,server_seq,turn_seq,sender_type,content_md,structured_actions_json,created_at,updated_at) VALUES(?,?,1,1,'user','ask',?,'2025-12-31T00:00:00.000Z','2025-12-31T00:00:00.000Z')",
      )
      .run(`m${k}`, `c${k}`, JSON.stringify({ cross_reference_project_id: k }));
    sql
      .prepare(
        "INSERT INTO ai_jobs(id,message_id,conversation_id,turn_group_id,turn_seq,target_member_id,provider_id,effective_config_hash,job_type,created_at,updated_at) VALUES(?,?,?,?,1,'member','p','hash','chat_reply','2025-12-31T00:00:00.000Z','2025-12-31T00:00:00.000Z')",
      )
      .run(`j${k}`, `m${k}`, `c${k}`, `m${k}`);
    const insert = sql.prepare(
      "INSERT INTO documents(id,project_id,title,content_md,author_type,doc_status,created_at,updated_at) VALUES(?,?,?,?,'user','canonical','2025-12-31T00:00:00.000Z','2025-12-31T00:00:00.000Z')",
    );
    for (let i = 0; i < n; i++) insert.run(k + i, k, k + i, `body ${k}${i}`);
  }

  const cached = (k: string) =>
    sql
      .prepare(
        "SELECT count(*) n FROM documents WHERE project_id=? AND summary_source_sha256 IS NOT NULL",
      )
      .get(k)?.n;
  const state = (k: string) =>
    sql.prepare("SELECT status FROM ai_jobs WHERE id=?").get(`j${k}`)?.status;
  function request(useGate = true, withLifetime = false) {
    const app = new Hono<AppEnv>();
    registerRunnerJobRoutes(app, { now: () => Date.parse(stamp) });
    const waitCtx = {
      waitUntil: (p: Promise<unknown>) => scheduled.push(p),
    } as unknown as Parameters<typeof app.request>[3];
    return app.request(
      "http://local/api/v1/runner/jobs/claim",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runner_id: "test", capabilities: { crossref_v2: useGate } }),
      },
      { APP_DB: db } as WorkerEnv,
      withLifetime ? waitCtx : undefined,
    );
  }
  function verifyPack(
    payload: {
      job: { id: string };
      auxiliary_context: {
        cross_reference_pack: { documents: { id: string; summary: string }[] }[];
      };
    },
    k: string,
    n: number,
  ) {
    expect(payload.job.id).toBe(`j${k}`);
    const docs = payload.auxiliary_context.cross_reference_pack[0]?.documents;
    expect(docs).toHaveLength(n);
    expect(docs?.every((d) => d.summary === `body ${d.id}`)).toBe(true);
    expect(JSON.stringify(payload)).not.toContain("deferredSummaryRepairs");
  }
  it("when one required row is all that remains, commits the claim; repair alone rolls back", async () => {
    seed("a", 1);
    rowsLeft = 1;
    const res = await request();
    expect(res.status).toBe(200);
    verifyPack(await res.json(), "a", 1);
    expect(events).toEqual(["claimed", "repair", "repair-rejected"]);
    expect(rowsLeft).toBe(0);
    expect(state("a")).toBe("running");
    expect(cached("a")).toBe(0);
  });
  it("changing only the repair quota leaves the entire claim wire response unchanged apart from its fresh lease", async () => {
    seed("a", 1);
    const snapshot = async (limit: number) => {
      rowsLeft = limit;
      const response = await request();
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(typeof body.lease_token).toBe("string");
      expect(body.job.lease_token).toBe(body.lease_token);
      return {
        ...body,
        lease_token: "<fresh lease>",
        job: { ...body.job, lease_token: "<fresh lease>" },
      };
    };
    sql.exec("SAVEPOINT before_claim");
    const rejected = await snapshot(1);
    expect(cached("a")).toBe(0);
    sql.exec("ROLLBACK TO before_claim; RELEASE before_claim");
    const persisted = await snapshot(2);
    expect(cached("a")).toBe(1);
    expect(rejected).toStrictEqual(persisted);
  });
  it("losing candidate is discarded; winner uses at most 50 attempts across this request", async () => {
    seed("a", 70);
    seed("b", 67);
    race = "ja";
    rowsLeft = 51;
    const res = await request();
    expect(res.status).toBe(200);
    verifyPack(await res.json(), "b", 67);
    expect(events).toEqual(["lost", "claimed", "repair", "repair"]);
    expect(attempts).toEqual([25, 25]);
    expect(cached("a")).toBe(0);
    expect(cached("b")).toBe(50);
    expect(state("a")).toBe("cancelled");
    expect(state("b")).toBe("running");
    expect(rowsLeft).toBe(0);
  });
  it("a lost-only request returns 409 without spending any repair budget", async () => {
    seed("a", 20);
    race = "ja";
    expect((await request()).status).toBe(409);
    expect(events).toEqual(["lost"]);
    expect(cached("a")).toBe(0);
  });
  it("required batch failure propagates without any repair attempts", async () => {
    seed("a", 2);
    rowsLeft = 0;
    expect((await request()).status).toBe(500);
    expect(events).toEqual(["claim-rejected"]);
    expect(cached("a")).toBe(0);
    expect(state("a")).toBe("queued");
  });
  it("missing required context goes unresumable, not through the claim success branch", async () => {
    seed("a", 5);
    sql
      .prepare("UPDATE messages SET structured_actions_json=? WHERE id='ma'")
      .run(JSON.stringify({ cross_reference_project_id: "not-active" }));
    expect((await request()).status).toBe(204);
    expect(state("a")).toBe("unresumable");
    expect(attempts).toEqual([]);
    expect(cached("a")).toBe(0);
  });
  it("gate off keeps the legacy response with no attempts", async () => {
    seed("a", 1);
    rowsLeft = 1;
    const res = await request(false);
    expect(res.status).toBe(200);
    verifyPack(await res.json(), "a", 1);
    expect(events).toEqual(["claimed"]);
    expect(cached("a")).toBe(0);
  });
  it("Worker lifetime holds slow optional work without holding the HTTP response", async () => {
    seed("a", 1);
    let release!: () => void;
    blockRepair = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const res = await request(true, true);
      expect(res.status).toBe(200);
      verifyPack(await res.json(), "a", 1);
      expect(scheduled).toHaveLength(1);
      expect(state("a")).toBe("running");
      expect(cached("a")).toBe(0);
    } finally {
      release();
      await Promise.all(scheduled);
    }
    expect(cached("a")).toBe(1);
  });
  it("shared budget charges attempts even when a batch rejects; repeated use cannot exceed it", async () => {
    seed("a", 1);
    rowsLeft = 0;
    const xs = Array.from({ length: 40 }, () =>
      db.prepare("UPDATE documents SET summary_cache='v'"),
    );
    const budget = { remaining: 50 };
    await runCommittedSummaryRepairs(db, xs, budget);
    expect(budget.remaining).toBe(25);
    rowsLeft = 100;
    await runCommittedSummaryRepairs(db, xs, budget);
    expect(attempts).toEqual([25, 25]);
    expect(budget.remaining).toBe(0);
  });
});
