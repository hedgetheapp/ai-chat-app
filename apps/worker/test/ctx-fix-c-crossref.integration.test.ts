import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
  assembleAuxiliaryContext,
  SUMMARY_WRITEBACK_MAX_PER_ASSEMBLE,
} from "../src/conversations/auxiliary-context";
import { runCommittedSummaryRepairs } from "../src/jobs/runner-api";
import type { JobRow } from "../src/jobs/shared";

describe("Fix C: public assembler with isolated SQLite and traced D1 calls", () => {
  let sql: DatabaseSync;
  let db: D1Database;
  let afterSelection: (() => void) | undefined;
  let beforeRepair: (() => void) | undefined;
  let failRepair: boolean;
  let direct: number;
  let batches: number[];

  function statement(query: string, values: SQLInputValue[] = []) {
    const writes = /^\s*UPDATE documents SET summary_cache/i.test(query);
    return {
      query,
      writes,
      bind: (...args: SQLInputValue[]) => statement(query, args),
      all: async () => ({ results: sql.prepare(query).all(...values) }),
      run: async () => {
        if (writes) direct++;
        return { meta: { changes: Number(sql.prepare(query).run(...values).changes) } };
      },
      apply: () => ({ meta: { changes: Number(sql.prepare(query).run(...values).changes) } }),
    };
  }

  beforeEach(() => {
    sql = new DatabaseSync(":memory:");
    afterSelection = undefined;
    beforeRepair = undefined;
    direct = 0;
    batches = [];
    failRepair = false;
    sql.exec(`
      CREATE TABLE conversations(id TEXT,scope_type TEXT,project_id TEXT,parent_conversation_id TEXT,root_message_id TEXT);
      CREATE TABLE messages(id TEXT,structured_actions_json TEXT,conversation_id TEXT,project_id TEXT,
                            sender_type TEXT,sender_member_id TEXT,content_md TEXT);
      CREATE TABLE projects(id TEXT,name TEXT,description TEXT,status TEXT,sort_order INTEGER);
      CREATE TABLE tasks(id TEXT,project_id TEXT,title TEXT,status TEXT,owner_type TEXT,updated_at TEXT);
      CREATE TABLE documents(id TEXT PRIMARY KEY,project_id TEXT,title TEXT,updated_at TEXT,doc_status TEXT,
        content_md TEXT,revision INTEGER,summary_cache TEXT,summary_source_sha256 TEXT,
        summary_algo_version INTEGER,content_sha256 TEXT);
      INSERT INTO projects VALUES ('a','A','','active',1),('b','B','','active',2);
      INSERT INTO conversations VALUES ('main','main',NULL,NULL,NULL),('thread','thread',NULL,'main','root');
      INSERT INTO messages VALUES ('m',NULL,'main',NULL,'user',NULL,'body'),
        ('root',NULL,'main',NULL,'user',NULL,'root body'),('r',NULL,'thread',NULL,'user',NULL,'reply');
    `);
    db = {
      prepare: statement,
      batch: async (xs: ReturnType<typeof statement>[]) => {
        if (xs.some((x) => x.writes)) {
          assert(xs.every((x) => x.writes));
          batches.push(xs.length);
          beforeRepair?.();
          if (failRepair) throw new Error("injected cache batch failure");
          return xs.map((x) => x.apply());
        }
        const results = await Promise.all(xs.map((x) => x.all()));
        if (xs.some((x) => x.query.includes("d.summary_source_sha256"))) afterSelection?.();
        return results;
      },
    } as unknown as D1Database;
  });
  afterEach(() => sql.close());

  function seed(project: string, n: number) {
    const insert =
      sql.prepare(`INSERT INTO documents (id,project_id,title,updated_at,doc_status,content_md,revision)
      VALUES (?,?,?,'t','canonical',?,1)`);
    for (let i = 0; i < n; i++) {
      const id = project + String(i).padStart(3, "0");
      insert.run(id, project, id, "body " + id);
    }
  }
  function cached() {
    return sql
      .prepare("SELECT count(*) AS n FROM documents WHERE summary_source_sha256 IS NOT NULL")
      .get()?.n;
  }
  let deferred: D1PreparedStatement[] = [];
  async function assemble(thread = false, gated = true) {
    const job = {
      conversation_id: thread ? "thread" : "main",
      message_id: thread ? "r" : "m",
    } as JobRow;
    const result = await assembleAuxiliaryContext(db, job, {
      pinnedCaps: false,
      contextFetch: false,
      crossrefV2: gated,
    });
    assert(result.kind === "ok" && result.context?.cross_reference_pack);
    deferred = result.deferredSummaryRepairs ?? [];
    return result.context.cross_reference_pack;
  }
  it("caps attempts across projects, not per project; overflow remains in pack and repairs on a later claim", async () => {
    seed("a", 40);
    seed("b", 40);
    assert.equal(SUMMARY_WRITEBACK_MAX_PER_ASSEMBLE, 50);
    const pack = await assemble();
    assert(Array.isArray(pack));
    assert.equal(direct, 0);
    assert.deepEqual(batches, []);
    assert.equal(cached(), 0);
    assert.equal(deferred.length, 50);
    await runCommittedSummaryRepairs(db, deferred, { remaining: 50 });
    assert.deepEqual(batches, [25, 25]);
    assert.equal(cached(), 50);
    for (const p of pack) {
      assert.equal(p.documents.length, 40);
      for (const d of p.documents) assert.equal(d.summary, "body " + d.id);
    }
    batches = [];
    assert.deepEqual(await assemble(), pack);
    assert.equal(cached(), 50);
    assert.deepEqual(batches, []);
    assert.equal(deferred.length, 30);
    await runCommittedSummaryRepairs(db, deferred, { remaining: 50 });
    assert.equal(cached(), 80);
    assert.equal(
      batches.reduce((a, b) => a + b, 0),
      30,
    );
  });
  it("failed maintenance cannot fail a thread assemble or suppress uncached summaries", async () => {
    seed("a", 60);
    failRepair = true;
    const pack = await assemble(true);
    assert(Array.isArray(pack));
    assert.equal(pack[0]?.documents.length, 60);
    assert(pack[0]?.documents.every((d) => d.summary === "body " + d.id));
    assert.equal(cached(), 0);
    assert.equal(direct, 0);
    assert.deepEqual(batches, []);
    assert.equal(deferred.length, 50);
    await runCommittedSummaryRepairs(db, deferred, { remaining: 50 });
    assert.deepEqual(batches, [25]);
    assert.equal(cached(), 0);
  });
  it.each([
    { n: 3, raced: true, other: false },
    { n: 101, raced: false, other: false },
    { n: 101, raced: true, other: true },
  ])(
    "separates pre-exclusion selection from per-project exclusions: %o",
    async ({ n, raced, other }) => {
      seed("a", n);
      seed("b", 3);
      afterSelection = () => {
        if (raced) sql.exec("UPDATE documents SET revision=2 WHERE id='a000'");
        if (other) sql.exec("UPDATE documents SET revision=2 WHERE id IN ('b000','b001')");
      };
      const pack = await assemble(other);
      const projects = Array.isArray(pack) ? pack : pack.projects;
      assert.equal(Array.isArray(pack), !raced);
      if (!Array.isArray(pack)) {
        assert.equal(pack.documents_incomplete, true);
        assert.equal(pack.documents_excluded_count, other ? 3 : 1);
      }
      for (const [index, total, lost] of [
        [0, n, Number(raced)],
        [1, 3, other ? 2 : 0],
      ] as const) {
        const p = projects[index];
        assert(p);
        assert.equal(p.documents_total, total);
        assert.equal("documents_excluded_count" in p, lost > 0);
        if (lost) assert.equal(p.documents_excluded_count, lost);
        assert.equal("documents_truncated" in p, total > 100);
        if (total > 100) assert.equal(p.documents_truncated, true);
        assert.equal(p.documents.length, Math.min(total, 100) - lost);
        assert(
          !p.documents.some(
            (d) => (raced && d.id === "a000") || (other && ["b000", "b001"].includes(d.id)),
          ),
        );
        assert(!("tasks_truncated" in p));
      }
    },
  );
  it("gate off keeps old shape and performs no cache repair", async () => {
    seed("a", 101);
    const pack = await assemble(false, false);
    assert(Array.isArray(pack));
    assert.equal(pack[0]?.documents.length, 101);
    for (const p of pack) {
      assert(
        !("documents_truncated" in p || "documents_excluded_count" in p || "documents_total" in p),
      );
    }
    assert.equal(cached(), 0);
    assert.deepEqual(batches, []);
    assert.deepEqual(deferred, []);
    assert.equal(direct, 0);
  });
  it("batched CAS skips changed revision and changed same-revision body, without suppressing this response", async () => {
    seed("a", 3);
    beforeRepair = () =>
      sql.exec(
        "UPDATE documents SET revision=2 WHERE id='a000'; UPDATE documents SET content_md='replacement' WHERE id='a001'",
      );
    const pack = await assemble();
    assert(Array.isArray(pack));
    assert.deepEqual(
      pack[0]?.documents.map((d) => d.summary),
      ["body a000", "body a001", "body a002"],
    );
    assert.equal(cached(), 0);
    await runCommittedSummaryRepairs(db, deferred, { remaining: 50 });
    assert.equal(cached(), 1);
    assert.equal(
      sql.prepare("SELECT id FROM documents WHERE summary_source_sha256 IS NOT NULL").get()?.id,
      "a002",
    );
  });
});
