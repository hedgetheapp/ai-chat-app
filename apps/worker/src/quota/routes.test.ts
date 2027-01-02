import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ONLINE_WINDOW_SEC, QuotaSummaryResponseSchema } from "@ai-chat-app/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAiHttpStateStore } from "../../../runner/src/openai-http-state";
import type { AppEnv } from "../env";
import { registerQuotaRoutes } from "./routes";
import { tokenTotal } from "./summary";

const now = "2027-01-01T12:00:00.000Z";
const app = new Hono<AppEnv>();
registerQuotaRoutes(app);

let db: DatabaseSync;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(now) });
  db = new DatabaseSync(":memory:");
  for (const migration of [
    "0001_phase1_initial.sql",
    "0004_runner_heartbeats.sql",
    "0014_job_adapter_observability.sql",
    "0041_quota_perf_index.sql",
  ]) {
    const url = new URL(`../../../../migrations/app/${migration}`, import.meta.url);
    db.exec(readFileSync(url.pathname, "utf8"));
  }
});

afterEach(() => {
  db.close();
  vi.useRealTimers();
});

// Only adapt D1's batch interface. SQLite executes the production aggregation.
async function summary(explain?: (sql: string, values: string[]) => void) {
  const adapter = {
    prepare(sql: string) {
      return {
        bind:
          (...values: string[]) =>
          () => {
            if (sql.includes("WITH periods(")) explain?.(sql, values);
            return db.prepare(sql).all(...values);
          },
      };
    },
    async batch(queries: (() => unknown[])[]) {
      return queries.map((query) => ({ success: true, results: query() }));
    },
  };
  const response = await app.request("/api/v1/quota/summary", {}, {
    APP_DB: adapter,
  } as unknown as AppEnv["Bindings"]);
  expect(response.status).toBe(200);
  const body = await response.json();
  const parsed = QuotaSummaryResponseSchema.parse(body);
  expect(body).toEqual(parsed);
  return parsed.entries;
}

function seed() {
  db.exec(`
    INSERT INTO ai_providers (id, provider_key, display_name, adapter_type, created_at, updated_at)
      VALUES ('p1','alpha','Alpha','dummy','${now}','${now}'),
             ('p2','beta','Beta','dummy','${now}','${now}');
    INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
      VALUES ('a','A','p1','${now}','${now}'), ('b','B','p1','${now}','${now}'),
             ('c','C','p2','${now}','${now}');
    INSERT INTO conversations (id, scope_type, created_at, updated_at)
      VALUES ('conv','main','${now}','${now}');
    INSERT INTO messages (id, conversation_id, server_seq, turn_seq, sender_type, content_md, created_at, updated_at)
      VALUES ('msg','conv',1,1,'user','dummy','${now}','${now}');
  `);
}

function job(id: string, ended: string, tokens: number | null, seat = "a", provider = "p1") {
  db.prepare(`INSERT INTO ai_jobs
    (id, message_id, conversation_id, turn_group_id, turn_seq, target_member_id, provider_id,
     effective_config_hash, job_type, status, ended_at, usage_total_tokens, created_at, updated_at)
    VALUES (?, 'msg','conv','msg',1,?,?,'dummy','chat_reply','completed',?,?,?,?)`).run(
    id,
    seat,
    provider,
    ended,
    tokens,
    ended,
    ended,
  );
}

function heartbeat(id: string, health: string, ageMs = 0) {
  db.prepare(`INSERT OR REPLACE INTO runner_heartbeats
    (runner_id, host_label, boot_id, provider_health_json, last_heartbeat_at)
    VALUES (?, 'dummy','boot',?,?)`).run(id, health, new Date(Date.now() - ageMs).toISOString());
}

