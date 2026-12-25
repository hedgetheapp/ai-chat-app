import { readdir, readFile } from "node:fs/promises";
import { Hono } from "hono";
import { Miniflare } from "miniflare";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assembleAuxiliaryContext } from "../src/conversations/auxiliary-context";
import type { AppEnv } from "../src/env";
import { registerRunnerJobRoutes } from "../src/jobs/runner-api";
import type { JobRow } from "../src/jobs/shared";
import {
  approveLesson,
  createLessonDraft,
  type DisplayedLessonSource,
  deactivateLesson,
  listLessonSources,
  rejectLesson,
} from "../src/lessons";
import {
  getLessonUsageSummary,
  recordClaimSelection,
  recordLessonReference,
} from "../src/lessons/usage";
import { splitSqlStatements } from "./harness";

// All data and HTTP responses are local, synthetic fixtures. Do not supply a
// production DB, auth token, network endpoint, Runner process or real user data.
// Mounting the existing route in-process exercises its domain contract only;
// HTTP authentication middleware is not exercised and is not changed.
const APP_MIGRATIONS = new URL("../../../migrations/app/", import.meta.url);
const BASE_MS = Date.parse("2026-12-22T00:00:00.000Z");
const ISO = new Date(BASE_MS).toISOString();
const MATCH = {
  recall_apply_target: "migration",
  recall_apply_stage: "pre_apply",
  recall_operation_kind: "schema_migrate",
};
const LOCAL_JOB_PREFIX = "fixture-job-";
type Conditions = Record<string, unknown> | null;
type LessonIndex = {
  id: string;
  revision: number;
  title: string;
  category: string;
  topic: string | null;
  summary: string | null;
};
type LessonContext = {
  index: LessonIndex[];
  auto: Array<{ id: string; revision: number; title: string; content_md: string }>;
};
type Claim = {
  job: { id: string; attempt_generation: number };
  attempt_generation: number;
  auxiliary_context?: {
    lessons?: LessonContext;
    project_documents?: Array<{ id: string }>;
    root_message?: { id: string; content_md: string };
    cross_reference_pack?: unknown;
  };
};

async function openFixture() {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch: () => new Response("ok") }',
    compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { APP_DB: "g3-recall-claim-fixture" },
  });
  try {
    const db = (await mf.getD1Database("APP_DB")) as D1Database;
    for (const name of (await readdir(APP_MIGRATIONS)).filter((x) => x.endsWith(".sql")).sort()) {
      const statements = splitSqlStatements(await readFile(new URL(name, APP_MIGRATIONS), "utf8"));
      if (statements.length) await db.batch(statements.map((s) => db.prepare(s)));
    }
    return { db, dispose: () => mf.dispose() };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}

async function project(db: D1Database, id: string, status: "active" | "archived" = "active") {
  await db
    .prepare(
      "INSERT INTO projects (id,name,description,status,sort_order,created_at,updated_at) VALUES (?,?,'',?,0,?,?)",
    )
    .bind(id, id, status, ISO, ISO)
    .run();

  // The source document is a neutral, non-pinned synthetic canonical document.
  await db
    .prepare(
      "INSERT INTO documents (id,project_id,doc_kind,title,content_md,author_type,doc_status,is_pinned_context,revision,created_at,updated_at) " +
        "VALUES (?,?,'project_note','Fixture source','Check the migration report.','user','canonical',0,1,?,?)",
    )
    .bind("fixture-doc-" + id, id, ISO, ISO)
    .run();
}

async function member(db: D1Database, id: string, projectId: string, active = 1, archived = 0) {
  await db
    .prepare(
      "INSERT OR IGNORE INTO ai_providers (id,provider_key,display_name,adapter_type,created_at,updated_at) " +
        "VALUES ('fixture-provider','fixture-key','Fixture Gemini','gemini_agy',?,?)",
    )
    .bind(ISO, ISO)
    .run();
  await db
    .prepare(
      "INSERT OR IGNORE INTO ai_members (id,name,provider_id,is_archived,created_at,updated_at) " +
        "VALUES (?,?,'fixture-provider',?,?,?)",
    )
    .bind(id, id, archived, ISO, ISO)
    .run();
  await db
    .prepare(
      "INSERT INTO project_members (id,project_id,member_id,is_active,created_at,updated_at) " +
        "VALUES (?,?,?,?,?,?)",
    )
    .bind("fixture-assignment-" + projectId + "-" + id, projectId, id, active, ISO, ISO)
    .run();
}

type LessonOptions = {
  label: string;
  projectId?: string;
  memberId?: string;
  auto?: boolean;
  target?: string;
  stage?: string;
  content?: string;
  // Used only by the official fixture approval API; never UPDATE the approval row directly.
  approvalTime?: number;
  state?: "approved" | "draft" | "rejected" | "inactive";
};
let fixtureClock: number;

