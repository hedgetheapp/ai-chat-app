import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  defaultWebCryptoSha256Hex,
  extractDocumentSummary,
  SUMMARY_ALGO_VERSION,
} from "@ai-chat-app/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assembleAuxiliaryContext,
  writeBackDocumentSummary,
} from "../src/conversations/auxiliary-context";
import { registerDocumentRoutes } from "../src/documents/routes";
import type { AppEnv } from "../src/env";
import { runCommittedSummaryRepairs } from "../src/jobs/runner-api";
import type { JobRow } from "../src/jobs/shared";

// Isolated SQLite-backed D1 surface; use the repository's actual Unit M migration, not a mock trigger.
let sql: DatabaseSync;
let db: D1Database;
let afterMetadata: (() => void) | undefined;
const job = { conversation_id: "c", message_id: "m" } as JobRow;
const trace: string[] = [];
function statement(query: string, values: SQLInputValue[] = []) {
  const read = () => {
    trace.push(query);
    return sql.prepare(query).all(...values);
  };
  return {
    bind: (...args: SQLInputValue[]) => statement(query, args),
    all: async () => ({ results: read() }),
    first: async () => read()[0] ?? null,
    run: async () => ({ meta: { changes: Number(sql.prepare(query).run(...values).changes) } }),
    query,
  };
}
let deferred: D1PreparedStatement[] = [];
async function assemble(useCache = true) {
  const res = await assembleAuxiliaryContext(db, job, {
    pinnedCaps: false,
    crossrefV2: useCache,
    contextFetch: false,
  });
  if (res.kind !== "ok" || !res.context?.cross_reference_pack) throw new Error("missing pack");
  deferred = res.deferredSummaryRepairs ?? [];
  return res.context.cross_reference_pack;
}
async function docs() {
  const pack = await assemble();
  if (!Array.isArray(pack)) throw new Error("unexpected partial pack");
  return pack[0]?.documents ?? [];
}
beforeEach(async () => {
  sql = new DatabaseSync(":memory:");
  afterMetadata = undefined;
  trace.length = 0;
  db = {
    prepare: statement,
    batch: async (xs: ReturnType<typeof statement>[]) => {
      const results = await Promise.all(xs.map((x) => x.all()));
      if (xs.some((x) => x.query.includes("summary_cache"))) afterMetadata?.();
      return results;
    },
  } as unknown as D1Database;
  sql.exec(`
    CREATE TABLE conversations(id TEXT PRIMARY KEY,scope_type TEXT,project_id TEXT,parent_conversation_id TEXT, root_message_id TEXT);
    CREATE TABLE messages(id TEXT PRIMARY KEY,structured_actions_json TEXT,conversation_id TEXT,project_id TEXT);
    CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,description TEXT,status TEXT,sort_order INTEGER);
    CREATE TABLE tasks(id TEXT,project_id TEXT,title TEXT,status TEXT,owner_type TEXT,updated_at TEXT);
    CREATE TABLE ai_members(id TEXT PRIMARY KEY,name TEXT);
    CREATE TABLE ai_jobs(id TEXT PRIMARY KEY);
    CREATE TABLE documents(id TEXT PRIMARY KEY,project_id TEXT,doc_kind TEXT,title TEXT,content_md TEXT,
      author_type TEXT,author_member_id TEXT,author_model_snapshot TEXT,author_effort_snapshot TEXT,
      doc_status TEXT,base_document_id TEXT,base_document_revision INTEGER,is_pinned_context INTEGER,
      revision INTEGER,created_at TEXT,updated_at TEXT);
    INSERT INTO projects VALUES ('p','P','','active',1);
    INSERT INTO conversations VALUES ('c','main',NULL,NULL,NULL);
    INSERT INTO messages VALUES ('m',NULL,'c',NULL);
    INSERT INTO documents VALUES ('d','p','project_note','T','old','user',NULL,NULL,NULL,'canonical',NULL,NULL,0,1,'t','t');
  `);
  const dir = new URL("../../../migrations/app/", import.meta.url);
  const migrations = readdirSync(dir).filter((f) => /^0028_.*\.sql$/.test(f));
  if (migrations.length !== 1) throw new Error("matching Unit M migration required");
  sql.exec(readFileSync(new URL(migrations[0]!, dir), "utf8"));
  // The real PATCH now records its snapshot in the same batch as the cache update.
  sql.exec(readFileSync(new URL("0040_document_revisions.sql", dir), "utf8"));
  const hash = await defaultWebCryptoSha256Hex("old");
  sql
    .prepare(
      "UPDATE documents SET summary_cache=?, summary_source_sha256=?, content_sha256=?, summary_algo_version=?",
    )
    .run("sentinel", hash, hash, SUMMARY_ALGO_VERSION);
});
afterEach(() => sql.close());
describe("S5 read/repair and document update", () => {
  it("uses cached text or computed NULL without fetching bodies; gate off computes old shape", async () => {
    expect((await docs())[0]?.summary).toBe("sentinel");
    expect(trace.filter((q) => /SELECT[^;]*content_md[^;]*FROM documents/i.test(q))).toHaveLength(
      0,
    );
    sql.exec("UPDATE documents SET summary_cache=NULL");
    expect((await docs())[0]).not.toHaveProperty("summary");
    const legacy = await assemble(false);
    expect(Array.isArray(legacy) && legacy[0]?.documents[0]?.summary).toBe("old");
  });
  it("no-op PATCH leaves revision, physical history and cache untouched", async () => {
    // Create a real nonempty history for the fixture before exercising just PATCH.
    sql.exec("UPDATE documents SET revision=2 WHERE id='d'");
    const document = () => sql.prepare("SELECT * FROM documents WHERE id='d'").get();
    const history = () => sql.prepare("SELECT * FROM document_revisions ORDER BY revision").all();
    const before = { document: document(), history: history() };
    expect(before.history).toHaveLength(2);
    const app = new Hono<AppEnv>();
    registerDocumentRoutes(app);
    const response = await app.request(
      "http://local/api/v1/documents/d",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "T", content_md: "old", expected_revision: 2 }),
      },
      { APP_DB: db },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ document: { revision: 2 } });
    expect({ document: document(), history: history() }).toEqual(before);
  });
  it("PATCH replaces the body and cache atomically, read sees the new result", async () => {
    const app = new Hono<AppEnv>();
    registerDocumentRoutes(app);
    const patch = (body: object) =>
      app.request(
        "http://local/api/v1/documents/d",
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        { APP_DB: db },
      );
    expect((await patch({ title: "rename", expected_revision: 1 })).status).toBe(200);
    expect((await docs())[0]?.summary).toBe("sentinel");
    expect((await patch({ content_md: "**new** text", expected_revision: 2 })).status).toBe(200);
    const hash = await defaultWebCryptoSha256Hex("**new** text");
    expect(sql.prepare("SELECT * FROM documents").get()).toMatchObject({
      content_sha256: hash,
      summary_source_sha256: hash,
      summary_algo_version: SUMMARY_ALGO_VERSION,
      summary_cache: extractDocumentSummary("**new** text"),
    });
    expect((await docs())[0]?.summary).toBe("new text");
  });
  it("a body-only SQL update is invalidated by Unit M and repaired", async () => {
    sql.exec("UPDATE documents SET content_md='direct'");
    expect(sql.prepare("SELECT summary_source_sha256 AS s FROM documents").get()?.s).toBeNull();
    expect((await docs())[0]?.summary).toBe("direct");
    expect(sql.prepare("SELECT summary_source_sha256 AS s FROM documents").get()?.s).toBeNull();
    await runCommittedSummaryRepairs(db, deferred, { remaining: 50 });
    const h = await defaultWebCryptoSha256Hex("direct");
    expect(sql.prepare("SELECT * FROM documents").get()).toMatchObject({
      summary_source_sha256: h,
      content_sha256: h,
    });
  });
  it("falls back for another algorithm version", async () => {
    sql.exec("UPDATE documents SET summary_algo_version=999");
    expect((await docs())[0]?.summary).toBe("old");
    expect(sql.prepare("SELECT summary_algo_version AS v FROM documents").get()?.v).toBe(999);
    await runCommittedSummaryRepairs(db, deferred, { remaining: 50 });
    expect(sql.prepare("SELECT summary_algo_version AS v FROM documents").get()?.v).toBe(
      SUMMARY_ALGO_VERSION,
    );
  });
  it("neither a stale revision nor changed same-revision body can restore stale cache", async () => {
    expect(await writeBackDocumentSummary(db, "d", 2, "old", "wrong")).toBe(0);
    sql.exec("UPDATE documents SET content_md='new'");
    const before = sql.prepare("SELECT * FROM documents").get();
    expect(await writeBackDocumentSummary(db, "d", 1, "old", "wrong")).toBe(0);
    expect(sql.prepare("SELECT * FROM documents").get()).toEqual(before);
  });
  it("excludes the changed revision and serializes one pack-wide exclusion", async () => {
    sql.exec("UPDATE documents SET summary_algo_version=999");
    afterMetadata = () => sql.exec("UPDATE documents SET revision=2, content_md='raced'");
    const pack = JSON.parse(JSON.stringify(await assemble()));
    expect(pack).toMatchObject({
      documents_incomplete: true,
      documents_excluded_count: 1,
      projects: [{ documents: [] }],
    });
    expect(sql.prepare("SELECT summary_cache FROM documents").get()?.summary_cache).toBe(
      "sentinel",
    );
  });
});
