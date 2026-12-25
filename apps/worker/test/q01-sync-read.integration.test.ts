import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import * as conversationRoutes from "../src/conversations/routes";
import { newId } from "../src/settings/members";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const firstTime = "2026-01-01T00:00:00.000Z";
const laterTime = "2026-01-02T00:00:00.000Z";
const firstMs = Date.parse(firstTime);
const hookTimeout = 120_000;
const testTimeout = 60_000;
let idSeq = 0;

function nextId(): string {
  idSeq += 1;
  return newId(firstMs + idSeq);
}

type Project = { id: string; conversation_id: string };
type PostedTurn = { message: string; jobId: string };
type Members = readonly [string, string, string];
type ThreadCount = { conversation_id: string; root_message_id: string; reply_count: number };
type Job = { id: string; turn: number; status: string; at: string };
type Summary = { needs_attention: boolean; auto_progressing: boolean };
type SyncResult = {
  conversation_id: string;
  boundary_seq: number;
  applied_last_seq: number | null;
  has_more: boolean;
  reset_required: boolean;
  messages: { server_seq: number; turn_seq: number }[];
  job_snapshot: { job_id: string; turn_seq: number; status: string; cancel_requested: boolean }[];
  summary: Summary;
  thread_reply_counts: ThreadCount[];
};
type QueryPlan = { detail: string };
type PublishedPlanSql = Readonly<{ activeJobs: string; threadReplyCounts: string }>;

// Keep the tests loadable on the old source. Only the plan tests use
// the fallbacks, to reproduce the old query plan rather than a failed import.
const exportedPlans = (
  conversationRoutes as typeof conversationRoutes & {
    conversationSyncPlanSql?: PublishedPlanSql;
  }
).conversationSyncPlanSql;

const legacyActiveWithEmptyPage = `SELECT id, message_id, turn_seq, status, cancel_requested,
       baton_source_type, baton_source_member_id, baton_source_job_id,
       result_message_id, error_code, error_message,
       started_at, ended_at, updated_at
FROM ai_jobs
WHERE conversation_id = ?
  AND (
    status IN (
      'queued', 'running', 'handoff',
      'waiting_approval', 'manual_review', 'unresumable', 'failed'
    )
    OR turn_seq IN (
      SELECT DISTINCT turn_seq FROM (
        SELECT turn_seq FROM messages
        WHERE conversation_id = ?
          AND server_seq > ?
          AND server_seq <= (SELECT last_server_seq FROM conversations WHERE id = ?)
        ORDER BY server_seq ASC
        LIMIT ?
      )
    )
  )
ORDER BY turn_seq ASC, created_at ASC, id ASC`;

const unchangedThreadCountSql = `SELECT id AS conversation_id, root_message_id, reply_count
FROM conversations
WHERE parent_conversation_id = ? AND scope_type = 'thread'
ORDER BY created_at ASC, id ASC`;