async function seedLesson(db: D1Database, opt: LessonOptions) {
  const projectId = opt.projectId ?? "p-a";
  const now = () => ++fixtureClock;
  const draft = await createLessonDraft(
    db,
    {
      scope_id: projectId,
      title: "Fixture " + opt.label,
      content_md:
        opt.content ??
        "Check the migration report. Not applicable outside migration. Verify the report. " +
          opt.label,
      source_type: "verification",
      proposed_by_member_id: opt.memberId ?? "m-a",
      apply_target: opt.target ?? "migration",
      apply_stage: opt.stage ?? "pre_apply",
      auto_include: opt.auto ?? true,
      index_topic: "fixture-topic",
      index_summary: "Summary " + opt.label,
      sources: [
        { source_kind: "document", source_id: "fixture-doc-" + projectId, source_revision: 1 },
      ],
    },
    { now },
  );
  if (opt.state === "draft") return draft;
  if (opt.state === "rejected") return rejectLesson(db, draft.id, { now });

  const displayed: DisplayedLessonSource[] = (await listLessonSources(db, draft.id)).map((row) =>
    row.source_kind === "document"
      ? // biome-ignore lint/style/noNonNullAssertion: fixture で作成した document 由来の行は source_revision を必ず持つ
        { source_kind: "document", source_id: row.source_id, source_revision: row.source_revision! }
      : { source_kind: row.source_kind, source_id: row.source_id },
  );
  const approvalTime = opt.approvalTime;
  const { lesson } = await approveLesson(
    db,
    draft.id,
    {
      expected_sources: displayed,
      expected_revision: draft.revision,
      approved_by: "fixture-owner",
      approval_ref: "fixture-approval-" + opt.label,
    },
    { now: approvalTime === undefined ? now : () => approvalTime },
  );
  if (opt.state === "inactive") return deactivateLesson(db, lesson.id, { now });
  expect(lesson.status).toBe("approved");
  expect(lesson.is_active).toBe(1);
  return lesson;
}

async function conversation(
  db: D1Database,
  id: string,
  projectId: string | null,
  conditions: Conditions,
  threadRoot?: { conversationId: string; messageId: string },
) {
  const scope = threadRoot ? "thread" : projectId === null ? "main" : "project_stream";
  const messageId = "fixture-message-" + id;
  await db
    .prepare(
      "INSERT INTO conversations (id,scope_type,project_id,title,parent_conversation_id,root_message_id,last_server_seq,created_at,updated_at) VALUES (?,?,?,?,?,?,1,?,?)",
    )
    .bind(
      id,
      scope,
      projectId,
      id,
      threadRoot?.conversationId ?? null,
      threadRoot?.messageId ?? null,
      ISO,
      ISO,
    )
    .run();
  await db
    .prepare(
      "INSERT INTO messages (id,conversation_id,project_id,server_seq,turn_seq,sender_type,content_md,structured_actions_json,created_at,updated_at) " +
        "VALUES (?,?,?,1,1,'user','Fixture request',?,?,?)",
    )
    .bind(
      messageId,
      id,
      projectId,
      conditions === null ? null : JSON.stringify(conditions),
      ISO,
      ISO,
    )
    .run();
  return { conversationId: id, messageId };
}

async function seedJob(
  db: D1Database,
  label: string,
  opt: {
    projectId?: string | null;
    memberId?: string;
    conditions?: Conditions;
    thread?: boolean;
    // Initial generation for an already-existing historical data snapshot only.
    // This is never used by a claim/lease request or to emulate a transition.
    historicalGeneration?: number;
  } = {},
) {
  const projectId = opt.projectId === undefined ? "p-a" : opt.projectId;
  const conditions = opt.conditions === undefined ? null : opt.conditions;
  const root = opt.thread
    ? await conversation(db, "fixture-root-" + label, projectId, null)
    : undefined;
  const conv = await conversation(db, "fixture-conv-" + label, projectId, conditions, root);
  const id = LOCAL_JOB_PREFIX + label;
  await db
    .prepare(
      "INSERT INTO ai_jobs (id,message_id,project_id,conversation_id,turn_group_id,turn_seq,target_member_id,provider_id," +
        "effective_config_hash,job_type,status,attempt_generation,created_at,updated_at) " +
        "VALUES (?,?,?,?,?,1,?,'fixture-provider','fixture-config','chat_reply','queued',?,?,?)",
    )
    .bind(
      id,
      conv.messageId,
      projectId,
      conv.conversationId,
      conv.messageId,
      opt.memberId ?? "m-a",
      opt.historicalGeneration ?? 0,
      ISO,
      ISO,
    )
    .run();
  return { id, ...conv, root };
}

async function readJob(db: D1Database, id: string): Promise<JobRow> {
  const row = await db.prepare("SELECT * FROM ai_jobs WHERE id = ?").bind(id).first<JobRow>();
  if (!row) throw new Error("fixture job is missing: " + id);
  return row;
}

async function records(db: D1Database, id: string) {
  const selections = (
    await db
      .prepare(
        "SELECT lesson_id,lesson_revision,attempt_generation,decision,selection_reason FROM lesson_claim_selections WHERE job_id = ?",
      )
      .bind(id)
      .all()
  ).results;
  const references = (
    await db
      .prepare(
        "SELECT lesson_id,lesson_revision,attempt_generation,reference_kind FROM lesson_references WHERE job_id = ?",
      )
      .bind(id)
      .all()
  ).results;
  const outcomes = (
    await db
      .prepare(
        "SELECT lesson_id,lesson_revision,attempt_generation FROM lesson_outcomes WHERE job_id = ?",
      )
      .bind(id)
      .all()
  ).results;
  return { selections, references, outcomes };
}

async function noLessonRecords(db: D1Database, jobId: string) {
  expect(await records(db, jobId)).toEqual({ selections: [], references: [], outcomes: [] });
}

function route(db: D1Database) {
  const app = new Hono<AppEnv>();
  const errors: Error[] = [];
  app.onError((e, c) => {
    errors.push(e);
    return c.json({ error: "fixture_route_failed" }, 500);
  });
  registerRunnerJobRoutes(app, { now: () => BASE_MS + 3_600_000 });
  return {
    errors,
    request: () =>
      app.request(
        "/api/v1/runner/jobs/claim",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            runner_id: "fixture-runner",
            eligible_provider_ids: ["fixture-key"],
          }),
        },
        { APP_DB: db } as AppEnv["Bindings"],
      ),
  };
}

