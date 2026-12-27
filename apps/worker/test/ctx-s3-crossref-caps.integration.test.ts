import { extractDocumentSummary, TASK_STATUSES } from "@ai-chat-app/shared";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assembleAuxiliaryContext } from "../src/conversations/auxiliary-context";
import type { AuxiliaryCrossReferenceProject } from "../src/conversations/types";
import type { JobRow } from "../src/jobs/shared";

// Invoke the public assembler against an isolated D1 binding. Minimal schema
// deliberately permits a future task status; do not change production migrations.
describe("cross-reference pack stage 1", () => {
  let mf: Miniflare;
  let db: D1Database;
  const known = TASK_STATUSES[0];
  const other = "future-status";
  const gates = (crossrefV2: boolean) => ({ pinnedCaps: false, crossrefV2, contextFetch: false });
  const job = (conversation_id: string, message_id = "all") =>
    ({ conversation_id, message_id, target_member_id: "owner", project_id: null }) as JobRow;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default {fetch() {return new Response('test')}}",
      compatibilityDate: "2024-12-01",
      d1Databases: ["DB"],
    });
    db = (await mf.getD1Database("DB")) as unknown as D1Database;
    for (const sql of [
      "CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, description TEXT, status TEXT, sort_order INTEGER)",
      "CREATE TABLE tasks(id TEXT PRIMARY KEY, project_id TEXT, title TEXT, status TEXT, owner_type TEXT, updated_at TEXT)",
      "CREATE TABLE documents(id TEXT PRIMARY KEY, project_id TEXT, title TEXT, content_md TEXT, updated_at TEXT, doc_status TEXT, revision INTEGER, summary_cache TEXT, summary_source_sha256 TEXT, summary_algo_version INTEGER, content_sha256 TEXT)",
      "CREATE TABLE messages(id TEXT PRIMARY KEY, structured_actions_json TEXT, conversation_id TEXT, project_id TEXT, sender_type TEXT, sender_member_id TEXT, content_md TEXT)",
      "CREATE TABLE conversations(id TEXT PRIMARY KEY, scope_type TEXT, project_id TEXT, parent_conversation_id TEXT, root_message_id TEXT)",
      "INSERT INTO conversations VALUES ('main','main',NULL,NULL,NULL),('thread','thread',NULL,'main','root')",
      "INSERT INTO messages VALUES ('all',NULL,'main',NULL,NULL,NULL,NULL),('root',NULL,'main',NULL,'user',NULL,'root body')",
      "INSERT INTO projects VALUES ('A','A','desc','active',1),('B','B','desc','active',2),('C','C','desc','active',3),('Z','Z','desc','archived',4)",
      "CREATE TABLE seq(n INTEGER PRIMARY KEY)",
      "WITH RECURSIVE seqn(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seqn WHERE n<201) INSERT INTO seq SELECT n FROM seqn",
    ])
      await db.prepare(sql).run();

    for (const [p, taskCount, docCount] of [
      ["A", 201, 101],
      ["B", 200, 100],
      ["Z", 5, 5],
    ] as const) {
      await db
        .prepare(`INSERT INTO tasks
        SELECT ? || printf('t%03d',n), ?, 't', CASE WHEN n % 2 = 0 THEN ? ELSE ? END,
               'member', CASE WHEN n = 1 THEN '2023' ELSE '2024' END
        FROM seq WHERE n <= ?`)
        .bind(p, p, known, other, taskCount)
        .run();
      await db
        .prepare(`INSERT INTO documents(id, project_id, title, content_md, updated_at, doc_status)
        SELECT ? || printf('d%03d',n), ?, 'd', 'body', CASE WHEN n = 1 THEN '2023' ELSE '2024' END,
               'canonical' FROM seq WHERE n <= ?`)
        .bind(p, p, docCount)
        .run();
    }
    await db
      .prepare(
        "INSERT INTO documents(id, project_id, title, content_md, updated_at, doc_status) VALUES ('not-canonical','A','ignore','','2099','draft')",
      )
      .run();
    for (const p of ["A", "Z"]) {
      await db
        .prepare(
          "INSERT INTO messages(id,structured_actions_json,conversation_id) VALUES (?,?,'thread')",
        )
        .bind(p, JSON.stringify({ cross_reference_project_id: p }))
        .run();
    }
  });
  afterAll(async () => {
    await mf?.dispose();
  });

  async function mainPack(flag?: boolean) {
    const result = await assembleAuxiliaryContext(
      db,
      job("main"),
      flag === undefined ? undefined : gates(flag),
    );
    if (result.kind !== "ok" || !result.context?.cross_reference_pack)
      throw new Error("missing pack");
    return result.context.cross_reference_pack;
  }

  // A stand-alone legacy fixture expectation, not equality between two calls to the new helper.
  const expected = (p: string, nt: number, nd: number): AuxiliaryCrossReferenceProject => {
    const ids = (n: number) =>
      n === 0 ? [] : [...Array.from({ length: n - 1 }, (_, i) => i + 2), 1];
    const counts: Record<string, number> = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
    if (nt) {
      counts[known] = Math.floor(nt / 2);
      counts[other] = Math.ceil(nt / 2);
    }
    const summary = extractDocumentSummary("body");
    return {
      project: { id: p, name: p, description: "desc" },
      tasks: {
        counts_by_status: counts,
        items: ids(nt).map((n) => ({
          id: p + "t" + String(n).padStart(3, "0"),
          title: "t",
          status: n % 2 ? other : known,
          owner_type: "member",
        })),
      },
      documents: ids(nd).map((n) => ({
        id: p + "d" + String(n).padStart(3, "0"),
        title: "d",
        updated_at: n === 1 ? "2023" : "2024",
        ...(summary !== null ? { summary } : {}),
      })),
    };
  };
  it("returns the full legacy shape, order and values when omitted or explicitly disabled", async () => {
    const legacy = [expected("A", 201, 101), expected("B", 200, 100), expected("C", 0, 0)];
    for (const flag of [undefined, false]) expect(await mainPack(flag)).toStrictEqual(legacy);
  });
  it("caps each project independently without changing the full status distribution", async () => {
    const subject = expected("A", 201, 101);
    const actual = await mainPack(true);
    expect(actual).toStrictEqual([
      {
        ...subject,
        tasks: { ...subject.tasks, items: subject.tasks.items.slice(0, 200) },
        documents: subject.documents.slice(0, 100),
        tasks_total: 201,
        tasks_truncated: true,
        documents_total: 101,
        documents_truncated: true,
      },
      { ...expected("B", 200, 100), tasks_total: 200, documents_total: 100 },
      { ...expected("C", 0, 0), tasks_total: 0, documents_total: 0 },
    ]);
  });
  it("keeps the thread root, project filter and inactive-project disposition", async () => {
    const [a] = await mainPack(true);
    const result = await assembleAuxiliaryContext(db, job("thread", "A"), gates(true));
    if (result.kind !== "ok") throw new Error("expected complete thread context");
    const { deferredSummaryRepairs, ...wireCompatibleResult } = result;
    expect(deferredSummaryRepairs).toHaveLength(50);
    expect(wireCompatibleResult).toStrictEqual({
      kind: "ok",
      context: {
        root_message: {
          id: "root",
          sender_type: "user",
          sender_member_id: null,
          content_md: "root body",
        },
        cross_reference_pack: [a],
      },
    });
    expect(await assembleAuxiliaryContext(db, job("thread", "Z"), gates(true))).toStrictEqual({
      kind: "missing_required",
      reason: "cross_reference_project_not_active",
    });
  });
});