async function signInOwner(h: Harness): Promise<string> {
  const email = "q01-owner@example.com";
  const password = "q01-test-owner-password";
  const auth = createAuth(h.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
  await h.appDb
    .prepare(
      `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, 'Owner', ?, ?)`,
    )
    .bind(nextId(), user.id, firstTime, firstTime)
    .run();
  const response = await h.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: PUBLIC_ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  const session = response.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Secure-better-auth.session_token="));
  if (!session) throw new Error("Missing test owner cookie");
  return session.split(";", 1).join("");
}

function uiHeaders(cookie: string, json = true): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: PUBLIC_ORIGIN,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

async function createProject(h: Harness, cookie: string, name: string): Promise<Project> {
  const response = await h.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/projects`, {
    method: "POST",
    headers: uiHeaders(cookie),
    body: JSON.stringify({ name }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as Project;
}

async function seedMembers(db: D1Database, project: Project, other: Project): Promise<Members> {
  const providerId = nextId();
  const members: Members = [nextId(), nextId(), nextId()];
  await db.batch([
    db
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, is_enabled,
           supports_model_selection, supports_effort_selection, supports_custom_prompt,
           supports_server_session, created_at, updated_at
         ) VALUES (?, ?, 'Codex', 'codex_exec', 1, 1, 1, 1, 1, ?, ?)`,
      )
      .bind(providerId, `codex-${providerId}`, firstTime, firstTime),
    db
      .prepare(
        `INSERT INTO ai_provider_models (
           id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled
         ) VALUES (?, ?, 'model-a', 'Model A', '["low","high"]', 1, 1)`,
      )
      .bind(nextId(), providerId),
    ...members.map((id, i) =>
      db
        .prepare(
          `INSERT INTO ai_members (
             id, name, provider_id, default_model, default_effort, default_custom_prompt,
             created_at, updated_at
           ) VALUES (?, ?, ?, 'model-a', 'high', 'Member prompt', ?, ?)`,
        )
        .bind(id, `Q01 Member ${i + 1}`, providerId, firstTime, firstTime),
    ),
    ...members.map((id) =>
      db
        .prepare(
          `INSERT INTO project_members (
             id, project_id, member_id, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, 1, ?, ?)`,
        )
        .bind(nextId(), project.id, id, firstTime, firstTime),
    ),
    db
      .prepare(
        `INSERT INTO project_members (
           id, project_id, member_id, is_active, created_at, updated_at
         ) VALUES (?, ?, ?, 1, ?, ?)`,
      )
      .bind(nextId(), other.id, members[0], firstTime, firstTime),
  ]);
  return members;
}

async function postTurn(
  h: Harness,
  cookie: string,
  project: Project,
  recipient: string,
  label: string,
): Promise<PostedTurn> {
  const message = nextId();
  const response = await h.dispatchFetch(
    `${PUBLIC_ORIGIN}/api/v1/conversations/${project.conversation_id}/messages`,
    {
      method: "POST",
      headers: uiHeaders(cookie),
      body: JSON.stringify({
        message_id: message,
        content_md: label,
        recipients: [{ member_id: recipient }],
      }),
    },
  );
  expect(response.status).toBe(200);
  const { job_ids } = (await response.json()) as { job_ids: string[] };
  expect(job_ids).toHaveLength(1);
  const [jobId] = job_ids;
  if (!jobId) throw new Error("Missing fixture job");
  return { message, jobId };
}

function extraTurnFourJob(
  db: D1Database,
  project: Project,
  post: PostedTurn,
  memberId: string,
  job: Job,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO ai_jobs (
         id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
         target_member_id, provider_id, effective_model, effective_effort,
         effective_custom_prompt, effective_config_hash, job_type, status, created_at, updated_at
       )
       SELECT ?, src.message_id, src.project_id, src.conversation_id,
              src.turn_group_id, src.turn_seq, ?, src.provider_id,
              src.effective_model, src.effective_effort, src.effective_custom_prompt,
              src.effective_config_hash, 'chat_reply', ?, ?, ?
       FROM ai_jobs AS src
       WHERE src.id = ? AND src.message_id = ? AND src.turn_group_id = ?
         AND src.project_id = ? AND src.conversation_id = ?
         AND src.turn_seq = ? AND src.job_type = 'chat_reply'`,
    )
    .bind(
      job.id,
      memberId,
      job.status,
      job.at,
      job.at,
      post.jobId,
      post.message,
      post.message,
      project.id,
      project.conversation_id,
      job.turn,
    );
}

async function seedTurnFour(
  db: D1Database,
  project: Project,
  post: PostedTurn,
  members: Members,
): Promise<Job[]> {
  // All three members were seeded with the same provider/model/effort/prompt.
  // The derived jobs retain the actual API anchor's resolved config.
  const [first, second, third] = members;
  const targets = [
    { id: post.jobId, memberId: first },
    { id: nextId(), memberId: second },
    { id: nextId(), memberId: third },
  ].sort((a, b) => asc(a.id, b.id));

  // The largest ID is earliest; the other two tie and break ties by ID.
  const rows = targets.map(({ id, memberId }, i) => ({
    memberId,
    job: { id, turn: 4, status: "completed", at: i < 2 ? laterTime : firstTime },
  }));
  await db.batch(
    rows.map(({ memberId, job }) =>
      job.id === post.jobId ? setJob(db, job) : extraTurnFourJob(db, project, post, memberId, job),
    ),
  );

  // A SELECT with no matching anchor writes zero rows; do not accept that as setup.
  const inserted = await db
    .prepare(
      `SELECT id FROM ai_jobs
       WHERE message_id = ? AND turn_group_id = ? AND project_id = ?
         AND conversation_id = ? AND turn_seq = ? AND job_type = 'chat_reply'`,
    )
    .bind(post.message, post.message, project.id, project.conversation_id, 4)
    .all<{ id: string }>();
  const insertedIds = (inserted.results ?? []).map(({ id }) => id).sort(asc);
  expect(insertedIds).toEqual(targets.map(({ id }) => id));
  return rows.map(({ job }) => job);
}

function messageFixture(
  db: D1Database,
  project: Project,
  seq: number,
  turn: number,
  messageId = nextId(),
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO messages (
         id, conversation_id, project_id, server_seq, turn_seq,
         sender_type, content_md, delivery_status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'user', ?, 'accepted', ?, ?)`,
    )
    .bind(
      messageId,
      project.conversation_id,
      project.id,
      seq,
      turn,
      `q01-fixture-${seq}`,
      firstTime,
      firstTime,
    );
}