describe("GET /api/v1/quota/summary", () => {
  it("applies 0041 idempotently and searches completed time windows without changing totals", async () => {
    const name = "idx_ai_jobs_completed_ended";
    const migration: string = readFileSync(
      new URL("../../../../migrations/app/0041_quota_perf_index.sql", import.meta.url).pathname,
      "utf8",
    );
    // Compare the exact production API aggregation before and after installing
    // the index, with a ledger containing old and non-completed jobs.
    db.exec("DROP INDEX idx_ai_jobs_completed_ended");
    seed();
    for (let i = 0; i < 128; i += 1) {
      const older = new Date(Date.parse("2026-01-01T00:00:00Z") + i * 86_400_000).toISOString();
      job(`old-${i}`, older, 500);
      job(`failed-${i}`, now, 100);
    }
    db.exec("UPDATE ai_jobs SET status = 'failed' WHERE id LIKE 'failed-%'");
    job("current", now, 7);
    const before = await summary();
    db.exec(migration);
    db.exec(migration);
    db.exec("ANALYZE");

    expect(db.prepare("PRAGMA index_list(ai_jobs)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name, unique: 0, partial: 1 })]),
    );
    expect(
      db
        .prepare("PRAGMA index_info(idx_ai_jobs_completed_ended)")
        .all()
        .map((row) => row.name),
    ).toEqual(["ended_at", "provider_id", "target_member_id"]);
    const definition = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name);
    expect(definition?.sql).toMatch(/WHERE\s+status\s*=\s*'completed'/i);

    const details: string[] = [];
    const after = await summary((sql, values) => {
      for (const row of db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values)) {
        details.push(String(row.detail));
      }
    });
    expect(after).toEqual(before);
    expect(
      after.find(
        (entry) =>
          entry.provider === "alpha" && entry.seat_id === null && entry.period_kind === "month",
      )?.totals[0]?.used,
    ).toBe(7);
    expect(details.some((line) => line.includes("SEARCH j") && line.includes(name))).toBe(true);
  });

  it("returns an empty list for an empty ledger", async () => {
    expect(await summary()).toEqual([]);
  });

  it("keeps registered providers and seats without inventing counters or resets", async () => {
    seed();
    db.exec("DELETE FROM ai_members WHERE id = 'c'");
    job("unreported", now, null);
    const entries = await summary();
    expect(entries).toHaveLength(12);
    expect(entries.filter((e) => e.provider === "beta").map((e) => e.seat_id)).toEqual([
      null,
      null,
      null,
    ]);
    for (const entry of entries) {
      expect(entry).toMatchObject({ totals: [], connection_status: "unknown", resets_at: null });
    }
  });

  it("uses closed starts and open ends across the UTC year boundary and a Monday week", async () => {
    seed();
    job("old", "2026-12-27T23:59:59.999Z", 64);
    job("monday", "2026-12-28T00:00:00.000Z", 8);
    job("december", "2026-12-31T23:59:59.999Z", 4);
    job("january", "2027-01-01T00:00:00.000Z", 2);
    job("current", now, 1);
    job("future", "2027-01-01T12:00:00.001Z", 32);
    const entries = (await summary()).filter((e) => e.seat_id === "a");
    expect(
      entries.map((e) => [e.period_kind, e.period_start, e.period_end, e.totals[0]?.used]),
    ).toEqual([
      ["day", "2027-01-01T00:00:00.000Z", "2027-01-02T00:00:00.000Z", 3],
      ["week", "2026-12-28T00:00:00.000Z", "2027-01-04T00:00:00.000Z", 15],
      ["month", "2027-01-01T00:00:00.000Z", "2027-02-01T00:00:00.000Z", 3],
    ]);
  });

  it("rolls over the week at Monday midnight and includes leap day in February", async () => {
    seed();
    job("february", "2028-02-01T00:00:00.000Z", 1);
    job("sunday", "2028-02-27T23:59:59.999Z", 2);
    job("monday", "2028-02-28T00:00:00.000Z", 4);
    const totals = async () =>
      (await summary()).filter((e) => e.seat_id === "a").map((e) => e.totals[0]?.used);
    vi.setSystemTime("2028-02-27T23:59:59.999Z");
    expect(await totals()).toEqual([2, 2, 3]);
    vi.setSystemTime("2028-02-28T00:00:00.000Z");
    expect(await totals()).toEqual([4, 4, 7]);
    vi.setSystemTime("2028-02-29T00:00:00.000Z");
    expect(await totals()).toEqual([undefined, 4, 7]);
    expect((await summary()).find((e) => e.period_kind === "month")?.period_end).toBe(
      "2028-03-01T00:00:00.000Z",
    );
    vi.setSystemTime("2028-03-01T00:00:00.000Z");
    expect(await totals()).toEqual([undefined, 4, undefined]);
  });

  it("rolls up each job once by its original provider and seat, even after a reassignment", async () => {
    seed();
    job("one", now, 3);
    job("two", now, 5);
    job("other", now, 2, "b");
    job("zero", now, 0, "c", "p2");
    db.exec("UPDATE ai_members SET provider_id = 'p2' WHERE id = 'a'");
    job("moved", now, 7, "a", "p2");
    const entries = await summary();
    expect(entries).toHaveLength(18);
    expect(
      entries
        .filter((e) => e.period_kind === "day")
        .map((e) => [e.provider, e.seat_id, e.totals[0]?.used]),
    ).toEqual([
      ["alpha", null, 10],
      ["alpha", "a", 8],
      ["alpha", "b", 2],
      ["beta", null, 7],
      ["beta", "a", 7],
      ["beta", "c", 0],
    ]);
  });

  it("sums reported resources independently, without inferring missing total tokens", async () => {
    seed();
    job("one", now, null);
    job("two", now, null);
    job("failed", now, 99);
    db.exec(`
      UPDATE ai_jobs SET usage_input_tokens = 3, usage_cached_tokens = 1 WHERE id = 'one';
      UPDATE ai_jobs SET usage_input_tokens = 2, usage_output_tokens = 4, usage_thinking_tokens = 0 WHERE id = 'two';
      UPDATE ai_jobs SET status = 'failed' WHERE id = 'failed';
    `);
    const entries = (await summary()).filter((e) => e.provider === "alpha" && e.seat_id === null);
    expect(entries[0]?.totals).toEqual([
      { resource: "input_tokens", unit: "tokens", used: 5, limit: null, usage_rate: null },
      { resource: "output_tokens", unit: "tokens", used: 4, limit: null, usage_rate: null },
      { resource: "thinking_tokens", unit: "tokens", used: 0, limit: null, usage_rate: null },
      { resource: "cached_tokens", unit: "tokens", used: 1, limit: null, usage_rate: null },
    ]);
  });

  it("uses the most recent heartbeat per provider and ignores unrelated metadata", async () => {
    seed();
    const earlier = new Date(Date.now() - 1000).toISOString();
    heartbeat(
      "older",
      JSON.stringify({
        alpha: { available: false, observed_at: earlier },
        beta: { available: false, observed_at: earlier },
      }),
      1000,
    );
    heartbeat(
      "newer",
      JSON.stringify({ alpha: { state: "active", observed_at: now, extra: "dummy" } }),
    );
    const entries = await summary();
    for (const entry of entries) {
      expect(entry.connection_status).toBe(
        entry.provider === "alpha" ? "connected" : "disconnected",
      );
    }
  });

  it("accepts success up to 60 seconds old and rejects older success in the same heartbeat", async () => {
    seed();
    heartbeat(
      "runner",
      JSON.stringify({
        alpha: { state: "active", observed_at: "2027-01-01T11:59:00.000Z" },
        beta: { state: "active", observed_at: "2027-01-01T11:58:59.999Z" },
      }),
    );
    for (const entry of await summary()) {
      expect(entry.connection_status).toBe(entry.provider === "alpha" ? "connected" : "unknown");
    }
  });

  it("expires a success replayed after a network failure until a new success arrives", async () => {
    seed();
    const store = new OpenAiHttpStateStore();
    const report = () => heartbeat("runner", JSON.stringify({ alpha: store.snapshot() }));
    const status = async () =>
      (await summary()).find((e) => e.provider === "alpha")?.connection_status;
    store.apply({ type: "inference_succeeded", at: now });
    report();
    expect(await status()).toBe("connected");

    vi.advanceTimersByTime(61_000);
    store.apply({ type: "inference_failed", kind: "network", at: new Date().toISOString() });
    expect(store.snapshot()).toEqual({ state: "active", observed_at: now });
    report();
    expect(await status()).toBe("unknown");

    vi.advanceTimersByTime(1000);
    store.apply({ type: "inference_succeeded", at: new Date().toISOString() });
    report();
    expect(await status()).toBe("connected");
  });

  it("requires a valid, non-future observation time for state and availability", async () => {
    seed();
    heartbeat(
      "runner",
      JSON.stringify({ alpha: { state: "active" }, beta: { available: false, observed_at: null } }),
    );
    for (const entry of await summary()) expect(entry.connection_status).toBe("unknown");
    heartbeat(
      "runner",
      JSON.stringify({
        alpha: { state: "active", observed_at: "invalid" },
        beta: { available: true, observed_at: "2027-01-01T12:00:00.001Z" },
      }),
    );
    for (const entry of await summary()) expect(entry.connection_status).toBe("unknown");
  });

  it("treats pricing and missing-model stops as unknown connectivity", async () => {
    seed();
    heartbeat(
      "runner",
      JSON.stringify({
        alpha: { state: "stopped_intervention", reason: "free_tier_changed", observed_at: now },
        beta: { state: "stopped_intervention", reason: "model_missing", observed_at: now },
      }),
    );
    for (const entry of await summary()) expect(entry.connection_status).toBe("unknown");
  });

  it("distinguishes a stop without a reason from an observed connection", async () => {
    seed();
    heartbeat(
      "runner",
      JSON.stringify({
        alpha: { state: "stopped_intervention", observed_at: now },
        beta: { state: "connected_unverified", observed_at: now },
      }),
    );
    for (const entry of await summary()) {
      expect(entry.connection_status).toBe(entry.provider === "alpha" ? "unknown" : "connected");
    }
  });

  it("uses independent availability observations even during intervention", async () => {
    seed();
    const stopped = { state: "stopped_intervention", reason: "key_unavailable", observed_at: now };
    heartbeat(
      "runner",
      JSON.stringify({
        alpha: { ...stopped, available: true },
        beta: { ...stopped, available: false },
      }),
    );
    for (const entry of await summary()) {
      expect(entry.connection_status).toBe(
        entry.provider === "alpha" ? "connected" : "disconnected",
      );
    }
    vi.advanceTimersByTime(60_001);
    for (const entry of await summary()) expect(entry.connection_status).toBe("unknown");
  });

  it("ignores stale and malformed observations and never substitutes Retry-After for reset", async () => {
    seed();
    heartbeat(
      "stale",
      JSON.stringify({ alpha: { state: "active", observed_at: now } }),
      ONLINE_WINDOW_SEC * 1000 + 1,
    );
    heartbeat("invalid", "{");
    heartbeat(
      "quota",
      JSON.stringify({
        beta: { state: "suspended_quota", window: "weekly", observed_at: now, retry_after_sec: 60 },
      }),
    );
    for (const entry of await summary()) {
      expect(entry.connection_status).toBe(entry.provider === "alpha" ? "unknown" : "connected");
      expect(entry.resets_at).toBeNull();
    }
  });

  it("does not clamp or round usage rates and distinguishes a zero allowance from unknown", () => {
    expect(tokenTotal("total_tokens", 2, 3).usage_rate).toBe(2 / 3);
    expect(tokenTotal("total_tokens", 3, 2).usage_rate).toBe(1.5);
    expect(tokenTotal("total_tokens", 0, 2).usage_rate).toBe(0);
    expect(tokenTotal("total_tokens", 3, 0)).toMatchObject({ limit: 0, usage_rate: null });
    expect(tokenTotal("total_tokens", 3, null)).toMatchObject({ limit: null, usage_rate: null });
  });
});