async function claimed(db: D1Database, id: string): Promise<Claim> {
  const local = route(db);
  const res = await local.request();
  expect(res.status).toBe(200);
  expect(local.errors).toEqual([]);
  const value = (await res.json()) as Claim;
  expect(value.job.id).toBe(id);
  expect(value.attempt_generation).toBe(1);
  expect(value.job.attempt_generation).toBe(value.attempt_generation);
  const row = await readJob(db, id);
  expect(row.status).toBe("running");
  expect(row.attempt_generation).toBe(value.attempt_generation);
  return value;
}

// The final W claim writer uses INSERT OR ABORT, whereas the standalone
// writer uses INSERT OR IGNORE. Match the write role + exact table, not CASE,
// RETURNING, column ordering or the conflict algorithm.
const SELECTION_INSERT =
  /^\s*INSERT\s+(?:OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\s+)?INTO\s+lesson_claim_selections\b/i;
const PRESENTATION_INSERT =
  /^\s*INSERT\s+(?:OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\s+)?INTO\s+lesson_references\b/i;

// Faults are injected only at the selected local D1 statement. Every other
// operation goes through the unmodified Miniflare D1 implementation. We assert
// that the fault actually reached its injection point, not just any HTTP error.
function failingDb(db: D1Database, target: RegExp) {
  let hits = 0;
  const wrapped = new Proxy(db, {
    get(original, key) {
      if (key === "prepare")
        return (sql: string) => {
          if (target.test(sql)) {
            hits += 1;
            throw new Error("fixture_lesson_d1_failure");
          }
          return original.prepare(sql);
        };
      const value: unknown = Reflect.get(original, key, original);
      return typeof value === "function" ? value.bind(original) : value;
    },
  });
  return { db: wrapped, hits: () => hits };
}

// Inject a change to evidence/authorization in the *local fixture* between
// statement preparation and the first D1 batch containing a lesson audit
// write. No fabricated changes count, error, response or job/lease mutation.
function invalidateBeforeRecordingBatch(
  db: D1Database,
  mutateLocalFixture: () => Promise<{ meta: { changes?: number } }>,
  matchesTargetBatch: (sqls: readonly string[]) => boolean = (sqls) =>
    sqls.some((sql) => SELECTION_INSERT.test(sql) || PRESENTATION_INSERT.test(sql)),
) {
  const prepared = new WeakMap<D1PreparedStatement, { raw: D1PreparedStatement; sql: string }>();
  let mutations = 0;
  let observedRecordingBatchFailure = false;
  let recordingBatches = 0;
  const wrap = (raw: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(raw, {
      get(original, key) {
        if (key === "bind")
          return (...values: Parameters<D1PreparedStatement["bind"]>) =>
            wrap(original.bind(...values), sql);
        const value: unknown = Reflect.get(original, key, original);
        return typeof value === "function" ? value.bind(original) : value;
      },
    });
    prepared.set(proxy, { raw, sql });
    return proxy;
  };
  const wrapped = new Proxy(db, {
    get(original, key) {
      if (key === "prepare") return (sql: string) => wrap(original.prepare(sql), sql);
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          const raw = statements.map((stmt) => prepared.get(stmt)?.raw ?? stmt);
          const writes = statements.map((stmt) => prepared.get(stmt)?.sql ?? "");
          const relevant = matchesTargetBatch(writes);
          if (relevant) {
            recordingBatches += 1;
            if (mutations === 0) {
              const mutation = await mutateLocalFixture();
              expect(mutation.meta.changes).toBe(1);
              mutations += 1;
            }
          }
          try {
            return await original.batch(raw);
          } catch (error) {
            if (relevant && mutations === 1) observedRecordingBatchFailure = true;
            throw error;
          }
        };
      const value: unknown = Reflect.get(original, key, original);
      return typeof value === "function" ? value.bind(original) : value;
    },
  });
  return {
    db: wrapped,
    mutations: () => mutations,
    recordingBatches: () => recordingBatches,
    recordingBatchFailed: () => observedRecordingBatchFailure,
  };
}