function threadFixture(
  db: D1Database,
  project: Project,
  row: ThreadCount,
  at: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO conversations (
         id, scope_type, project_id, parent_conversation_id, root_message_id,
         title, created_at, updated_at, reply_count
       ) VALUES (?, 'thread', ?, ?, ?, 'Q01 thread', ?, ?, ?)`,
    )
    .bind(
      row.conversation_id,
      project.id,
      project.conversation_id,
      row.root_message_id,
      at,
      at,
      row.reply_count,
    );
}

function setJob(db: D1Database, job: Job): D1PreparedStatement {
  return db
    .prepare("UPDATE ai_jobs SET status = ?, created_at = ? WHERE id = ?")
    .bind(job.status, job.at, job.id);
}

function asc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function expectedJobOrder(a: Job, b: Job): number {
  // Fixtures intentionally contain only ISO/ASCII values.
  return a.turn - b.turn || asc(a.at, b.at) || asc(a.id, b.id);
}

async function explain(
  db: D1Database,
  sql: string,
  binds: readonly (string | number)[],
): Promise<string> {
  const result = await db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...binds)
    .all<QueryPlan>();
  return (result.results ?? []).map((row) => row.detail).join("\n");
}

function expectPlanSearch(plan: string, search: RegExp, index: RegExp, constraints: RegExp): void {
  const indexedSearch = plan.split("\n").some((line) => {
    const prefix = search.exec(line);
    if (!prefix) return false;
    const suffix = line.slice(prefix.index + prefix[0].length);
    return index.test(suffix) && constraints.test(suffix);
  });
  expect(indexedSearch, plan).toBe(true);
}

describe("Q-01 sync read indexes and split snapshot", () => {
  let h: Harness | undefined;
  let wideHarness: Harness | undefined;
  type SyncFixture = {
    h: Harness;
    cookie: string;
    project: Project;
    seededJobs: Job[];
    activeJobs: Job[];
    expectedThreads: ThreadCount[];
    tiedJob: Job;
  };
  let baseline: SyncFixture;
  let wide: SyncFixture;
  let project: Project;
  let activeJobs: Job[];

  function harness(): Harness {
    if (!h) throw new Error("Test harness not ready");
    return h;
  }

  async function sync(after: number, visible?: string, fixture = baseline): Promise<SyncResult> {
    const params = new URLSearchParams({ after_seq: String(after) });
    if (visible !== undefined) params.set("visible_turn_seqs", visible);
    const response = await fixture.h.dispatchFetch(
      `${PUBLIC_ORIGIN}/api/v1/conversations/${fixture.project.conversation_id}/sync?${params}`,
      { headers: uiHeaders(fixture.cookie, false) },
    );
    expect(response.status).toBe(200);
    return (await response.json()) as SyncResult;
  }

  function history(...turns: number[]): Job[] {
    return baseline.seededJobs.filter(
      (job) => job.status === "completed" && turns.includes(job.turn),
    );
  }

  function expectJobs(result: SyncResult, jobs: Job[], summary: Summary, fixture = baseline): void {
    const expected = [...jobs].sort(expectedJobOrder);
    expect(new Set(result.job_snapshot.map((row) => row.job_id)).size).toBe(expected.length);
    expect(
      result.job_snapshot.map(({ job_id, turn_seq, status }) => ({
        id: job_id,
        turn: turn_seq,
        status,
      })),
    ).toEqual(expected.map(({ id, turn, status }) => ({ id, turn, status })));
    expect(result.conversation_id).toBe(fixture.project.conversation_id);
    expect(result.summary).toEqual(summary);
    expect(result.thread_reply_counts).toEqual(fixture.expectedThreads);
  }

  const normalSummary = { needs_attention: true, auto_progressing: true };

  async function seedFixture(h: Harness, edge: number): Promise<SyncFixture> {
    const cookie = await signInOwner(h);
    const project = await createProject(h, cookie, `Q01 main fixture ${edge}`);
    const seededJobs: Job[] = [];
    const activeJobs: Job[] = [];
    const expectedThreads: ThreadCount[] = [];
    let tiedJob: Job | undefined;
    const other = await createProject(h, cookie, "Q01 unrelated fixture");
    const db = h.appDb;
    const members = await seedMembers(db, project, other);
    const [first] = members;

    const threadRoots: string[] = [];
    // All API posts stay single-recipient; no real Runner is called.
    // Synthetic history and the turn-four siblings exist only in the test D1.
    for (let turn = 1; turn <= 120; turn += 1) {
      const post = await postTurn(h, cookie, project, first, `Q01 ${turn}`);
      if (turn <= 3) threadRoots.push(post.message);
      if (turn === 4) {
        seededJobs.push(...(await seedTurnFour(db, project, post, members)));
      } else {
        const job = { id: post.jobId, turn, status: "completed", at: firstTime };
        await setJob(db, job).run();
        seededJobs.push(job);
      }
    }

    const padding: D1PreparedStatement[] = [];
    for (let seq = 121; seq < edge; seq += 1) {
      // Duplicate the penultimate turn before the cutoff to catch DISTINCT before LIMIT.
      padding.push(messageFixture(h.appDb, project, seq, seq === edge - 1 ? edge - 2 : seq));
    }
    padding.push(
      h.appDb
        .prepare("UPDATE conversations SET last_server_seq = ?, last_turn_seq = ? WHERE id = ?")
        .bind(edge - 1, edge - 1, project.conversation_id),
    );
    for (let start = 0; start < padding.length; start += 100) {
      await h.appDb.batch(padding.slice(start, start + 100));
    }

    for (let turn = edge; turn <= edge + 2; turn += 1) {
      const post = await postTurn(h, cookie, project, first, `Q01 page edge ${turn}`);
      const job = { id: post.jobId, turn, status: "completed", at: firstTime };
      await setJob(h.appDb, job).run();
      seededJobs.push(job);
    }

    const changed = new Map<number, string>([
      [1, "waiting_approval"],
      [4, "failed"],
      [8, "queued"],
      [50, "manual_review"],
      [65, "unresumable"],
      [116, "handoff"],
      [117, "running"],
      [edge + 2, "running"],
    ]);
    for (const [turn, status] of changed) {
      const job = seededJobs.find((candidate) => candidate.turn === turn);
      if (!job) throw new Error(`Missing status fixture ${turn}`);
      job.status = status;
      activeJobs.push(job);
      if (turn === 4) tiedJob = job;
    }
    await db.batch(activeJobs.map((job) => setJob(db, job)));
    if (!tiedJob) throw new Error("Missing overlapping job");
    await h.appDb
      .prepare("UPDATE ai_jobs SET cancel_requested = 1 WHERE id = ?")
      .bind(tiedJob.id)
      .run();

    const unrelated = await postTurn(h, cookie, other, first, "Other active job, never returned");
    await db
      .prepare("UPDATE ai_jobs SET status = 'running' WHERE id = ?")
      .bind(unrelated.jobId)
      .run();

    const [root1, root2, root3] = threadRoots;
    if (!root1 || !root2 || !root3) throw new Error("Missing thread roots");
    const sameTimeA = { conversation_id: nextId(), root_message_id: root1, reply_count: 2 };
    const sameTimeB = { conversation_id: nextId(), root_message_id: root2, reply_count: 0 };
    const late = { conversation_id: nextId(), root_message_id: root3, reply_count: 7 };
    expectedThreads.push(
      ...[sameTimeB, sameTimeA].sort((a, b) => asc(a.conversation_id, b.conversation_id)),
      late,
    );
    const rows = [
      threadFixture(h.appDb, project, late, laterTime),
      threadFixture(h.appDb, project, sameTimeB, firstTime),
      threadFixture(h.appDb, project, sameTimeA, firstTime),
    ];
    for (let i = 0; i < 16; i += 1) {
      const root = nextId();
      rows.push(messageFixture(h.appDb, other, i + 2, i + 2, root));
      const thread = { conversation_id: nextId(), root_message_id: root, reply_count: i };
      rows.push(threadFixture(h.appDb, other, thread, firstTime));
    }
    await h.appDb.batch(rows);
    return { h, cookie, project, seededJobs, activeJobs, expectedThreads, tiedJob };
  }

  beforeAll(async () => {
    h = await createHarness();
    baseline = await seedFixture(h, 200);
    project = baseline.project;
    activeJobs = baseline.activeJobs;

    // Keep the 202-row scenario for unrelated reads; only these boundary tests use 1002 rows.
    wideHarness = await createHarness();
    wide = await seedFixture(wideHarness, 1000);
  }, hookTimeout * 2);

  afterAll(async () => {
    try {
      await wideHarness?.dispose();
    } finally {
      await h?.dispose();
    }
  }, hookTimeout);

  test(
    "01-E: no diff returns all active statuses, not completed history",
    async () => {
      const result = await sync(202);
      expect(result).toMatchObject({
        boundary_seq: 202,
        applied_last_seq: 202,
        has_more: false,
        reset_required: false,
        messages: [],
      });
      expectJobs(result, activeJobs, normalSummary);
    },
    testTimeout,
  );

  test(
    "01-N: normal page returns completed turns and off-page active jobs",
    async () => {
      const result = await sync(198);
      expect(result).toMatchObject({
        boundary_seq: 202,
        applied_last_seq: 202,
        has_more: false,
        reset_required: false,
      });
      expect(result.messages.map((row) => row.server_seq)).toEqual([199, 200, 201, 202]);
      expect(result.messages[0]?.turn_seq).toBe(198);
      expectJobs(result, [...activeJobs, ...history(200, 201)], normalSummary);
    },
    testTimeout,
  );

  test(
    "01-M: 1001st message is lookahead only; cutoff before grouping turns",
    async () => {
      const result = await sync(0, undefined, wide);
      expect(result).toMatchObject({
        boundary_seq: 1002,
        applied_last_seq: 1000,
        has_more: true,
        reset_required: false,
      });
      expect(result.messages.map((row) => row.server_seq)).toEqual(
        Array.from({ length: 1000 }, (_, i) => i + 1),
      );
      expect(result.messages[998]?.turn_seq).toBe(998);
      const onPage = wide.seededJobs.filter(
        (job) => job.status === "completed" && job.turn <= 1000,
      );
      const lookahead = wide.seededJobs.find((job) => job.turn === 1001);
      if (!lookahead) throw new Error("Missing lookahead-only job");
      expect(result.job_snapshot.some((row) => row.job_id === lookahead.id)).toBe(false);
      expectJobs(result, [...wide.activeJobs, ...onPage], normalSummary, wide);
    },
    testTimeout,
  );

  test(
    "visible turns: past, page and active overlap, with exact final order",
    async () => {
      const result = await sync(999, "2,2,4,1000,1001,bad,-1", wide);
      expect(result).toMatchObject({
        boundary_seq: 1002,
        applied_last_seq: 1002,
        has_more: false,
        reset_required: false,
      });
      expect(result.messages.map((row) => row.server_seq)).toEqual([1000, 1001, 1002]);
      const visibleHistory = wide.seededJobs.filter(
        (job) => job.status === "completed" && [2, 4, 1000, 1001].includes(job.turn),
      );
      expectJobs(result, [...wide.activeJobs, ...visibleHistory], normalSummary, wide);
      const overlap = wide.tiedJob;
      const visibleJob = result.job_snapshot.find((row) => row.job_id === overlap.id);
      expect(visibleJob?.cancel_requested).toBe(true);

      // Here turn four is in the page as well as visible, and its failed job is active.
      const triple = await sync(0, "4", wide);
      expect(triple).toMatchObject({
        boundary_seq: 1002,
        applied_last_seq: 1000,
        has_more: true,
        reset_required: false,
      });
      expect(triple.messages.some((row) => row.server_seq === 4 && row.turn_seq === 4)).toBe(true);
      const onPage = wide.seededJobs.filter(
        (job) => job.status === "completed" && job.turn <= 1000,
      );
      expectJobs(triple, [...wide.activeJobs, ...onPage], normalSummary, wide);
      const sameJob = triple.job_snapshot.filter((row) => row.job_id === overlap.id);
      expect(sameJob).toEqual([
        expect.objectContaining({ turn_seq: 4, status: "failed", cancel_requested: true }),
      ]);
    },
    testTimeout,
  );

  test(
    "reset retains active jobs and explicit visible past jobs, but no messages",
    async () => {
      const result = await sync(203, "201");
      expect(result).toMatchObject({
        boundary_seq: 202,
        applied_last_seq: null,
        has_more: false,
        reset_required: true,
        messages: [],
      });
      expectJobs(result, [...activeJobs, ...history(201)], normalSummary);
    },
    testTimeout,
  );

  const stalled = "attention does not imply automatic progress when only queued jobs are blocked";
  test(
    stalled,
    async () => {
      const db = harness().appDb;
      const moving = activeJobs.filter(
        (job) => job.status === "running" || job.status === "handoff",
      );
      try {
        await db.batch(moving.map((job) => setJob(db, { ...job, status: "completed" })));
        const result = await sync(202);
        expectJobs(
          result,
          activeJobs.filter((job) => !moving.includes(job)),
          { needs_attention: true, auto_progressing: false },
        );
      } finally {
        await db.batch(moving.map((job) => setJob(db, job)));
      }
    },
    testTimeout,
  );

  const q4 = "04 plan: parent and thread scope SEARCH on the new index, not a conversations scan";
  test(
    q4,
    async () => {
      const plan = await explain(
        harness().appDb,
        exportedPlans?.threadReplyCounts ?? unchangedThreadCountSql,
        [project.conversation_id],
      );
      expect(plan).not.toMatch(/\bSCAN\s+(?:TABLE\s+)?conversations\b/i);
      expectPlanSearch(
        plan,
        /\bSEARCH\s+(?:TABLE\s+)?conversations\s+USING\s+(?:COVERING\s+)?INDEX\s+/i,
        /^idx_conversations_sync_thread_counts\b/i,
        /parent_conversation_id\s*=\s*\?[^\n]*scope_type\s*=\s*\?/i,
      );
    },
    testTimeout,
  );

  const q3 = "03a plan: conversation AND status constrain indexed searches, not completed history";
  test(
    q3,
    async () => {
      const id = project.conversation_id;
      const plan = await explain(
        harness().appDb,
        exportedPlans?.activeJobs ?? legacyActiveWithEmptyPage,
        exportedPlans ? [id] : [id, id, 202, id, 200],
      );
      expect(plan).not.toMatch(/\bSCAN\s+(?:TABLE\s+)?ai_jobs\b/i);
      expectPlanSearch(
        plan,
        /\bSEARCH\s+(?:TABLE\s+)?ai_jobs\s+USING\s+(?:COVERING\s+)?INDEX\s+/i,
        /^idx_ai_jobs_sync_active\b/i,
        /conversation_id\s*=\s*\?[^\n]*status\s*=\s*\?/i,
      );
    },
    testTimeout,
  );
});
