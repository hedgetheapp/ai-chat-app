import { readdir, readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { splitSqlStatements } from "./harness";

const APP_MIGRATIONS = new URL("../../../migrations/app/", import.meta.url);
const MIGRATION = "0029_job_synced_history.sql";
const ISO = "2026-12-27T00:00:00.000Z";
const PROOF = [
  ["synced_history_fingerprint", "TEXT"],
  ["synced_through_turn_seq", "INTEGER"],
  ["synced_through_server_seq", "INTEGER"],
] as const;
type Column = { name: string; type: string; notnull: number };

describe("APP_DB migration 0029: confirmed sync state belongs to the job", () => {
  let mf: Miniflare;
  let db: D1Database;

  async function apply(name: string) {
    const sql = await readFile(new URL(name, APP_MIGRATIONS), "utf8");
    const stmts = splitSqlStatements(sql);
    if (stmts.length) await db.batch(stmts.map((stmt) => db.prepare(stmt)));
  }

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch: () => new Response("ok") }',
      compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { APP_DB: "fixture-ctx-migration-0029" },
    });
    db = (await mf.getD1Database("APP_DB")) as D1Database;
    // Stop at 0028 even after subsequent migrations land in the repository.
    for (const name of (await readdir(APP_MIGRATIONS)).sort()) {
      if (/^\d{4}_.*\.sql$/.test(name) && name.slice(0, 4) < "0029") await apply(name);
    }
    const before = (await db.prepare("PRAGMA table_info(ai_jobs)").all<Column>()).results;
    expect(before.map((c) => c.name)).toContain("auxiliary_document_snapshot");
    for (const [name] of PROOF) expect(before.some((c) => c.name === name)).toBe(false);

    // Seed a genuine pre-upgrade job, including the parents required by its foreign keys.
    const seed = [
      `INSERT INTO ai_providers (id, provider_key, display_name, adapter_type, created_at, updated_at)
       VALUES ('p29', 'fixture29', 'Fixture', 'fixture', ?, ?)`,
      `INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
       VALUES ('member29', 'Fixture', 'p29', ?, ?)`,
      `INSERT INTO conversations (id, scope_type, last_server_seq, last_turn_seq, created_at, updated_at)
       VALUES ('conv29', 'main', 1, 1, ?, ?)`,
      `INSERT INTO messages (id, conversation_id, server_seq, turn_seq, sender_type,
                             content_md, created_at, updated_at)
       VALUES ('msg29', 'conv29', 1, 1, 'user', 'fixture', ?, ?)`,
      `INSERT INTO ai_jobs (id, message_id, conversation_id, turn_group_id, turn_seq,
                            target_member_id, provider_id, effective_config_hash, job_type,
                            status, auxiliary_document_snapshot, created_at, updated_at)
       VALUES ('job29', 'msg29', 'conv29', 'msg29', 1, 'member29', 'p29', 'config29',
               'chat_reply', 'completed', '[]', ?, ?)`,
    ];
    await db.batch(seed.map((stmt) => db.prepare(stmt).bind(ISO, ISO)));
    expect(await db.prepare("SELECT id FROM ai_jobs WHERE id = 'job29'").first()).toEqual({
      id: "job29",
    });
    await apply(MIGRATION);
  });

  afterAll(async () => {
    await mf?.dispose();
  });

  it("adds all three columns with the required types and permits NULL", async () => {
    const { results } = await db.prepare("PRAGMA table_info(ai_jobs)").all<Column>();
    for (const [name, type] of PROOF) {
      expect(results.find((c) => c.name === name)).toMatchObject({ name, type, notnull: 0 });
    }
  });

  it("retains the job inserted at 0028 with no fabricated sync state", async () => {
    const row = await db
      .prepare(
        `SELECT id, status, auxiliary_document_snapshot, synced_history_fingerprint,
                synced_through_turn_seq, synced_through_server_seq
         FROM ai_jobs WHERE id = 'job29'`,
      )
      .first();
    expect(row).toEqual({
      id: "job29",
      status: "completed",
      auxiliary_document_snapshot: "[]",
      synced_history_fingerprint: null,
      synced_through_turn_seq: null,
      synced_through_server_seq: null,
    });
  });
});
