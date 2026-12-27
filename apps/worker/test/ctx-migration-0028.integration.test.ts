import { readdir, readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { splitSqlStatements } from "./harness";

const APP_MIGRATIONS = new URL("../../../migrations/app/", import.meta.url);
const ISO = "2026-12-27T00:00:00.000Z";
const OLD = "a".repeat(64);
const NEXT = "b".repeat(64);

describe("APP_DB migration 0028: context snapshot and stale summary", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch: () => new Response("ok") }',
      compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { APP_DB: "fixture-ctx-migration-0028" },
    });
    db = (await mf.getD1Database("APP_DB")) as D1Database;
    for (const name of (await readdir(APP_MIGRATIONS)).filter((n) => n.endsWith(".sql")).sort()) {
      const sql = await readFile(new URL(name, APP_MIGRATIONS), "utf8");
      const stmts = splitSqlStatements(sql);
      if (stmts.length) await db.batch(stmts.map((stmt) => db.prepare(stmt)));
    }
    await db
      .prepare(
        "INSERT INTO projects (id,name,description,status,sort_order,created_at,updated_at) VALUES ('ctx-p','Fixture','','active',0,?,?)",
      )
      .bind(ISO, ISO)
      .run();
  });

  afterAll(async () => {
    await mf?.dispose();
  });

  const seed = (id: string, source: string | null) =>
    db
      .prepare(
        "INSERT INTO documents (id,project_id,doc_kind,title,content_md,author_type,doc_status,is_pinned_context,revision,created_at,updated_at,summary_cache,summary_source_sha256,summary_algo_version,content_sha256) VALUES (?,'ctx-p','project_note','before','old body','user','canonical',0,1,?,?,'old summary',?,1,?)",
      )
      .bind(id, ISO, ISO, source, OLD)
      .run();

  const state = (id: string) =>
    db
      .prepare("SELECT title, content_md, summary_source_sha256 FROM documents WHERE id = ?")
      .bind(id)
      .first();

  it("adds four nullable document columns and one nullable job column", async () => {
    type Column = { name: string; type: string; notnull: number };
    const docs = await db.prepare("PRAGMA table_info(documents)").all<Column>();
    for (const [name, type] of [
      ["summary_cache", "TEXT"],
      ["summary_source_sha256", "TEXT"],
      ["summary_algo_version", "INTEGER"],
      ["content_sha256", "TEXT"],
    ]) {
      expect(docs.results.find((c) => c.name === name)).toMatchObject({ name, type, notnull: 0 });
    }
    const jobs = await db.prepare("PRAGMA table_info(ai_jobs)").all<Column>();
    expect(jobs.results.find((c) => c.name === "auxiliary_document_snapshot")).toMatchObject({
      type: "TEXT",
      notnull: 0,
    });
  });

  it("keeps the new source hash when content and its cache are updated together", async () => {
    await seed("canonical", OLD);
    await db
      .prepare(
        "UPDATE documents SET content_md = ?, summary_cache = ?, summary_source_sha256 = ?, summary_algo_version = ?, content_sha256 = ? WHERE id = ?",
      )
      .bind("new body", "new summary", NEXT, 1, NEXT, "canonical")
      .run();
    expect(await state("canonical")).toEqual({
      title: "before",
      content_md: "new body",
      summary_source_sha256: NEXT,
    });
  });

  it("invalidates the old source hash when only the body changes", async () => {
    await seed("stale", OLD);
    await db
      .prepare("UPDATE documents SET content_md = ? WHERE id = ?")
      .bind("edited", "stale")
      .run();
    expect(await state("stale")).toEqual({
      title: "before",
      content_md: "edited",
      summary_source_sha256: null,
    });
  });

  it("preserves the source hash when only the title changes", async () => {
    await seed("title", OLD);
    await db.prepare("UPDATE documents SET title = ? WHERE id = ?").bind("after", "title").run();
    expect(await state("title")).toEqual({
      title: "after",
      content_md: "old body",
      summary_source_sha256: OLD,
    });
  });

  it("allows a body change while the source hash is already NULL", async () => {
    await seed("uncached", null);
    await db
      .prepare("UPDATE documents SET content_md = ? WHERE id = ?")
      .bind("changed", "uncached")
      .run();
    expect(await state("uncached")).toEqual({
      title: "before",
      content_md: "changed",
      summary_source_sha256: null,
    });
  });
});
