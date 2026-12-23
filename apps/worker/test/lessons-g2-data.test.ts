import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addLessonSource,
  approveLesson,
  createLessonDraft,
  deactivateLesson,
  rejectLesson,
  reviseLesson,
} from "../src/lessons";
import { checkG2Content } from "../src/lessons/routes";

const md =
  "## 状況\na\n## 起きたこと\nb\n## 次回のルール\nc\n当てはまらない場面：d\n確認方法：e\n## 根拠\nf";
const source = { source_kind: "job" as const, source_id: "source" };
const base = {
  scope_id: "p",
  title: "demo",
  content_md: md,
  source_type: "verification" as const,
  sources: [source],
};
const apr = {
  expected_revision: 1,
  approval_ref: "fixture-proof",
  approved_by: "human",
  expected_sources: [source],
};
const mig = (n: string) =>
  readFileSync(new URL("../../../migrations/app/" + n, import.meta.url), "utf8");
// Keep CREATE TRIGGER ... BEGIN ... END together for D1.prepare; comments in these migrations are whole-line SQL comments.
function statements(sql: string) {
  const out: string[] = [];
  let pending = "";
  for (const line of sql.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("--")) continue;
    pending += line + "\n";
    if (
      /;\s*$/.test(line) &&
      (!/^\s*CREATE\s+TRIGGER\b/i.test(pending) || /^\s*END;\s*$/i.test(line))
    ) {
      out.push(pending.trim());
      pending = "";
    }
  }
  if (pending.trim()) throw Error("Incomplete migration");
  return out;
}
describe("G2 isolated data layer; no real credentials or remote D1", () => {
  let mf: Miniflare, db: D1Database;
  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response(null,{status:404}) } };",
      d1Databases: ["DB"],
    });
    db = (await mf.getD1Database("DB")) as unknown as D1Database;
    const ddl = [
      "CREATE TABLE projects (id TEXT PRIMARY KEY)",
      "CREATE TABLE ai_members (id TEXT PRIMARY KEY)",
      "CREATE TABLE app_users (id TEXT PRIMARY KEY)",
      "CREATE TABLE ai_jobs (id TEXT PRIMARY KEY, project_id TEXT, status TEXT, result_message_id TEXT)",
      "CREATE TABLE documents (id TEXT PRIMARY KEY,project_id TEXT,revision INTEGER,doc_status TEXT,base_document_id TEXT)",
      "CREATE TABLE conversations (id TEXT PRIMARY KEY,project_id TEXT)",
      "CREATE TABLE messages (id TEXT PRIMARY KEY,conversation_id TEXT,project_id TEXT)",
      "INSERT INTO projects VALUES ('p')",
      "INSERT INTO ai_members VALUES ('member')",
      "INSERT INTO app_users VALUES ('human')",
      `INSERT INTO ai_jobs VALUES
        ('source','p','completed','result'),
        ('foreign','other','completed','result'),
        ('queued','p','queued','result'),
        ('empty','p','completed',NULL),
        ('unrelated','p','completed','result')`,
      ...statements(mig("0007_loop_lessons.sql")),
      "INSERT INTO memories_and_rules (id,scope_type,scope_id,title,content_md,proposed_by_member_id,source_type,created_at,updated_at) VALUES('old','project','p','t','m','member','review','t','t')",
      ...statements(mig("0011_lesson_proposer_type.sql")),
    ];
    for (const q of ddl) await db.prepare(q).run();
  });
  afterAll(async () => {
    await mf?.dispose();
  });
  it("requires real section headings and independent labeled lines", () => {
    expect(() => checkG2Content(md)).not.toThrow();
    for (const head of ["状況", "起きたこと", "次回のルール", "根拠"]) {
      expect(() => checkG2Content(md.replace("## " + head, "plain: " + head))).toThrow();
    }
    expect(() => checkG2Content("~~~\n" + md + "\n~~~")).toThrow();
  });
  it("backfills the old AI member identity", async () => {
    const x = await db
      .prepare(
        "SELECT proposed_by_type,proposed_by_id,proposed_by_member_id FROM memories_and_rules WHERE id='old'",
      )
      .first();
    expect(x).toEqual({
      proposed_by_type: "ai_member",
      proposed_by_id: "member",
      proposed_by_member_id: "member",
    });
  });
  it.each([
    ["ai_member", "member"],
    ["user", "human"],
    ["system", "source"],
  ] as const)("checks %s at creation and on approval", async (kind, origin) => {
    if (kind === "system") {
      await expect(
        createLessonDraft(db, { ...base, proposed_by_type: kind, proposed_by_id: origin }),
      ).rejects.toMatchObject({ reason: "system_proposer_not_established" });
      return;
    }
    const row = await createLessonDraft(db, {
      ...base,
      proposed_by_type: kind,
      proposed_by_id: origin,
    });
    expect(row.proposed_by_member_id).toBe(kind === "ai_member" ? origin : null);
    expect((await approveLesson(db, row.id, apr)).lesson.status).toBe("approved");
    await expect(approveLesson(db, row.id, apr)).rejects.toMatchObject({
      code: "invalid_transition",
    });
    await expect(addLessonSource(db, row.id, source)).rejects.toBeTruthy();
    await expect(
      createLessonDraft(db, { ...base, proposed_by_type: kind, proposed_by_id: "absent" }),
    ).rejects.toMatchObject({ reason: "proposer_not_found" });
    await expect(
      reviseLesson(db, row.id, { proposed_by_type: kind, proposed_by_id: "absent" }),
    ).rejects.toMatchObject({ reason: "proposer_not_found" });
  });
  it("refuses missing identities and binds displayed sources/revision; leaves original job unchanged", async () => {
    const before = await db.prepare("SELECT * FROM ai_jobs WHERE id='source'").first();
    const orphan = await createLessonDraft(db, base);
    await expect(approveLesson(db, orphan.id, apr)).rejects.toMatchObject({
      reason: "proposer_required",
    });
    const row = await createLessonDraft(db, { ...base, proposed_by_member_id: "member" });
    expect(row.proposed_by_type).toBe("ai_member");
    await expect(approveLesson(db, row.id, { ...apr, expected_revision: 2 })).rejects.toMatchObject(
      { reason: "revision_mismatch" },
    );
    await expect(approveLesson(db, row.id, { ...apr, expected_sources: [] })).rejects.toMatchObject(
      { reason: "incomplete_expected_sources" },
    );
    const empty = await createLessonDraft(db, {
      ...base,
      sources: [],
      proposed_by_member_id: "member",
    });
    await expect(
      approveLesson(db, empty.id, { ...apr, expected_sources: [] }),
    ).rejects.toMatchObject({ reason: "sources_required_for_approval" });
    await rejectLesson(db, row.id);
    expect(await db.prepare("SELECT * FROM ai_jobs WHERE id='source'").first()).toEqual(before);
  });
  it("revalidates a user removed between draft and approval; an existing system job never suffices", async () => {
    await db.prepare("INSERT INTO app_users VALUES ('transient')").run();
    const row = await createLessonDraft(db, {
      ...base,
      proposed_by_type: "user",
      proposed_by_id: "transient",
    });
    await db.prepare("DELETE FROM app_users WHERE id='transient'").run();
    await expect(approveLesson(db, row.id, apr)).rejects.toMatchObject({
      reason: "proposer_not_found",
    });
    await expect(
      createLessonDraft(db, { ...base, proposed_by_type: "system", proposed_by_id: "source" }),
    ).rejects.toMatchObject({ reason: "system_proposer_not_established" });
  });
  it.each(["foreign", "queued", "empty", "unrelated"])(
    "refuses a %s system job at creation, revision and approval",
    async (origin) => {
      const sources = origin === "unrelated" ? base.sources : [{ ...source, source_id: origin }];
      const proposer = { proposed_by_type: "system" as const, proposed_by_id: origin };
      const error = { reason: "system_proposer_not_established" };
      await expect(createLessonDraft(db, { ...base, ...proposer, sources })).rejects.toMatchObject(
        error,
      );
      const row = await createLessonDraft(db, { ...base, sources });
      await expect(reviseLesson(db, row.id, proposer)).rejects.toMatchObject(error);
      await expect(reviseLesson(db, row.id, { ...proposer, sources })).rejects.toMatchObject(error);
      await db
        .prepare(
          "UPDATE memories_and_rules SET proposed_by_type='system', proposed_by_id=? WHERE id=?",
        )
        .bind(origin, row.id)
        .run();
      await expect(
        approveLesson(db, row.id, { ...apr, expected_sources: sources }),
      ).rejects.toMatchObject(error);
    },
  );
  it("keeps the 0011 SQL guard and rejects both inherited and replaced legacy system proposers", async () => {
    await expect(
      db
        .prepare(`INSERT INTO memories_and_rules
      (id,scope_type,scope_id,title,content_md,source_type,proposed_by_type,proposed_by_id,created_at,updated_at)
      VALUES ('unbound','project','p','t','m','review','system','source','t','t')`)
        .run(),
    ).rejects.toThrow("lesson_proposer_not_found");
    const old = await createLessonDraft(db, base);
    await db
      .prepare(
        "UPDATE memories_and_rules SET proposed_by_type='system', proposed_by_id='source' WHERE id=?",
      )
      .bind(old.id)
      .run();
    const rejected = { reason: "system_proposer_not_established" };
    await expect(reviseLesson(db, old.id, { title: "inherited" })).rejects.toMatchObject(rejected);
    await expect(
      reviseLesson(db, old.id, { proposed_by_type: "user", proposed_by_id: "human" }),
    ).rejects.toMatchObject(rejected);
    await expect(approveLesson(db, old.id, apr)).rejects.toMatchObject(rejected);
    expect(
      await db
        .prepare("SELECT status FROM memories_and_rules WHERE id=?")
        .bind(old.id)
        .first("status"),
    ).toBe("draft");
  });
  it("requires reapproval of successors and preserves G1 replacement timing", async () => {
    const first = await createLessonDraft(db, { ...base, proposed_by_member_id: "member" });
    const d = await reviseLesson(db, first.id, { title: "v2" });
    expect(d.original.status).toBe("superseded");
    await expect(approveLesson(db, first.id, apr)).rejects.toBeTruthy();
    await approveLesson(db, d.successor.id, apr);
    const next = await reviseLesson(db, d.successor.id, { title: "v3" });
    expect(next.original.status).toBe("approved");
    expect((await approveLesson(db, next.successor.id, apr)).superseded?.id).toBe(d.successor.id);
    expect((await deactivateLesson(db, next.successor.id)).status).toBe("inactive");
  });
});