describe("G3 Worker claim lesson integration (local fixture only)", () => {
  let db: D1Database;
  let dispose: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    fixtureClock = BASE_MS + 1000;
    const fixture = await openFixture();
    db = fixture.db;
    dispose = fixture.dispose;
    await project(db, "p-a");
    await member(db, "m-a", "p-a");
  }, 30_000);
  afterEach(async () => {
    const close = dispose;
    dispose = undefined;
    await close?.();
  }, 30_000);

  it("returns an authorized index and exact single eligible non-conflicting auto body, with selection recorded in the claimed generation", async () => {
    const lesson = await seedLesson(db, { label: "matching" });
    const indexOnly = await seedLesson(db, { label: "ungraded", auto: false });
    const wrongTarget = await seedLesson(db, { label: "wrong-target", target: "documentation" });
    const wrongStage = await seedLesson(db, { label: "wrong-stage", stage: "post_apply" });
    const j = await seedJob(db, "selected", { conditions: MATCH });
    const response = await claimed(db, j.id);
    const lessons = response.auxiliary_context?.lessons;
    expect(lessons).toBeDefined();
    expect(lessons?.index).toHaveLength(4);
    expect(lessons?.index).toEqual(
      expect.arrayContaining([
        {
          id: lesson.id,
          revision: lesson.revision,
          title: lesson.title,
          category: lesson.category,
          topic: "fixture-topic",
          summary: "Summary matching",
        },
      ]),
    );
    expect(lessons?.index.map((x) => x.id).sort()).toEqual(
      [lesson.id, indexOnly.id, wrongTarget.id, wrongStage.id].sort(),
    );
    expect(lessons?.auto).toEqual([
      {
        id: lesson.id,
        revision: lesson.revision,
        title: lesson.title,
        content_md: lesson.content_md,
      },
    ]);
    expect(lessons?.index.every((x) => !("content_md" in x))).toBe(true);
    const data = await records(db, j.id);
    expect(data.selections).toEqual([
      {
        lesson_id: lesson.id,
        lesson_revision: lesson.revision,
        attempt_generation: 1,
        decision: "selected",
        selection_reason: "auto_selected",
      },
    ]);
    // Both pieces of evidence are required: the returned body and one stored
    // reference for precisely the version/generation in that response.
    expect(data.references).toEqual([
      {
        lesson_id: lesson.id,
        lesson_revision: lesson.revision,
        attempt_generation: response.attempt_generation,
        reference_kind: "auto_presented",
      },
    ]);
    expect(data.outcomes).toEqual([]);
    expect(JSON.stringify(response)).not.toContain("auto_overflow");
    expect(JSON.stringify(response)).not.toContain("selection_reason");
  }, 30_000);

  it.each([
    ["missing", null],
    ["unknown operation", { ...MATCH, recall_operation_kind: "unknown" }],
    ["wrong type", { ...MATCH, recall_apply_stage: 7 }],
    [
      "missing target",
      { recall_apply_stage: "pre_apply", recall_operation_kind: "schema_migrate" },
    ],
  ] as Array<[string, Conditions]>)(
    "keeps the index only for %s recall conditions",
    async (_label, conditions) => {
      const lesson = await seedLesson(db, { label: "index-on-unknown" });
      const j = await seedJob(db, "index-only", { conditions });
      const claim = await claimed(db, j.id);
      expect(claim.auxiliary_context?.lessons?.index.map((x) => x.id)).toEqual([lesson.id]);
      expect(claim.auxiliary_context?.lessons?.auto).toEqual([]);
      expect(JSON.stringify(claim)).not.toContain(lesson.content_md);
      await noLessonRecords(db, j.id);
    },
    30_000,
  );

  it("excludes drafts, rejected and inactive lessons, reflecting deactivation from an index into zero on the next claim", async () => {
    const live = await seedLesson(db, { label: "only-live" });
    await seedLesson(db, { label: "draft-only", state: "draft" });
    await seedLesson(db, { label: "rejected-only", state: "rejected" });
    await seedLesson(db, { label: "inactive-only", state: "inactive" });
    const j1 = await seedJob(db, "before-off");
    const first = await claimed(db, j1.id);
    expect(first.auxiliary_context?.lessons?.index.map((x) => x.id)).toEqual([live.id]);
    expect(first.auxiliary_context?.lessons?.auto).toEqual([]);
    await noLessonRecords(db, j1.id);
    const off = await deactivateLesson(db, live.id);
    expect(off.is_active).toBe(0);
    // Independent next conversation ensures it is a new ordinary claim,
    // not an attempt to force an old lease or replay any existing result.
    const j2 = await seedJob(db, "after-off");
    const second = await claimed(db, j2.id);
    expect(second.auxiliary_context?.lessons).toBeUndefined();
    expect(JSON.stringify(second)).not.toContain(live.id);
    expect(first.auxiliary_context?.lessons?.index.map((x) => x.id)).toEqual([live.id]);
    await noLessonRecords(db, j2.id);
  }, 30_000);

  it("continues with zero lessons in an eligible project", async () => {
    const j = await seedJob(db, "zero", { conditions: MATCH });
    expect((await claimed(db, j.id)).auxiliary_context?.lessons).toBeUndefined();
    await noLessonRecords(db, j.id);
  }, 30_000);

  it("distinguishes a real recall-query failure from successful zero and does not establish a new claim", async () => {
    await seedLesson(db, { label: "query-failure" });
    const j = await seedJob(db, "query-failure");
    const fault = failingDb(db, /\bFROM\s+memories_and_rules\s+mr\b/i);
    const local = route(fault.db);
    const response = await local.request();
    expect(fault.hits()).toBe(1);
    expect(response.status).toBeGreaterThanOrEqual(500);
    const retained = await readJob(db, j.id);
    expect(retained.status).toBe("queued");
    expect(retained.attempt_generation).toBe(0);
    expect(retained.lease_token).toBeNull();
    await noLessonRecords(db, j.id);
  }, 30_000);

  it("propagates a failure reading selected lesson bodies without completing the claim", async () => {
    await seedLesson(db, { label: "body-query-failure" });
    const j = await seedJob(db, "body-query-failure", { conditions: MATCH });
    const fault = failingDb(db, /\bSELECT\s+mr\.\*\s+FROM\s+memories_and_rules\s+mr\b/i);
    const local = route(fault.db);
    const response = await local.request();
    expect(fault.hits()).toBe(1);
    expect(response.status).toBeGreaterThanOrEqual(500);
    const retained = await readJob(db, j.id);
    expect(retained.status).toBe("queued");
    expect(retained.attempt_generation).toBe(0);
    await noLessonRecords(db, j.id);
  }, 30_000);

  it("selects by approval time then binary ID; records all and only cap overflow", async () => {
    // Insert in non-chronological order. Three separately approved rows tie
    // across the third-place cutoff; all IDs come from the real fixture helper.
    const at = BASE_MS + 60_000;
    const late = await seedLesson(db, { label: "late", approvalTime: at + 2 });
    const tied = [];
    for (const label of ["tie-c", "tie-a", "tie-b"]) {
      tied.push(await seedLesson(db, { label, approvalTime: at + 1 }));
    }
    const first = await seedLesson(db, { label: "first", approvalTime: at });
    const indexOnly = await seedLesson(db, { label: "index-only", auto: false, approvalTime: at });
    const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const ordered = [first, ...tied.sort(byId), late];
    const top = ordered.slice(0, 3);
    const capped = ordered.slice(3);
    const job = await seedJob(db, "stable", { conditions: MATCH });
    const claim = await claimed(db, job.id);
    const block = claim.auxiliary_context?.lessons;
    expect(block?.auto.map((x) => [x.id, x.revision, x.content_md])).toEqual(
      top.map((x) => [x.id, x.revision, x.content_md]),
    );
    expect(block?.index.map((x) => x.id).sort()).toEqual(
      [...ordered, indexOnly].map((x) => x.id).sort(),
    );
    for (const skipped of [...capped, indexOnly]) {
      expect(JSON.stringify(claim)).not.toContain(skipped.content_md);
    }
    const data = await records(db, job.id);
    const key = (x: { id: string; revision: number }) => ({
      lesson_id: x.id,
      lesson_revision: x.revision,
      attempt_generation: claim.attempt_generation,
    });
    const expected = [
      ...top.map((x) => ({ ...key(x), decision: "selected", selection_reason: "auto_selected" })),
      ...capped.map((x) => ({
        ...key(x),
        decision: "excluded",
        selection_reason: "over_auto_cap",
      })),
    ];
    expect(data.selections).toHaveLength(expected.length);
    expect(data.selections).toEqual(expect.arrayContaining(expected));
    expect(data.references).toHaveLength(top.length);
    expect(data.references).toEqual(
      expect.arrayContaining(
        top.map((x) => ({
          ...key(x),
          reference_kind: "auto_presented",
        })),
      ),
    );
    expect(data.outcomes).toEqual([]);
  }, 30_000);

  it("stops an over-32768-byte lesson block with its specific assembly reason and refuses the claim", async () => {
    // 12,000 Japanese characters: below 32,768 characters but above the byte
    // cap, so measuring JS string length instead of UTF-8 cannot pass.
    const lesson = await seedLesson(db, { label: "over-budget", content: "あ".repeat(12_000) });
    expect(new TextEncoder().encode(lesson.content_md).length).toBeGreaterThan(32_768);
    const j = await seedJob(db, "over-budget", { conditions: MATCH });
    expect(await assembleAuxiliaryContext(db, await readJob(db, j.id))).toEqual({
      kind: "missing_required",
      reason: "lessons_context_too_large",
    });
    const local = route(db);
    const response = await local.request();
    // Existing route continues to the next candidate and returns 204 since
    // this fixture has only one queued job. 204 alone is not a pass.
    expect(response.status).toBe(204);
    expect(local.errors).toEqual([]);
    const stopped = await readJob(db, j.id);
    expect(stopped.status).toBe("unresumable");
    expect(stopped.session_recovery_mode).toBe("unresumable");
    expect(stopped.error_code).toBe("SESSION_UNRESUMABLE");
    expect(stopped.attempt_generation).toBe(0);
    expect(stopped.lease_token).toBeNull();
    await noLessonRecords(db, j.id);
  }, 30_000);

  it("does not return a successful claim when selection recording fails", async () => {
    await seedLesson(db, { label: "selection-write-failure" });
    const j = await seedJob(db, "selection-write-failure", { conditions: MATCH });
    const fault = failingDb(db, SELECTION_INSERT);
    const local = route(fault.db);
    const response = await local.request();
    expect(fault.hits()).toBe(1);
    expect(response.status).toBeGreaterThanOrEqual(500);
    const stored = await records(db, j.id);
    expect(stored.selections).toEqual([]);
    expect(stored.outcomes).toEqual([]);
    expect(stored.references).toEqual([]);
    const row = await readJob(db, j.id);
    expect(row.status).toBe("queued");
    expect(row.attempt_generation).toBe(0);
    expect(row.lease_token).toBeNull(); // prepare exception, before the batch
  }, 30_000);

  it.each([
    ["main", null, false],
    ["main-thread", null, true],
  ] as Array<[string, null, boolean]>)(
    "does not attach lessons to %s even when an assigned project has matching lessons",
    async (label, projectId, thread) => {
      const lesson = await seedLesson(db, { label: "main-boundary" });
      const j = await seedJob(db, label, { projectId, thread, conditions: MATCH });
      const response = await claimed(db, j.id);
      expect(response.auxiliary_context?.lessons).toBeUndefined();
      expect(JSON.stringify(response)).not.toContain(lesson.id);
      expect(JSON.stringify(response)).not.toContain(lesson.content_md);
      expect(response.auxiliary_context?.cross_reference_pack).toBeDefined();
      if (thread) expect(response.auxiliary_context?.root_message?.id).toBe(j.root?.messageId);
      await noLessonRecords(db, j.id);
    },
    30_000,
  );

  it.each([
    ["inactive assignment", 0, 0, false],
    ["inactive assignment in project thread", 0, 0, true],
    ["archived member", 1, 1, false],
  ] as Array<[string, number, number, boolean]>)(
    "does not attach lessons for %s",
    async (_label, active, archived, thread) => {
      const lesson = await seedLesson(db, { label: "ineligible-boundary" });
      await member(db, "m-ineligible", "p-a", active, archived);
      const j = await seedJob(db, "ineligible", {
        memberId: "m-ineligible",
        thread,
        conditions: MATCH,
      });
      const response = await claimed(db, j.id);
      expect(response.auxiliary_context?.lessons).toBeUndefined();
      expect(JSON.stringify(response)).not.toContain(lesson.id);
      expect(JSON.stringify(response)).not.toContain(lesson.content_md);
      if (thread) expect(response.auxiliary_context?.root_message?.id).toBe(j.root?.messageId);
      await noLessonRecords(db, j.id);
    },
    30_000,
  );

  it("does not disclose lessons to a member with no assignment in the job project", async () => {
    const lesson = await seedLesson(db, { label: "no-assignment" });
    await project(db, "p-b");
    await member(db, "m-other", "p-b");
    const j = await seedJob(db, "no-assignment", { memberId: "m-other", conditions: MATCH });
    const response = await claimed(db, j.id);
    expect(response.auxiliary_context?.lessons).toBeUndefined();
    expect(JSON.stringify(response)).not.toContain(lesson.id);
    expect(JSON.stringify(response)).not.toContain(lesson.content_md);
    await noLessonRecords(db, j.id);
  }, 30_000);

  it.each([false, true])(
    "limits both layers to the job's project even when the member belongs to two projects (thread=%s)",
    async (thread) => {
      await project(db, "p-b");
      await member(db, "m-a", "p-b");
      const allowed = await seedLesson(db, { label: "allowed-project" });
      const foreign = await seedLesson(db, { label: "other-project", projectId: "p-b" });
      const j = await seedJob(db, "project-boundary", { thread, conditions: MATCH });
      const response = await claimed(db, j.id);
      expect(response.auxiliary_context?.lessons?.index.map((x) => x.id)).toEqual([allowed.id]);
      expect(response.auxiliary_context?.lessons?.auto.map((x) => x.id)).toEqual([allowed.id]);
      expect(JSON.stringify(response)).not.toContain(foreign.id);
      expect(JSON.stringify(response)).not.toContain(foreign.content_md);
      if (thread) expect(response.auxiliary_context?.root_message?.id).toBe(j.root?.messageId);
      const data = await records(db, j.id);
      expect(data.selections.map((x) => x.lesson_id)).toEqual([allowed.id]);
      expect(data.references.every((x) => x.lesson_id === allowed.id)).toBe(true);
      expect(data.outcomes).toEqual([]);
    },
    30_000,
  );

  it("rolls back a genuinely throwing recording batch, not a successful zero-change statement", async () => {
    await seedLesson(db, { label: "raising-trigger" });
    const job = await seedJob(db, "raising-trigger", { conditions: MATCH });
    // Local isolated DB only. An actual SQL exception DURING the recording
    // statement distinguishes rollback from post-commit application checks.
    await db
      .prepare(`CREATE TRIGGER g3_fixture_stop_ref BEFORE INSERT ON lesson_references
      WHEN NEW.reference_kind = 'auto_presented'
      BEGIN SELECT RAISE(ABORT, 'g3_fixture_batch_abort'); END`)
      .run();
    const local = route(db);
    const response = await local.request();
    expect(response.status).toBeGreaterThanOrEqual(500);
    const chain = (error: unknown): string => {
      const parts: string[] = [];
      for (let n = 0; error instanceof Error && n < 8; n++) {
        parts.push(error.message);
        error = (error as Error & { cause?: unknown }).cause;
      }
      return parts.join(" / ");
    };
    expect(local.errors.map(chain).join(" / ")).toContain("g3_fixture_batch_abort");
    const row = await readJob(db, job.id);
    expect(row.status).toBe("queued");
    expect(row.attempt_generation).toBe(0);
    expect(row.lease_token).toBeNull();
    await noLessonRecords(db, job.id);
  }, 30_000);

  it("does not count a repeated same-generation write after a confirmed claim", async () => {
    const l = await seedLesson(db, { label: "same-generation" });
    const j = await seedJob(db, "same-generation", { conditions: MATCH });
    const response = await claimed(db, j.id);
    expect(response.auxiliary_context?.lessons?.auto.map((x) => x.id)).toEqual([l.id]);
    const key = {
      lesson_id: l.id,
      lesson_revision: l.revision,
      job_id: j.id,
      attempt_generation: response.attempt_generation,
    };
    const before = await records(db, j.id);
    expect(before.selections).toHaveLength(1);
    expect(before.references).toHaveLength(1);
    const selected = await recordClaimSelection(db, {
      ...key,
      decision: "selected",
      selection_reason: "auto_selected",
      is_relevant: null,
    });
    const presented = await recordLessonReference(db, {
      ...key,
      reference_kind: "auto_presented",
      lesson_project_id: "p-a",
      conversation_id: j.conversationId,
      reader_type: "ai_member",
      reader_id: "m-a",
    });
    expect(selected).toMatchObject({ recorded: false, reason: "duplicate" });
    expect(presented).toMatchObject({ recorded: false, reason: "duplicate" });
    expect(await records(db, j.id)).toEqual(before);
  }, 30_000);

  it("rejects a recording batch with a stale lesson version; no claim or false presentation persists", async () => {
    const first = await seedLesson(db, { label: "valid-version" });
    const changed = await seedLesson(db, { label: "version-changes-after-selection" });
    const j = await seedJob(db, "guard-version", { conditions: MATCH });
    const fault = invalidateBeforeRecordingBatch(db, () =>
      db
        .prepare(
          "UPDATE memories_and_rules SET revision = revision + 1 WHERE id = ? AND revision = ?",
        )
        .bind(changed.id, changed.revision)
        .run(),
    );
    const local = route(fault.db);
    const response = await local.request();
    expect(fault.mutations()).toBe(1);
    expect(fault.recordingBatches()).toBe(1);
    expect(fault.recordingBatchFailed()).toBe(true); // actual D1 rejection, NOT merely HTTP 500
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(local.errors).toHaveLength(1);
    const retained = await readJob(db, j.id);
    expect(retained.status).toBe("queued");
    expect(retained.attempt_generation).toBe(0);
    expect(retained.lease_token).toBeNull();
    await noLessonRecords(db, j.id);
    // The independent fixture version update occurred BEFORE the failed
    // transaction, and must not be spuriously undone by its rollback.
    const versions = await db
      .prepare("SELECT id,revision FROM memories_and_rules WHERE id IN (?,?)")
      .bind(first.id, changed.id)
      .all<{ id: string; revision: number }>();
    expect(versions.results).toHaveLength(2);
    expect(versions.results).toEqual(
      expect.arrayContaining([
        { id: first.id, revision: first.revision },
        { id: changed.id, revision: changed.revision + 1 },
      ]),
    );
    for (const lesson of [first, changed]) {
      expect(await getLessonUsageSummary(db, lesson.id)).toMatchObject({
        raw_auto_presented_count: 0,
        adopted_auto_presented_count: 0,
        used_count: 0,
      });
    }
  }, 30_000);

  it("rejects the recording batch when the selection INSERT itself throws", async () => {
    await seedLesson(db, { label: "selection-sql-abort" });
    const j = await seedJob(db, "selection-sql-abort", { conditions: MATCH });
    // Unlike the retained prepare exception test, this fails inside actual
    // execution of the local SQL INSERT. No artificial zero-change response.
    await db
      .prepare(`CREATE TRIGGER g3_fixture_stop_selection BEFORE INSERT ON lesson_claim_selections
      BEGIN SELECT RAISE(ABORT, 'g3_fixture_selection_abort'); END`)
      .run();
    const local = route(db);
    const response = await local.request();
    expect(response.status).toBeGreaterThanOrEqual(500);
    const chain = (error: unknown): string => {
      const parts: string[] = [];
      for (let n = 0; error instanceof Error && n < 8; n++) {
        parts.push(error.message);
        error = (error as Error & { cause?: unknown }).cause;
      }
      return parts.join(" / ");
    };
    expect(local.errors.map(chain).join(" / ")).toContain("g3_fixture_selection_abort");
    const row = await readJob(db, j.id);
    expect(row.status).toBe("queued");
    expect(row.attempt_generation).toBe(0);
    expect(row.lease_token).toBeNull();
    await noLessonRecords(db, j.id);
  }, 30_000);

  it.each(["assignment", "project"] as const)(
    "refuses audit and response after synthetic %s authorization is withdrawn at the batch boundary",
    async (which) => {
      const lesson = await seedLesson(db, { label: "authority-withdrawn" });
      const j = await seedJob(db, "authority-withdrawn", { conditions: MATCH });
      const fault = invalidateBeforeRecordingBatch(db, () =>
        which === "assignment"
          ? db
              .prepare(
                "UPDATE project_members SET is_active = 0 WHERE project_id = ? AND member_id = ? AND is_active = 1",
              )
              .bind("p-a", "m-a")
              .run()
          : db
              .prepare("UPDATE projects SET status = 'archived' WHERE id = ? AND status = 'active'")
              .bind("p-a")
              .run(),
      );
      const local = route(fault.db);
      const response = await local.request();
      expect(fault.mutations()).toBe(1);
      expect(fault.recordingBatches()).toBe(1);
      expect(fault.recordingBatchFailed()).toBe(true);
      expect(response.status).toBeGreaterThanOrEqual(500);
      expect(local.errors).toHaveLength(1);
      const row = await readJob(db, j.id);
      expect(row.status).toBe("queued");
      expect(row.attempt_generation).toBe(0);
      expect(row.lease_token).toBeNull();
      await noLessonRecords(db, j.id);
      expect(JSON.stringify(await response.json())).not.toContain(lesson.content_md);
      expect(await getLessonUsageSummary(db, lesson.id)).toMatchObject({
        raw_auto_presented_count: 0,
        adopted_auto_presented_count: 0,
        used_count: 0,
      });
      // Independent pre-batch revocation must remain; the lesson revision
      // was not changed, so a version guard alone cannot explain refusal.
      expect(
        await db
          .prepare("SELECT revision FROM memories_and_rules WHERE id = ?")
          .bind(lesson.id)
          .first<{ revision: number }>(),
      ).toEqual({ revision: lesson.revision });
      if (which === "assignment") {
        expect(
          await db
            .prepare("SELECT is_active FROM project_members WHERE project_id = ? AND member_id = ?")
            .bind("p-a", "m-a")
            .first(),
        ).toEqual({ is_active: 0 });
      } else {
        expect(
          await db.prepare("SELECT status FROM projects WHERE id = ?").bind("p-a").first(),
        ).toEqual({ status: "archived" });
      }
    },
    30_000,
  );

  it.each(["assignment", "project"] as const)(
    "refuses even an index-only response after synthetic %s authorization is withdrawn before the batch",
    async (which) => {
      const label = "index-only-withdrawn-" + which;
      const lesson = await seedLesson(db, { label, content: "Fixture private body " + label });
      // Explicitly omit all automatic selection conditions. This is not an
      // empty-lesson fixture: the index has a visible approved lesson.
      const j = await seedJob(db, label, { conditions: null });
      const before = await readJob(db, j.id);
      expect(before.status).toBe("queued");
      expect(before.attempt_generation).toBe(0);
      expect(before.lease_token).toBeNull();
      await noLessonRecords(db, j.id);

      // Read-only precondition; does not issue a successful claim. Verify
      // that the authorized synthetic input actually assembles an index
      // without the automatic full body before the fault is introduced.
      const assembled = await assembleAuxiliaryContext(db, before);
      expect(assembled.kind).toBe("ok");
      const snapshot = JSON.stringify(assembled);
      expect(snapshot).toContain(lesson.id);
      expect(snapshot).toContain(lesson.title);
      expect(snapshot).toContain("Summary " + label);
      expect(snapshot).toContain('"auto":[]');
      expect(snapshot).not.toContain(lesson.content_md);
      await noLessonRecords(db, j.id);
      expect(await readJob(db, j.id)).toEqual(before);

      // Observe the existing job-write batch rather than guessing which
      // table or SQL syntax a future authorization check may use.
      // The marker is only a test observation boundary, never a job write.
      const isJobWriteBoundary = (sqls: readonly string[]) =>
        sqls.some((sql) => {
          const setClause =
            /^\s*UPDATE\s+ai_jobs\s+(?:AS\s+[A-Za-z_][A-Za-z0-9_]*\s+)?SET\s+([\s\S]*?)\bWHERE\b/i.exec(
              sql,
            )?.[1];
          return (
            setClause !== undefined &&
            /\bstatus\s*=/i.test(setClause) &&
            /\battempt_generation\s*=/i.test(setClause)
          );
        });
      const fault = invalidateBeforeRecordingBatch(
        db,
        () =>
          which === "assignment"
            ? db
                .prepare(
                  "UPDATE project_members SET is_active = 0 WHERE project_id = ? AND member_id = ? AND is_active = 1",
                )
                .bind("p-a", "m-a")
                .run()
            : db
                .prepare(
                  "UPDATE projects SET status = 'archived' WHERE id = ? AND status = 'active'",
                )
                .bind("p-a")
                .run(),
        isJobWriteBoundary,
      );

      const local = route(fault.db);
      const response = await local.request();
      expect(fault.mutations()).toBe(1);
      expect(fault.recordingBatches()).toBe(1);
      expect(fault.recordingBatchFailed()).toBe(true);
      expect(response.status).toBeGreaterThanOrEqual(500);
      expect(local.errors).toHaveLength(1);
      const after = await readJob(db, j.id);
      expect(after.status).toBe(before.status);
      expect(after.attempt_generation).toBe(before.attempt_generation);
      expect(after.lease_token).toBeNull();
      await noLessonRecords(db, j.id);

      // Non-disclosure includes identifying metadata, not just full text.
      const body = await response.text();
      for (const privateField of [
        lesson.id,
        lesson.title,
        "Summary " + label,
        "fixture-topic",
        lesson.content_md,
      ]) {
        expect(body).not.toContain(privateField);
      }
      expect(JSON.parse(body)).not.toHaveProperty("auxiliary_context.lessons");
      expect(await getLessonUsageSummary(db, lesson.id)).toMatchObject({
        raw_auto_presented_count: 0,
        adopted_auto_presented_count: 0,
        raw_index_opened_count: 0,
        adopted_index_opened_count: 0,
        raw_consultation_read_count: 0,
        adopted_consultation_read_count: 0,
        used_count: 0,
      });
      expect(
        await db
          .prepare("SELECT revision FROM memories_and_rules WHERE id = ?")
          .bind(lesson.id)
          .first<{ revision: number }>(),
      ).toEqual({ revision: lesson.revision });
      if (which === "assignment") {
        expect(
          await db
            .prepare("SELECT is_active FROM project_members WHERE project_id = ? AND member_id = ?")
            .bind("p-a", "m-a")
            .first(),
        ).toEqual({ is_active: 0 });
      } else {
        expect(
          await db.prepare("SELECT status FROM projects WHERE id = ?").bind("p-a").first(),
        ).toEqual({ status: "archived" });
      }
    },
    30_000,
  );

  it("keeps synthetic past/current evidence separate and adopts only the canonical generation", async () => {
    const lesson = await seedLesson(db, { label: "historical-evidence" });
    // Static historical snapshot. No request is made to any claim, renewal
    // or expiry route, and this does not test operational re-claim.
    const j = await seedJob(db, "historical-evidence", { historicalGeneration: 2 });
    const initial = await readJob(db, j.id);
    expect(initial.attempt_generation).toBe(2);
    for (const generation of [1, 2]) {
      const timestamp = new Date(BASE_MS + generation * 1000).toISOString();
      await db
        .prepare(
          "INSERT INTO lesson_claim_selections (id,lesson_id,lesson_revision,job_id,attempt_generation," +
            "decision,selection_reason,is_relevant,created_at) VALUES (?,?,?,?,?,'selected','auto_selected',NULL,?)",
        )
        .bind(
          "fixture-selection-" + generation,
          lesson.id,
          lesson.revision,
          j.id,
          generation,
          timestamp,
        )
        .run();
      await db
        .prepare(
          "INSERT INTO lesson_references (id,lesson_id,lesson_revision,lesson_project_id,reference_kind," +
            "job_id,attempt_generation,conversation_id,read_event_id,reader_type,reader_id,referenced_at,created_at) " +
            "VALUES (?,?,?,'p-a','auto_presented',?,?,?,NULL,'ai_member','m-a',?,?)",
        )
        .bind(
          "fixture-reference-" + generation,
          lesson.id,
          lesson.revision,
          j.id,
          generation,
          j.conversationId,
          timestamp,
          timestamp,
        )
        .run();
    }
    const rows = await records(db, j.id);
    const keys = [1, 2].map((generation) => ({
      lesson_id: lesson.id,
      lesson_revision: lesson.revision,
      attempt_generation: generation,
    }));
    expect(rows.selections).toHaveLength(2);
    expect(rows.selections).toEqual(
      expect.arrayContaining(
        keys.map((key) => ({
          ...key,
          decision: "selected",
          selection_reason: "auto_selected",
        })),
      ),
    );
    expect(rows.references).toHaveLength(2);
    expect(rows.references).toEqual(
      expect.arrayContaining(
        keys.map((key) => ({
          ...key,
          reference_kind: "auto_presented",
        })),
      ),
    );
    expect(rows.outcomes).toEqual([]);
    expect(await getLessonUsageSummary(db, lesson.id)).toMatchObject({
      raw_auto_presented_count: 2,
      adopted_auto_presented_count: 1,
      used_count: 0,
    });
    expect(await records(db, j.id)).toEqual(rows);
    expect(await readJob(db, j.id)).toEqual(initial);
  }, 30_000);

  // §30 rev.1: no irreversible priority or contradiction classifier in G3.
  // Revised D4: normal guard failure is a real transaction rejection; the
  // stale-version test above is not a test of every possible guard or race.
  // No synthetic snapshot substitutes for an actual new claim.
  it.todo(
    "independently check missing/inactive lesson, record duplication at commit, remaining authority guards and atomic binding, and pre-commit response-input failure",
  );
  it.todo(
    "verify separate generations of the SAME job through a separately authorized genuine re-claim; historical evidence alone is not that test",
  );
});
