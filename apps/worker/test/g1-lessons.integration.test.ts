import { readdir, readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as lessonsModule from "../src/lessons";
import {
  addLessonSource,
  approveLesson,
  clearLessonNeedsCheck,
  createLessonDraft,
  type DisplayedLessonSource,
  deactivateLesson,
  findLessonsBySourceForAdmin,
  getLessonForAdmin,
  getLessonUsageSummary,
  getRecallLessonById,
  listClaimSelections,
  listLessonCheckPending,
  listLessonOutcomes,
  listLessonReferences,
  listLessonSources,
  listRecallCandidates,
  markLessonNeedsCheck,
  recordClaimSelection,
  recordLessonOutcome,
  recordLessonReference,
  recordLessonSourceRecheck,
  registerLessonCheckPending,
  rejectLesson,
  resolveLessonCheckPending,
  reviseLesson,
  validateLessonReplacement,
} from "../src/lessons";
import { splitSqlStatements } from "./harness";

const APP_MIGRATIONS_DIR = new URL("../../../migrations/app/", import.meta.url);

async function applySqlFile(db: D1Database, filename: string): Promise<void> {
  const sql = await readFile(new URL(filename, APP_MIGRATIONS_DIR), "utf8");
  // 0011 の CREATE TRIGGER を内部の ";" で割らないよう、トリガー対応の分割を使う
  // （テスト基盤の修理。G1 の検証内容・期待値は変更していない）
  const statements = splitSqlStatements(sql);

  if (statements.length > 0) {
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
}

async function openFreshAppDb(upToPrefix?: string): Promise<{
  db: D1Database;
  dispose: () => Promise<void>;
}> {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch: () => new Response("ok") }',
    compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { APP_DB: "lessons-test" },
  });

  try {
    const db = (await mf.getD1Database("APP_DB")) as D1Database;
    const files = (await readdir(APP_MIGRATIONS_DIR))
      .filter((name) => name.endsWith(".sql"))
      .sort()
      .filter((name) => (upToPrefix ? name <= upToPrefix : true));

    for (const file of files) {
      await applySqlFile(db, file);
    }

    return { db, dispose: () => mf.dispose() };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}

async function seedProject(
  db: D1Database,
  id: string,
  status: "active" | "archived" = "active",
): Promise<void> {
  const now = "2026-12-22T00:00:00.000Z";
  await db
    .prepare(
      `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
       VALUES (?, ?, '', ?, 0, ?, ?)`,
    )
    .bind(id, `Project ${id}`, status, now, now)
    .run();
}

async function seedMemberAndAssignment(
  db: D1Database,
  options: {
    providerId?: string;
    memberId: string;
    projectId: string;
    memberArchived?: 0 | 1;
    assignmentActive?: 0 | 1;
  },
): Promise<void> {
  const now = "2026-12-22T00:00:00.000Z";
  const providerId = options.providerId ?? "prov-1";
  await db
    .prepare(
      `INSERT OR IGNORE INTO ai_providers (
         id, provider_key, display_name, adapter_type, created_at, updated_at
       ) VALUES (?, ?, 'Gemini', 'gemini_agy', ?, ?)`,
    )
    .bind(providerId, `key-${providerId}`, now, now)
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO ai_members (
         id, name, provider_id, is_archived, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      options.memberId,
      `Member ${options.memberId}`,
      providerId,
      options.memberArchived ?? 0,
      now,
      now,
    )
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO project_members (
         id, project_id, member_id, is_active, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      `pm-${options.projectId}-${options.memberId}`,
      options.projectId,
      options.memberId,
      options.assignmentActive ?? 1,
      now,
      now,
    )
    .run();
}

async function seedDocument(
  db: D1Database,
  options: {
    id: string;
    projectId: string | null;
    revision?: number;
    docStatus?: string;
    baseDocumentId?: string | null;
  },
): Promise<void> {
  const now = "2026-12-22T00:00:00.000Z";
  await db
    .prepare(
      `INSERT INTO documents (
         id, project_id, doc_kind, title, content_md, author_type,
         doc_status, base_document_id, is_pinned_context, revision, created_at, updated_at
       ) VALUES (?, ?, 'project_note', ?, 'body', 'user', ?, ?, 0, ?, ?, ?)`,
    )
    .bind(
      options.id,
      options.projectId,
      `Doc ${options.id}`,
      options.docStatus ?? "canonical",
      options.baseDocumentId ?? null,
      options.revision ?? 1,
      now,
      now,
    )
    .run();
}

let seqCounter = 1;

async function seedConversationAndMessage(
  db: D1Database,
  options: {
    conversationId: string;
    messageId: string;
    projectId: string | null;
  },
): Promise<void> {
  const now = "2026-12-22T00:00:00.000Z";
  const scopeType = options.projectId === null ? "main" : "project_stream";
  const seq = seqCounter++;
  await db
    .prepare(
      `INSERT OR IGNORE INTO conversations (
         id, scope_type, project_id, title, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      options.conversationId,
      scopeType,
      options.projectId,
      `Conv ${options.conversationId}`,
      now,
      now,
    )
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO messages (
         id, conversation_id, project_id, server_seq, turn_seq, sender_type, content_md, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'user', 'hello', ?, ?)`,
    )
    .bind(options.messageId, options.conversationId, options.projectId, seq, seq, now, now)
    .run();
}

async function seedJob(
  db: D1Database,
  options: {
    jobId: string;
    projectId: string | null;
    memberId: string;
    providerId?: string;
    attemptGeneration?: number;
    conversationId?: string;
    messageId?: string;
  },
): Promise<void> {
  const now = "2026-12-22T00:00:00.000Z";
  const providerId = options.providerId ?? "prov-1";
  const convId = options.conversationId ?? `conv-for-${options.jobId}`;
  const msgId = options.messageId ?? `msg-for-${options.jobId}`;
  await seedConversationAndMessage(db, {
    conversationId: convId,
    messageId: msgId,
    projectId: options.projectId,
  });

  await db
    .prepare(
      `INSERT INTO ai_jobs (
         id, message_id, project_id, conversation_id,
         turn_group_id, turn_seq, target_member_id, provider_id,
         effective_config_hash, job_type, attempt_generation, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'cfg-hash', 'chat_reply', ?, ?, ?)`,
    )
    .bind(
      options.jobId,
      msgId,
      options.projectId,
      convId,
      msgId,
      options.memberId,
      providerId,
      options.attemptGeneration ?? 1,
      now,
      now,
    )
    .run();
}

// 表示時スナップショット（承認処理内部から現在値を補充しない）。
async function displaySources(db: D1Database, lessonId: string): Promise<DisplayedLessonSource[]> {
  return (await listLessonSources(db, lessonId)).map((row) =>
    row.source_kind === "document"
      ? { source_kind: "document", source_id: row.source_id, source_revision: row.source_revision! }
      : { source_kind: row.source_kind, source_id: row.source_id },
  );
}

function makeClock(startMs = Date.parse("2026-12-22T01:00:00.000Z")): () => number {
  let current = startMs;
  return () => {
    current += 1000;
    return current;
  };
}

describe("G1 migration 0007 upgrade and rollback", () => {
  it("applies 0007 cleanly onto a 0006 DB without touching existing data and supports rollback", async () => {
    const opened = await openFreshAppDb("0006_sync_read_indexes.sql");
    try {
      const { db } = opened;
      await seedProject(db, "proj-existing");

      await applySqlFile(db, "0007_loop_lessons.sql");

      const project = await db
        .prepare("SELECT id, name FROM projects WHERE id = ?")
        .bind("proj-existing")
        .first<{ id: string; name: string }>();
      expect(project).toEqual({ id: "proj-existing", name: "Project proj-existing" });

      const { results: tables } = await db
        .prepare(
          `SELECT name FROM sqlite_master
             WHERE type = 'table' AND name IN (
               'memories_and_rules',
               'lesson_sources',
               'lesson_claim_selections',
               'lesson_references',
               'lesson_outcomes',
               'lesson_check_pending'
             )
             ORDER BY name`,
        )
        .all<{ name: string }>();

      expect(tables.map((t) => t.name)).toEqual([
        "lesson_check_pending",
        "lesson_claim_selections",
        "lesson_outcomes",
        "lesson_references",
        "lesson_sources",
        "memories_and_rules",
      ]);

      // DB-level invariants: is_active defaults to 0 and cannot diverge from status.
      const now = "2026-12-22T01:00:00.000Z";
      await db
        .prepare(
          `INSERT INTO memories_and_rules (id, scope_type, scope_id, title, content_md, source_type, created_at, updated_at)
             VALUES ('raw-1', 'project', 'proj-existing', 't', 'c', 'verification', ?, ?)`,
        )
        .bind(now, now)
        .run();
      const rawRow = await getLessonForAdmin(db, {
        lesson_id: "raw-1",
        access: "admin_internal",
      });
      expect(rawRow?.status).toBe("draft");
      expect(rawRow?.is_active).toBe(0);

      await expect(
        db
          .prepare(
            `INSERT INTO memories_and_rules (
                 id, scope_type, scope_id, title, content_md, status, is_active, source_type, created_at, updated_at
               ) VALUES ('bad-active', 'project', 'proj-existing', 't', 'c', 'draft', 1, 'review', ?, ?)`,
          )
          .bind(now, now)
          .run(),
      ).rejects.toThrow();

      await expect(
        db
          .prepare(
            `INSERT INTO memories_and_rules (
                 id, scope_type, scope_id, title, content_md, status, is_active, source_type, created_at, updated_at
               ) VALUES ('bad-source', 'project', 'proj-existing', 't', 'c', 'draft', 0, 'ai_self_eval', ?, ?)`,
          )
          .bind(now, now)
          .run(),
      ).rejects.toThrow();

      // DB-level invariant (義務6): consultation_read without conversation_id or read_event_id is rejected by CHECK.
      await expect(
        db
          .prepare(
            `INSERT INTO lesson_references (
                 id, lesson_id, lesson_revision, reference_kind,
                 reader_type, reader_id, referenced_at, created_at
               ) VALUES ('bad-consult-ref', 'raw-1', 1, 'consultation_read', 'ai_member', 'mem-1', ?, ?)`,
          )
          .bind(now, now)
          .run(),
      ).rejects.toThrow();

      // Reverse rollback drops only the 6 new tables and keeps existing data intact.
      await db.batch([
        db.prepare("DROP TABLE IF EXISTS lesson_check_pending"),
        db.prepare("DROP TABLE IF EXISTS lesson_outcomes"),
        db.prepare("DROP TABLE IF EXISTS lesson_references"),
        db.prepare("DROP TABLE IF EXISTS lesson_claim_selections"),
        db.prepare("DROP TABLE IF EXISTS lesson_sources"),
        db.prepare("DROP TABLE IF EXISTS memories_and_rules"),
      ]);

      const afterRollback = await db
        .prepare("SELECT id FROM projects WHERE id = ?")
        .bind("proj-existing")
        .first<{ id: string }>();
      expect(afterRollback).toEqual({ id: "proj-existing" });
    } finally {
      await opened.dispose();
    }
  }, 60_000);
});

describe("G1 lessons data layer on empty DB migrated through 0007", () => {
  let db: D1Database;
  let dispose: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const opened = await openFreshAppDb();
    db = opened.db;
    dispose = opened.dispose;
  }, 120_000);

  afterAll(async () => {
    await dispose?.();
  });

  beforeEach(async () => {
    await db.batch([
      db.prepare("DELETE FROM lesson_check_pending"),
      db.prepare("DELETE FROM lesson_outcomes"),
      db.prepare("DELETE FROM lesson_references"),
      db.prepare("DELETE FROM lesson_claim_selections"),
      db.prepare("DELETE FROM lesson_sources"),
      db.prepare(
        "UPDATE memories_and_rules SET status = 'draft', is_active = 0, revised_from_id = NULL, replaced_by_id = NULL",
      ),
      db.prepare("DELETE FROM memories_and_rules"),
      db.prepare("UPDATE ai_jobs SET baton_source_job_id = NULL, result_message_id = NULL"),
      db.prepare("DELETE FROM ai_jobs"),
      db.prepare("DELETE FROM messages"),
      db.prepare("UPDATE conversations SET parent_conversation_id = NULL"),
      db.prepare("DELETE FROM conversations"),
      db.prepare("UPDATE documents SET base_document_id = NULL"),
      db.prepare("DELETE FROM documents"),
      db.prepare("DELETE FROM project_members"),
      db.prepare("DELETE FROM ai_members"),
      // migration 0032 が ai_provider_models へ登録行を持つため、親より先に消す
      db.prepare("DELETE FROM ai_provider_models"),
      db.prepare("DELETE FROM ai_providers"),
      db.prepare("DELETE FROM projects"),
    ]);
  });

  async function setupDb(): Promise<D1Database> {
    return db;
  }

  // 義務1・義務8：下書き作成の種別・分類制約（memory/rule のみ、glossary 拒否）と無根拠承認の拒否
  it("creates drafts with status=draft, is_active=0, rejects invalid source_type/glossary category (obligations 1 & 8)", async () => {
    const db = await setupDb();
    await seedProject(db, "proj-1");
    await seedMemberAndAssignment(db, { memberId: "mem-1", projectId: "proj-1" });
    const now = makeClock();

    for (const sourceType of ["user_correction", "verification", "review"] as const) {
      const created = await createLessonDraft(
        db,
        {
          scope_id: "proj-1",
          title: `Lesson ${sourceType}`,
          content_md: "## 状況\n...",
          source_type: sourceType,
          proposed_by_member_id: "mem-1",
        },
        { now },
      );
      expect(created.status).toBe("draft");
      expect(created.is_active).toBe(0);
      expect(created.category).toBe("memory");
      expect(created.scope_type).toBe("project");
      expect(created.source_type).toBe(sourceType);
      expect(created.revision).toBe(1);

      // 義務1回帰：根拠0件の下書きは承認拒否される（旧テストの無根拠承認正常例を反例側へ変更）
      await expect(
        approveLesson(
          db,
          created.id,
          {
            expected_sources: await displaySources(db, created.id),
            approved_by: "kiyoshi",
            approval_ref: "msg-app-0",
            expected_revision: 1,
          },
          { now },
        ),
      ).rejects.toMatchObject({
        code: "validation_error",
        reason: "sources_required_for_approval",
      });
    }

    // 義務8：明示時のみ rule を受理し、glossary は拒否する
    const ruleDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        category: "rule",
        title: "Explicit rule",
        content_md: "rule body",
        source_type: "user_correction",
        proposed_by_member_id: "mem-1",
      },
      { now },
    );
    expect(ruleDraft.category).toBe("rule");

    await expect(
      createLessonDraft(
        db,
        {
          scope_id: "proj-1",
          category: "glossary" as never,
          title: "Glossary is not a lesson",
          content_md: "term",
          source_type: "review",
          proposed_by_member_id: "mem-1",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "invalid_category" });

    await expect(
      createLessonDraft(
        db,
        {
          scope_id: "proj-1",
          title: "No valid source",
          content_md: "body",
          source_type: "ai_self_eval" as never,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "invalid_source_type" });

    await expect(
      createLessonDraft(
        db,
        {
          scope_id: "proj-1",
          title: "Missing source_type",
          content_md: "body",
          source_type: undefined as never,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "invalid_source_type" });

    await expect(
      createLessonDraft(
        db,
        {
          scope_id: "proj-missing",
          title: "Unknown project",
          content_md: "body",
          source_type: "review",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "not_found", reason: "project_not_found" });

    await expect(
      createLessonDraft(
        db,
        {
          scope_type: "global",
          scope_id: "proj-1",
          title: "Global not allowed in v1",
          content_md: "body",
          source_type: "review",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "project_scope_required_in_v1" });
  });

  // 義務1回帰：根拠実在・帰属・現行版・後継・提案者・承認証跡・表示版・承認後根拠追加禁止
  it("enforces approval binding to proposer, approval_ref, expected_revision, all verified sources, and blocks post-approval addLessonSource (obligation 1)", async () => {
    const db = await setupDb();
    await seedProject(db, "proj-1");
    await seedProject(db, "proj-2");
    await seedMemberAndAssignment(db, { memberId: "mem-1", projectId: "proj-1" });
    await seedDocument(db, { id: "doc-1", projectId: "proj-1", revision: 1 });
    await seedDocument(db, { id: "doc-other", projectId: "proj-2", revision: 1 });
    await seedDocument(db, {
      id: "doc-arch",
      projectId: "proj-1",
      revision: 1,
      docStatus: "archived",
    });
    await seedDocument(db, {
      id: "doc-old",
      projectId: "proj-1",
      revision: 1,
      docStatus: "canonical",
    });
    await seedDocument(db, {
      id: "doc-succ",
      projectId: "proj-1",
      revision: 1,
      docStatus: "canonical",
      baseDocumentId: "doc-old",
    });
    await seedJob(db, { jobId: "job-1", projectId: "proj-1", memberId: "mem-1" });
    await seedJob(db, { jobId: "job-other", projectId: "proj-2", memberId: "mem-1" });
    await seedConversationAndMessage(db, {
      conversationId: "conv-1",
      messageId: "msg-1",
      projectId: "proj-1",
    });
    await seedConversationAndMessage(db, {
      conversationId: "conv-other",
      messageId: "msg-other",
      projectId: "proj-2",
    });
    const now = makeClock();

    // 1. 提案者なし候補は承認拒否（義務1・仮置き①）
    const noProposer = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "No proposer",
        content_md: "body",
        source_type: "review",
        sources: [{ source_kind: "job", source_id: "job-1" }],
      },
      { now },
    );
    await expect(
      approveLesson(
        db,
        noProposer.id,
        {
          expected_sources: await displaySources(db, noProposer.id),
          approved_by: "kiyoshi",
          approval_ref: "ref-1",
          expected_revision: 1,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "proposer_required" });

    // 2. approval_ref / expected_revision 欠落は承認拒否
    const validDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "Valid multi-source",
        content_md: "body",
        source_type: "verification",
        proposed_by_member_id: "mem-1",
        sources: [
          { source_kind: "document", source_id: "doc-1", source_revision: 1 },
          { source_kind: "job", source_id: "job-1" },
          { source_kind: "message", source_id: "msg-1" },
        ],
      },
      { now },
    );
    await expect(
      approveLesson(
        db,
        validDraft.id,
        {
          expected_sources: await displaySources(db, validDraft.id),
          approved_by: "kiyoshi",
          approval_ref: "  ",
          expected_revision: 1,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "approval_ref_required" });
    await expect(
      approveLesson(
        db,
        validDraft.id,
        {
          expected_sources: await displaySources(db, validDraft.id),
          approved_by: "kiyoshi",
          approval_ref: "ref-1",
          expected_revision: undefined as never,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "expected_revision_required" });

    // 3. 実在しない根拠 / 他プロジェクト根拠 / NULL版 / archived / 後継ありはすべて承認拒否＆行不変
    await seedJob(db, { jobId: "job-no-project", projectId: null, memberId: "mem-1" });
    await seedConversationAndMessage(db, {
      conversationId: "conv-for-job-no-project",
      messageId: "msg-no-project",
      projectId: null,
    });
    await db.prepare("UPDATE messages SET project_id = NULL WHERE id = 'msg-1'").run();
    const badSourceCases: Array<{
      name: string;
      source: {
        source_kind: "document" | "job" | "message";
        source_id: string;
        source_revision?: number | null;
      };
      expectedReason: string;
    }> = [
      {
        name: "job without attribution",
        source: { source_kind: "job", source_id: "job-no-project" },
        expectedReason: "source_project_mismatch",
      },
      {
        name: "message without attribution",
        source: { source_kind: "message", source_id: "msg-no-project" },
        expectedReason: "source_project_mismatch",
      },
      {
        name: "missing document",
        source: { source_kind: "document", source_id: "doc-missing", source_revision: 1 },
        expectedReason: "source_not_found",
      },
      {
        name: "document with null source_revision",
        source: { source_kind: "document", source_id: "doc-1", source_revision: null },
        expectedReason: "document_source_revision_required",
      },
      {
        name: "document from another project",
        source: { source_kind: "document", source_id: "doc-other", source_revision: 1 },
        expectedReason: "source_project_mismatch",
      },
      {
        name: "archived document",
        source: { source_kind: "document", source_id: "doc-arch", source_revision: 1 },
        expectedReason: "source_archived",
      },
      {
        name: "superseded document with canonical successor",
        source: { source_kind: "document", source_id: "doc-old", source_revision: 1 },
        expectedReason: "source_superseded",
      },
      {
        name: "drifted document revision",
        source: { source_kind: "document", source_id: "doc-1", source_revision: 99 },
        expectedReason: "source_revision_drifted",
      },
      {
        name: "missing job",
        source: { source_kind: "job", source_id: "job-missing" },
        expectedReason: "source_not_found",
      },
      {
        name: "job from another project",
        source: { source_kind: "job", source_id: "job-other" },
        expectedReason: "source_project_mismatch",
      },
      {
        name: "missing message",
        source: { source_kind: "message", source_id: "msg-missing" },
        expectedReason: "source_not_found",
      },
      {
        name: "message from another project",
        source: { source_kind: "message", source_id: "msg-other" },
        expectedReason: "source_project_mismatch",
      },
    ];

    for (const tc of badSourceCases) {
      const d = await createLessonDraft(
        db,
        {
          scope_id: "proj-1",
          title: `Bad: ${tc.name}`,
          content_md: "body",
          source_type: "review",
          proposed_by_member_id: "mem-1",
          sources: [tc.source],
        },
        { now },
      );
      await expect(
        approveLesson(
          db,
          d.id,
          {
            expected_sources: await displaySources(db, d.id),
            approved_by: "kiyoshi",
            approval_ref: "ref-bad",
            expected_revision: 1,
          },
          { now },
        ),
      ).rejects.toMatchObject({ reason: tc.expectedReason });
      const unchanged = await getLessonForAdmin(db, {
        lesson_id: d.id,
        access: "admin_internal",
      });
      expect(unchanged?.status).toBe("draft");
      expect(unchanged?.is_active).toBe(0);
    }

    // 4. 2件の登録根拠のうち1件だけ expected_sources に渡しても全件検証される
    await seedDocument(db, { id: "doc-second", projectId: "proj-1", revision: 2 });
    const twoDocDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "Two docs",
        content_md: "body",
        source_type: "review",
        proposed_by_member_id: "mem-1",
        sources: [
          { source_kind: "document", source_id: "doc-1", source_revision: 1 },
          { source_kind: "document", source_id: "doc-second", source_revision: 1 }, // drifted (doc is rev 2)
        ],
      },
      { now },
    );
    await expect(
      approveLesson(
        db,
        twoDocDraft.id,
        {
          expected_sources: [{ source_kind: "document", source_id: "doc-1", source_revision: 1 }],
          approved_by: "kiyoshi",
          approval_ref: "ref-partial",
          expected_revision: 1,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "incomplete_expected_sources" });
    // 表示集合をすべて指定しても全件検証で doc-second の版ずれを検知する
    await expect(
      approveLesson(
        db,
        twoDocDraft.id,
        {
          expected_sources: await displaySources(db, twoDocDraft.id),
          approved_by: "kiyoshi",
          approval_ref: "ref-omit",
          expected_revision: 1,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "source_revision_drifted" });

    // R2: document/job/message を同一表示に固定。受理後ではなく表示と承認の間に根拠が増える例。
    const displayed = await displaySources(db, validDraft.id);
    await addLessonSource(
      db,
      validDraft.id,
      { source_kind: "document", source_id: "doc-second", source_revision: 2 },
      { now },
    );
    const full = await displaySources(db, validDraft.id);
    const before = await getLessonForAdmin(db, {
      lesson_id: validDraft.id,
      access: "admin_internal",
    });
    for (const invalid of [
      displayed,
      full.filter((x) => x.source_kind !== "job"),
      full.filter((x) => x.source_kind !== "message"),
      [...full, { source_kind: "job" as const, source_id: "not-displayed" }],
      [...full, full[0]!],
      undefined as never,
    ]) {
      await expect(
        approveLesson(
          db,
          validDraft.id,
          {
            approved_by: "kiyoshi",
            approval_ref: "old-screen",
            expected_revision: 1,
            expected_sources: invalid,
          },
          { now },
        ),
      ).rejects.toBeInstanceOf(lessonsModule.LessonDataError);
      expect(
        await getLessonForAdmin(db, { lesson_id: validDraft.id, access: "admin_internal" }),
      ).toEqual(before);
      expect(await displaySources(db, validDraft.id)).toEqual(full);
    }

    // 5. 全根拠が揃えば承認成功。承認後の addLessonSource は拒否される（義務1）
    const { lesson: approved } = await approveLesson(
      db,
      validDraft.id,
      {
        expected_sources: full,
        approved_by: "kiyoshi",
        approval_ref: "ref-ok",
        expected_revision: 1,
      },
      { now },
    );
    expect(approved.status).toBe("approved");
    expect(approved.is_active).toBe(1);

    await expect(
      addLessonSource(
        db,
        approved.id,
        { source_kind: "document", source_id: "doc-second", source_revision: 2 },
        { now },
      ),
    ).rejects.toMatchObject({ code: "invalid_transition", reason: "add_source_requires_draft" });
    expect(await listLessonSources(db, approved.id)).toHaveLength(4);

    // 6. 義務1回帰（確定書込み時検証）：事前検証を通過した直後に文書版が更新されても、
    // 承認 UPDATE の WHERE 条件が不一致を検知して更新せず拒否する
    const raceDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "Commit-time source drift race",
        content_md: "body",
        source_type: "verification",
        proposed_by_member_id: "mem-1",
        sources: [{ source_kind: "document", source_id: "doc-1", source_revision: 1 }],
      },
      { now },
    );
    let injectedDocDrift = false;
    const raceDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!injectedDocDrift && sql.includes("UPDATE memories_and_rules")) {
              return new Proxy(stmt, {
                get(sTarget, sProp, sReceiver) {
                  if (sProp === "bind") {
                    return (...args: unknown[]) => {
                      const bound = sTarget.bind(...args);
                      return new Proxy(bound, {
                        get(bTarget, bProp, bReceiver) {
                          if (bProp === "first") {
                            return async () => {
                              injectedDocDrift = true;
                              await target
                                .prepare("UPDATE documents SET revision = 2 WHERE id = 'doc-1'")
                                .run();
                              return bTarget.first();
                            };
                          }
                          const val = Reflect.get(bTarget, bProp, bReceiver);
                          return typeof val === "function" ? val.bind(bTarget) : val;
                        },
                      });
                    };
                  }
                  const val = Reflect.get(sTarget, sProp, sReceiver);
                  return typeof val === "function" ? val.bind(sTarget) : val;
                },
              });
            }
            return stmt;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    await expect(
      approveLesson(
        raceDb,
        raceDraft.id,
        {
          expected_sources: [{ source_kind: "document", source_id: "doc-1", source_revision: 1 }],
          approved_by: "kiyoshi",
          approval_ref: "ref-race",
          expected_revision: 1,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "concurrent_state_change" });
    expect(injectedDocDrift).toBe(true);
    const raceAfter = await getLessonForAdmin(db, {
      lesson_id: raceDraft.id,
      access: "admin_internal",
    });
    expect(raceAfter?.status).toBe("draft");
    expect(raceAfter?.is_active).toBe(0);
  }, 30_000);

  it("enforces allowed transitions, is_active derivation, and blocks direct re-adoption", async () => {
    const db = await setupDb();
    await seedProject(db, "proj-1");
    await seedMemberAndAssignment(db, { memberId: "mem-1", projectId: "proj-1" });
    await seedJob(db, { jobId: "job-1", projectId: "proj-1", memberId: "mem-1" });
    const now = makeClock();

    // 義務1対応：正常承認には提案者＋実在根拠＋approval_ref＋expected_revision を結合する
    const d1 = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "L1",
        content_md: "body",
        source_type: "user_correction",
        proposed_by_member_id: "mem-1",
        sources: [{ source_kind: "job", source_id: "job-1" }],
      },
      { now },
    );
    await expect(
      approveLesson(
        db,
        d1.id,
        {
          expected_sources: await displaySources(db, d1.id),
          approved_by: "   ",
          approval_ref: "msg-approve-1",
          expected_revision: 1,
        },
        { now },
      ),
    ).rejects.toMatchObject({
      code: "validation_error",
      reason: "approved_by_required",
    });

    await expect(deactivateLesson(db, d1.id, { now })).rejects.toMatchObject({
      code: "invalid_transition",
      reason: "draft_to_inactive_not_allowed",
    });

    const { lesson: a1 } = await approveLesson(
      db,
      d1.id,
      {
        expected_sources: await displaySources(db, d1.id),
        approved_by: "kiyoshi",
        approval_ref: "msg-approve-1",
        expected_revision: 1,
      },
      { now },
    );
    expect(a1.status).toBe("approved");
    expect(a1.is_active).toBe(1);
    expect(a1.approved_by).toBe("kiyoshi");
    expect(a1.approved_at).not.toBeNull();
    expect(a1.approval_ref).toBe("msg-approve-1");

    await expect(rejectLesson(db, a1.id, { now })).rejects.toMatchObject({
      code: "invalid_transition",
      reason: "approved_to_rejected_not_allowed",
    });

    const inactive1 = await deactivateLesson(db, a1.id, { now });
    expect(inactive1.status).toBe("inactive");
    expect(inactive1.is_active).toBe(0);
    expect(inactive1.approved_by).toBe("kiyoshi");

    await expect(
      approveLesson(
        db,
        inactive1.id,
        {
          expected_sources: await displaySources(db, inactive1.id),
          approved_by: "kiyoshi",
          approval_ref: "msg-re",
          expected_revision: 1,
        },
        { now },
      ),
    ).rejects.toMatchObject({
      code: "invalid_transition",
      reason: "inactive_to_approved_not_allowed",
    });

    // Re-adoption requires creating a new draft and approving it.
    const readoptDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "L1 re-adopted",
        content_md: "updated body",
        source_type: "user_correction",
        proposed_by_member_id: "mem-1",
        sources: [{ source_kind: "job", source_id: "job-1" }],
      },
      { now },
    );
    const { lesson: readopted } = await approveLesson(
      db,
      readoptDraft.id,
      {
        expected_sources: await displaySources(db, readoptDraft.id),
        approved_by: "kiyoshi",
        approval_ref: "msg-readopt",
        expected_revision: 1,
      },
      { now },
    );
    expect(readopted.status).toBe("approved");
    expect(readopted.is_active).toBe(1);

    // draft -> rejected (cannot return directly to approved)
    const d2 = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "L2",
        content_md: "body",
        source_type: "review",
        proposed_by_member_id: "mem-1",
        sources: [{ source_kind: "job", source_id: "job-1" }],
      },
      { now },
    );
    const r2 = await rejectLesson(db, d2.id, { now });
    expect(r2.status).toBe("rejected");
    expect(r2.is_active).toBe(0);

    await expect(
      approveLesson(
        db,
        r2.id,
        {
          expected_sources: await displaySources(db, r2.id),
          approved_by: "kiyoshi",
          approval_ref: "msg-r2",
          expected_revision: 1,
        },
        { now },
      ),
    ).rejects.toMatchObject({
      code: "invalid_transition",
      reason: "rejected_to_approved_not_allowed",
    });
  });

  // 義務3回帰：supersedeLesson 非公開・明示 supersede_lesson_id の祖先一致検査・承認＋置換 batch の原子性
  it("handles draft/approved revisions, hides standalone supersedeLesson, enforces ancestor match and atomic rollback (obligation 3)", async () => {
    // 義務3: supersedeLesson は公開 API（index.ts）から外れていること
    expect("supersedeLesson" in lessonsModule).toBe(false);

    const db = await setupDb();
    await seedProject(db, "proj-1");
    await seedProject(db, "proj-2");
    await seedMemberAndAssignment(db, { memberId: "mem-1", projectId: "proj-1" });
    await seedMemberAndAssignment(db, { memberId: "mem-2", projectId: "proj-2" });
    await seedJob(db, { jobId: "job-1", projectId: "proj-1", memberId: "mem-1" });
    await seedJob(db, { jobId: "job-2", projectId: "proj-2", memberId: "mem-2" });
    const now = makeClock();

    // Case A: Revising a draft immediately supersedes old draft so stale screen cannot approve it.
    const draft1 = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "Draft v1",
        content_md: "v1",
        source_type: "review",
        proposed_by_member_id: "mem-1",
        sources: [{ source_kind: "job", source_id: "job-1" }],
      },
      { now },
    );
    const { original: oldDraft1, successor: draft2 } = await reviseLesson(
      db,
      draft1.id,
      { title: "Draft v2", content_md: "v2" },
      { now },
    );
    expect(oldDraft1.status).toBe("superseded");
    expect(oldDraft1.is_active).toBe(0);
    expect(oldDraft1.replaced_by_id).toBe(draft2.id);
    expect(draft2.status).toBe("draft");
    expect(draft2.revised_from_id).toBe(draft1.id);

    await expect(
      approveLesson(
        db,
        oldDraft1.id,
        {
          expected_sources: await displaySources(db, oldDraft1.id),
          approved_by: "kiyoshi",
          approval_ref: "ref-stale",
          expected_revision: 1,
        },
        { now },
      ),
    ).rejects.toMatchObject({
      code: "invalid_transition",
      reason: "superseded_to_approved_not_allowed",
    });

    const { lesson: approved2, superseded: noneSuperseded } = await approveLesson(
      db,
      draft2.id,
      {
        expected_sources: await displaySources(db, draft2.id),
        approved_by: "kiyoshi",
        approval_ref: "ref-2",
        expected_revision: 1,
      },
      { now },
    );
    expect(approved2.status).toBe("approved");
    expect(approved2.is_active).toBe(1);
    expect(noneSuperseded).toBeNull();

    // 同一プロジェクト内の無関係な別教訓（approved）を用意
    const unrelatedDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "Unrelated approved lesson",
        content_md: "other rule",
        source_type: "review",
        proposed_by_member_id: "mem-1",
        sources: [{ source_kind: "job", source_id: "job-1" }],
      },
      { now },
    );
    const { lesson: unrelatedApproved } = await approveLesson(
      db,
      unrelatedDraft.id,
      {
        expected_sources: await displaySources(db, unrelatedDraft.id),
        approved_by: "kiyoshi",
        approval_ref: "ref-unrel",
        expected_revision: 1,
      },
      { now },
    );

    // Case B: Chained revision from approved2 -> draft3 -> draft4
    const { original: stillApproved2, successor: draft3 } = await reviseLesson(
      db,
      approved2.id,
      { title: "Draft v3", content_md: "v3" },
      { now },
    );
    expect(stillApproved2.status).toBe("approved");

    const { original: supersededDraft3, successor: draft4 } = await reviseLesson(
      db,
      draft3.id,
      { title: "Draft v4", content_md: "v4" },
      { now },
    );
    expect(supersededDraft3.status).toBe("superseded");
    expect(supersededDraft3.replaced_by_id).toBe(draft4.id);

    // 義務3回帰：明示 supersede_lesson_id に祖先でない別教訓を指定すると拒否され双方不変
    await expect(
      approveLesson(
        db,
        draft4.id,
        {
          expected_sources: await displaySources(db, draft4.id),
          approved_by: "kiyoshi",
          approval_ref: "ref-wrong-super",
          expected_revision: 1,
          supersede_lesson_id: unrelatedApproved.id,
        },
        { now },
      ),
    ).rejects.toMatchObject({
      code: "invalid_replacement",
      reason: "supersede_target_not_revised_ancestor",
    });
    expect(
      (await getLessonForAdmin(db, { lesson_id: draft4.id, access: "admin_internal" }))?.status,
    ).toBe("draft");
    expect(
      (await getLessonForAdmin(db, { lesson_id: unrelatedApproved.id, access: "admin_internal" }))
        ?.status,
    ).toBe("approved");
    expect(
      (await getLessonForAdmin(db, { lesson_id: approved2.id, access: "admin_internal" }))?.status,
    ).toBe("approved");

    // 義務3回帰A：batch 実行直前に後継側が別経路で既に approved になっていた場合、
    // 第1文が 0 件更新のため第2文（changes() = 1 条件）も効かず、旧版 approved2 を誤って置換しない
    let injectedAlreadyApproved = false;
    const preApprovedBatchDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!injectedAlreadyApproved && statements.length >= 2) {
              injectedAlreadyApproved = true;
              await target
                .prepare(
                  `UPDATE memories_and_rules
                   SET status = 'approved', is_active = 1,
                       approved_by = 'other', approved_at = '2026-12-22T01:05:00.000Z',
                       approval_ref = 'ref-other-path'
                   WHERE id = ?`,
                )
                .bind(draft4.id)
                .run();
            }
            return target.batch(statements);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    await expect(
      approveLesson(
        preApprovedBatchDb,
        draft4.id,
        {
          expected_sources: await displaySources(db, draft4.id),
          approved_by: "kiyoshi",
          approval_ref: "ref-race-already-approved",
          expected_revision: 1,
          supersede_lesson_id: approved2.id,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "concurrent_state_change" });
    expect(injectedAlreadyApproved).toBe(true);
    // 旧版 approved2 は一切置換されていないこと
    const approved2Unchanged = await getLessonForAdmin(db, {
      lesson_id: approved2.id,
      access: "admin_internal",
    });
    expect(approved2Unchanged?.status).toBe("approved");
    expect(approved2Unchanged?.replaced_by_id).toBeNull();
    // テスト用に draft4 を draft へ戻す
    await db
      .prepare(
        `UPDATE memories_and_rules
         SET status = 'draft', is_active = 0,
             approved_by = NULL, approved_at = NULL, approval_ref = NULL
         WHERE id = ?`,
      )
      .bind(draft4.id)
      .run();

    // 義務3回帰B：片方だけ効いた場合（第1文が承認成功し、第2文が0件更新となった場合）でも
    // 第3文のロールバック安全弁で batch 全体が巻き戻り、双方の行が不変であること
    const partialGuardDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (statements.length === 4) {
              const [s0, , s2, s3] = statements;
              if (s0 && s2 && s3) {
                // 第2文を強制的に 0 件更新に差し替え、第1文成功＋第2文不発の片方適用状態を再現する
                const patched = [
                  s0,
                  target.prepare("UPDATE memories_and_rules SET status = 'superseded' WHERE 1 = 0"),
                  s2,
                  s3,
                ];
                return target.batch(patched);
              }
            }
            return target.batch(statements);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    await expect(
      approveLesson(
        partialGuardDb,
        draft4.id,
        {
          expected_sources: await displaySources(db, draft4.id),
          approved_by: "kiyoshi",
          approval_ref: "ref-rollback",
          expected_revision: 1,
          supersede_lesson_id: approved2.id,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "concurrent_state_change" });

    const draft4AfterFail = await getLessonForAdmin(db, {
      lesson_id: draft4.id,
      access: "admin_internal",
    });
    const approved2AfterFail = await getLessonForAdmin(db, {
      lesson_id: approved2.id,
      access: "admin_internal",
    });
    expect(draft4AfterFail?.status).toBe("draft");
    expect(draft4AfterFail?.is_active).toBe(0);
    expect(draft4AfterFail?.approved_by).toBeNull();
    expect(approved2AfterFail?.status).toBe("approved");
    expect(approved2AfterFail?.is_active).toBe(1);
    expect(approved2AfterFail?.replaced_by_id).toBeNull();

    // 正常：改稿祖先と一致する明示 supersede_lesson_id なら承認と同時置換が一体で確定する
    const { lesson: approved4, superseded: supersededApproved2 } = await approveLesson(
      db,
      draft4.id,
      {
        expected_sources: await displaySources(db, draft4.id),
        approved_by: "kiyoshi",
        approval_ref: "ref-4",
        expected_revision: 1,
        supersede_lesson_id: approved2.id,
      },
      { now },
    );
    expect(approved4.status).toBe("approved");
    expect(approved4.is_active).toBe(1);
    expect(supersededApproved2?.id).toBe(approved2.id);
    expect(supersededApproved2?.status).toBe("superseded");
    expect(supersededApproved2?.is_active).toBe(0);
    expect(supersededApproved2?.replaced_by_id).toBe(approved4.id);

    // 置換検証（欠落・自己参照・他プロジェクト・循環・状態不整合）
    const otherProj = await createLessonDraft(
      db,
      {
        scope_id: "proj-2",
        title: "Other",
        content_md: "O",
        source_type: "review",
        proposed_by_member_id: "mem-2",
        sources: [{ source_kind: "job", source_id: "job-2" }],
      },
      { now },
    );
    await expect(validateLessonReplacement(db, approved4, "")).rejects.toMatchObject({
      code: "invalid_replacement",
      reason: "target_missing",
    });
    await expect(validateLessonReplacement(db, approved4, "does-not-exist")).rejects.toMatchObject({
      code: "invalid_replacement",
      reason: "target_missing",
    });
    await expect(validateLessonReplacement(db, approved4, approved4.id)).rejects.toMatchObject({
      code: "invalid_replacement",
      reason: "self_reference",
    });
    await expect(validateLessonReplacement(db, approved4, otherProj.id)).rejects.toMatchObject({
      code: "invalid_replacement",
      reason: "scope_mismatch",
    });
    // Cycle check: approved2 -> approved4, so attempting approved4 -> approved2 creates a cycle
    await expect(validateLessonReplacement(db, approved4, approved2.id)).rejects.toMatchObject({
      code: "invalid_replacement",
      reason: "cycle",
    });
    // Approved lesson cannot be superseded by unapproved draft unless targetPendingApproval=true
    const unapprovedDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "D",
        content_md: "D",
        source_type: "review",
        proposed_by_member_id: "mem-1",
        sources: [{ source_kind: "job", source_id: "job-1" }],
      },
      { now },
    );
    await expect(
      validateLessonReplacement(db, approved4, unapprovedDraft.id),
    ).rejects.toMatchObject({
      code: "invalid_replacement",
      reason: "invalid_target_status",
    });
  }, 30_000);

  // 義務4回帰：未登録根拠の pending 拒否、再確認・印付与なしの resolve 拒否、source_revision 代用禁止、解除時の未処理0件検査
  it("enforces source registration, recheck + needs_check flag before resolving pending, and strict last_checked_revision for clearing (obligation 4)", async () => {
    const db = await setupDb();
    await seedProject(db, "proj-1");
    await seedMemberAndAssignment(db, { memberId: "mem-1", projectId: "proj-1" });
    await seedDocument(db, { id: "doc-1", projectId: "proj-1", revision: 1 });
    await seedDocument(db, { id: "doc-unregistered", projectId: "proj-1", revision: 1 });
    const now = makeClock();

    const draft = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "Doc-backed",
        content_md: "rule",
        source_type: "verification",
        proposed_by_member_id: "mem-1",
      },
      { now },
    );
    const src = await addLessonSource(
      db,
      draft.id,
      { source_kind: "document", source_id: "doc-1", source_revision: 1 },
      { now },
    );
    expect(src.source_revision).toBe(1);
    expect(src.last_checked_revision).toBeNull();

    // Admin reverse lookup by source
    const foundByDoc = await findLessonsBySourceForAdmin(db, {
      source_kind: "document",
      source_id: "doc-1",
      access: "admin_internal",
    });
    expect(foundByDoc.map((l) => l.id)).toEqual([draft.id]);

    const { lesson: approved } = await approveLesson(
      db,
      draft.id,
      {
        expected_sources: [{ source_kind: "document", source_id: "doc-1", source_revision: 1 }],
        approved_by: "kiyoshi",
        approval_ref: "ref-doc-1",
        expected_revision: 1,
      },
      { now },
    );

    // 義務4回帰1：登録されていない根拠に対する registerLessonCheckPending は拒否
    await expect(
      registerLessonCheckPending(
        db,
        {
          lesson_id: approved.id,
          source_kind: "document",
          source_id: "doc-unregistered",
          drift_kind: "update",
          observed_revision: 2,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "not_found", reason: "lesson_source_not_found" });

    // 義務4回帰2：last_checked_revision が NULL のまま（source_revision=1 が現行 doc rev=1 と一致していても）
    // clearLessonNeedsCheck は source_revision で代用せず拒否する
    await markLessonNeedsCheck(db, approved.id, "manual check required", { now });
    await expect(clearLessonNeedsCheck(db, approved.id, { now })).rejects.toMatchObject({
      code: "needs_check_not_clearable",
      reason: "recheck_required",
    });

    // Clear needs_check flag via raw update to test resolving pending BEFORE markLessonNeedsCheck
    await db
      .prepare(
        "UPDATE memories_and_rules SET needs_check = 0, needs_check_reason = NULL WHERE id = ?",
      )
      .bind(approved.id)
      .run();

    // Document updates to rev 2 -> register pending drift
    await db.prepare("UPDATE documents SET revision = 2 WHERE id = 'doc-1'").run();
    const pending = await registerLessonCheckPending(
      db,
      {
        lesson_id: approved.id,
        source_kind: "document",
        source_id: "doc-1",
        drift_kind: "update",
        observed_revision: 2,
      },
      { now },
    );
    expect(pending.resolved_at).toBeNull();

    // 義務4回帰3：needs_check の印が未付与の段階では resolveLessonCheckPending を拒否
    await expect(
      resolveLessonCheckPending(db, pending.id, { now, resolution: "still_valid" }),
    ).rejects.toMatchObject({
      code: "needs_check_not_clearable",
      reason: "needs_check_flag_required",
    });

    const flagged = await markLessonNeedsCheck(db, approved.id, "doc-1 updated to rev 2", { now });
    expect(flagged.needs_check).toBe(1);
    expect(flagged.status).toBe("approved");
    expect(flagged.is_active).toBe(1);

    // 義務4回帰4：印があっても再確認記録（last_checked_revision）が無ければ resolve を拒否
    await expect(
      resolveLessonCheckPending(db, pending.id, { now, resolution: "still_valid" }),
    ).rejects.toMatchObject({
      code: "needs_check_not_clearable",
      reason: "recheck_required",
    });

    // R2-3: 同じ現行版でも検知前の再確認は今回の事象を処理した証拠ではない。
    await recordLessonSourceRecheck(
      db,
      {
        lesson_id: approved.id,
        source_kind: "document",
        source_id: "doc-1",
        checked_revision: 2,
        checked_at: new Date(Date.parse(pending.detected_at) - 1).toISOString(),
      },
      { now },
    );
    await expect(
      resolveLessonCheckPending(db, pending.id, { now, resolution: "still_valid" }),
    ).rejects.toMatchObject({ reason: "recheck_predates_detection" });
    expect(
      (await listLessonCheckPending(db, { lesson_id: approved.id }))[0]?.resolved_at,
    ).toBeNull();
    expect(
      (await getLessonForAdmin(db, { lesson_id: approved.id, access: "admin_internal" }))
        ?.needs_check,
    ).toBe(1);

    // 古い版（rev 1）で再確認しても現行（rev 2）と不一致のため resolve 拒否
    await recordLessonSourceRecheck(
      db,
      {
        lesson_id: approved.id,
        source_kind: "document",
        source_id: "doc-1",
        checked_revision: 1,
      },
      { now },
    );
    await expect(
      resolveLessonCheckPending(db, pending.id, { now, resolution: "still_valid" }),
    ).rejects.toMatchObject({
      code: "needs_check_not_clearable",
      reason: "source_revision_mismatch",
    });

    // Cannot clear while pending drift is unresolved
    await expect(clearLessonNeedsCheck(db, approved.id, { now })).rejects.toMatchObject({
      code: "needs_check_not_clearable",
      reason: "unresolved_pending_drift",
    });

    // Re-check at current rev 2 preserves source_revision=1 and sets last_checked_revision=2
    const rechecked = await recordLessonSourceRecheck(
      db,
      {
        lesson_id: approved.id,
        source_kind: "document",
        source_id: "doc-1",
        checked_revision: 2,
      },
      { now },
    );
    expect(rechecked.source_revision).toBe(1);
    expect(rechecked.last_checked_revision).toBe(2);
    expect((await listLessonSources(db, approved.id))[0]?.source_revision).toBe(1);

    await expect(
      resolveLessonCheckPending(db, pending.id, { now, resolution: "unclear" }),
    ).rejects.toMatchObject({ reason: "disposition_unclear" });
    const open = (await listLessonCheckPending(db, { lesson_id: approved.id }))[0]!;
    expect(open.resolution).toBe("unclear");
    expect(open.resolved_at).toBeNull();
    expect(open.disposition_checked_at).toBe(rechecked.last_checked_at);
    await expect(
      resolveLessonCheckPending(db, pending.id, { now, resolution: "superseded" }),
    ).rejects.toMatchObject({ reason: "invalid_superseded_disposition" });
    // Now resolve succeeds and records traceable disposition
    const resolved = await resolveLessonCheckPending(db, pending.id, {
      now,
      resolution: "still_valid",
      resolution_note: "doc-1 版2を再確認",
    });
    expect(resolved.resolution).toBe("still_valid");
    expect(resolved.disposition_checked_at).toBe(rechecked.last_checked_at);
    expect(resolved.resolved_at).not.toBeNull();
    expect(resolved.resolved_checked_revision).toBe(2);
    expect(resolved.resolution_note).toContain("doc-1");
    expect(resolved.resolution_note).toContain("2");
    expect(await listLessonCheckPending(db, { lesson_id: approved.id })).toHaveLength(0);
    expect(
      await listLessonCheckPending(db, { lesson_id: approved.id, unresolved_only: false }),
    ).toHaveLength(1);

    // Now clearing succeeds, status remains approved
    const cleared = await clearLessonNeedsCheck(db, approved.id, { now });
    expect(cleared.needs_check).toBe(0);
    expect(cleared.needs_check_reason).toBeNull();
    expect(cleared.status).toBe("approved");
    expect(cleared.is_active).toBe(1);

    // 義務4回帰5：事前検証の直後に新規の未処理ずれが登録された場合でも、
    // clearLessonNeedsCheck の解除 UPDATE の WHERE（未処理0件）が拒否し needs_check=1 を維持する
    await markLessonNeedsCheck(db, approved.id, "re-flagged before concurrent drift", { now });
    let injectedPending = false;
    const clearRaceDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!injectedPending && sql.includes("SET needs_check = 0")) {
              return new Proxy(stmt, {
                get(sTarget, sProp, sReceiver) {
                  if (sProp === "bind") {
                    return (...args: unknown[]) => {
                      const bound = sTarget.bind(...args);
                      return new Proxy(bound, {
                        get(bTarget, bProp, bReceiver) {
                          if (bProp === "first") {
                            return async () => {
                              injectedPending = true;
                              await registerLessonCheckPending(
                                target,
                                {
                                  lesson_id: approved.id,
                                  source_kind: "document",
                                  source_id: "doc-1",
                                  drift_kind: "update",
                                  observed_revision: 3,
                                },
                                { now },
                              );
                              return bTarget.first();
                            };
                          }
                          const val = Reflect.get(bTarget, bProp, bReceiver);
                          return typeof val === "function" ? val.bind(bTarget) : val;
                        },
                      });
                    };
                  }
                  const val = Reflect.get(sTarget, sProp, sReceiver);
                  return typeof val === "function" ? val.bind(sTarget) : val;
                },
              });
            }
            return stmt;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    await expect(clearLessonNeedsCheck(clearRaceDb, approved.id, { now })).rejects.toMatchObject({
      code: "needs_check_not_clearable",
      reason: "concurrent_drift_detected",
    });
    expect(injectedPending).toBe(true);
    expect(
      (await getLessonForAdmin(db, { lesson_id: approved.id, access: "admin_internal" }))
        ?.needs_check,
    ).toBe(1);
    // Clean up injected pending for subsequent successor test
    await db
      .prepare("DELETE FROM lesson_check_pending WHERE lesson_id = ? AND resolved_at IS NULL")
      .bind(approved.id)
      .run();

    const replacementPending = await registerLessonCheckPending(
      db,
      {
        lesson_id: approved.id,
        source_kind: "document",
        source_id: "doc-1",
        drift_kind: "superseded",
        successor_source_id: "doc-2",
      },
      { now },
    );
    await recordLessonSourceRecheck(
      db,
      { lesson_id: approved.id, source_kind: "document", source_id: "doc-1", checked_revision: 2 },
      { now },
    );
    await expect(
      resolveLessonCheckPending(db, replacementPending.id, { now, resolution: "superseded" }),
    ).rejects.toMatchObject({ reason: "successor_not_found" });
    // If a canonical successor document appears, clearing needs_check is rejected
    await seedDocument(db, {
      id: "doc-2",
      projectId: "proj-1",
      revision: 1,
      docStatus: "canonical",
      baseDocumentId: "doc-1",
    });
    const disposed = await resolveLessonCheckPending(db, replacementPending.id, {
      now,
      resolution: "superseded",
    });
    expect(disposed.resolution).toBe("superseded");
    expect(disposed.resolved_checked_revision).toBe(2);
    expect(disposed.resolution_note).toBeNull();
    expect(disposed.resolved_at).not.toBeNull();
    await markLessonNeedsCheck(db, approved.id, "doc-1 superseded", { now });
    await expect(clearLessonNeedsCheck(db, approved.id, { now })).rejects.toMatchObject({
      code: "needs_check_not_clearable",
      reason: "source_superseded",
    });
  }, 30_000);

  // 義務6・義務7回帰：版一致・project導出・consultation_read イベントID一意性・ai_jobs 正規世代集計・誤適用=実利用
  it("enforces usage revision/project attribution, consultation read_event_id dedup, canonical job generation summary, and misapplied as real usage (obligations 6 & 7)", async () => {
    const db = await setupDb();
    await seedProject(db, "proj-1");
    await seedProject(db, "proj-other");
    await seedMemberAndAssignment(db, { memberId: "mem-1", projectId: "proj-1" });

    // 義務7：ai_jobs の種行を用意してジョブごとの正規世代（attempt_generation）を固定する
    await seedJob(db, {
      jobId: "job-1",
      projectId: "proj-1",
      memberId: "mem-1",
      attemptGeneration: 2,
    });
    await seedJob(db, {
      jobId: "job-2",
      projectId: "proj-1",
      memberId: "mem-1",
      attemptGeneration: 1,
    });
    await seedJob(db, {
      jobId: "job-3",
      projectId: "proj-1",
      memberId: "mem-1",
      attemptGeneration: 1,
    });
    await seedJob(db, {
      jobId: "job-4",
      projectId: "proj-1",
      memberId: "mem-1",
      attemptGeneration: 1,
    });
    await seedJob(db, {
      jobId: "job-5",
      projectId: "proj-1",
      memberId: "mem-1",
      attemptGeneration: 1,
    });
    // job-pending-retry: gen 1 で outcome 記録後、gen 2 に進んだが gen 2 の outcome はまだ無いジョブ
    await seedJob(db, {
      jobId: "job-pending-retry",
      projectId: "proj-1",
      memberId: "mem-1",
      attemptGeneration: 1,
    });
    // job-late: 既に gen 2 が正規世代で outcome 未記録のジョブ
    await seedJob(db, {
      jobId: "job-late",
      projectId: "proj-1",
      memberId: "mem-1",
      attemptGeneration: 2,
    });

    const now = makeClock();

    const draft = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "Usage test",
        content_md: "rule",
        source_type: "verification",
        proposed_by_member_id: "mem-1",
        sources: [{ source_kind: "job", source_id: "job-1" }],
      },
      { now },
    );
    const { lesson } = await approveLesson(
      db,
      draft.id,
      {
        expected_sources: await displaySources(db, draft.id),
        approved_by: "kiyoshi",
        approval_ref: "ref-usage",
        expected_revision: 1,
      },
      { now },
    );

    // 義務6回帰：3種すべてで lesson_revision 不一致（教訓は rev 1 なのに 2 を渡す）を拒否
    await expect(
      recordClaimSelection(
        db,
        {
          lesson_id: lesson.id,
          lesson_revision: 2,
          job_id: "job-1",
          attempt_generation: 2,
          decision: "selected",
          selection_reason: "auto_matched",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "lesson_revision_mismatch" });

    await expect(
      recordLessonReference(
        db,
        {
          lesson_id: lesson.id,
          lesson_revision: 2,
          reference_kind: "auto_presented",
          job_id: "job-1",
          attempt_generation: 2,
          reader_type: "ai_member",
          reader_id: "mem-1",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "lesson_revision_mismatch" });

    await expect(
      recordLessonOutcome(
        db,
        {
          lesson_id: lesson.id,
          lesson_revision: 2,
          job_id: "job-1",
          attempt_generation: 2,
          usage_status: "used",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "lesson_revision_mismatch" });

    // 義務6回帰：lesson_project_id に教訓と異なるプロジェクトを渡すと上書きせず拒否
    await expect(
      recordLessonReference(
        db,
        {
          lesson_id: lesson.id,
          lesson_revision: 1,
          lesson_project_id: "proj-other",
          reference_kind: "auto_presented",
          job_id: "job-1",
          attempt_generation: 2,
          reader_type: "ai_member",
          reader_id: "mem-1",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "lesson_project_id_mismatch" });

    // 義務6回帰：consultation_read は conversation_id と read_event_id が必須
    await expect(
      recordLessonReference(
        db,
        {
          lesson_id: lesson.id,
          lesson_revision: 1,
          reference_kind: "consultation_read",
          conversation_id: "",
          read_event_id: "evt-1",
          reader_type: "ai_member",
          reader_id: "mem-1",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "conversation_id_required" });

    await expect(
      recordLessonReference(
        db,
        {
          lesson_id: lesson.id,
          lesson_revision: 1,
          reference_kind: "consultation_read",
          conversation_id: "conv-main",
          read_event_id: "",
          reader_type: "ai_member",
          reader_id: "mem-1",
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "validation_error", reason: "read_event_id_required" });

    const zero = await getLessonUsageSummary(db, lesson.id);
    for (const [key, value] of Object.entries(zero)) {
      if (key === "lesson_id") expect(value).toBe(lesson.id);
      else if (key === "last_used_at") expect(value).toBeNull();
      else expect(value).toBe(0);
    }
    for (const [job, gen, reason] of [
      ["job-1", 3, "future_generation"],
      ["missing", 1, "job_not_found"],
    ] as const) {
      const key = {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: job,
        attempt_generation: gen,
      };
      const refused = { recorded: false, reason, row: null };
      expect(
        await recordClaimSelection(
          db,
          { ...key, decision: "selected", selection_reason: "test" },
          { now },
        ),
      ).toEqual(refused);
      expect(
        await recordLessonReference(
          db,
          { ...key, reference_kind: "index_opened", reader_type: "user", reader_id: "kiyoshi" },
          { now },
        ),
      ).toEqual(refused);
      expect(
        await recordLessonReference(
          db,
          {
            ...key,
            reference_kind: "consultation_read",
            conversation_id: "conv-main",
            read_event_id: "invalid-" + job,
            reader_type: "user",
            reader_id: "kiyoshi",
          },
          { now },
        ),
      ).toEqual(refused);
      expect(await recordLessonOutcome(db, { ...key, usage_status: "used" }, { now })).toEqual(
        refused,
      );
      expect(await listLessonOutcomes(db, { lesson_id: lesson.id, job_id: job })).toHaveLength(0);
    }

    // Stage 1: claim selection + duplicate + stale generation
    const claim1 = await recordClaimSelection(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-1",
        attempt_generation: 2,
        decision: "excluded",
        selection_reason: "excluded_conflict",
        is_relevant: null,
      },
      { now },
    );
    expect(claim1.recorded).toBe(true);

    const claim1Dup = await recordClaimSelection(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-1",
        attempt_generation: 2,
        decision: "selected",
        selection_reason: "auto_matched",
      },
      { now },
    );
    expect(claim1Dup).toEqual({ recorded: false, reason: "duplicate", row: null });

    const claim1Stale = await recordClaimSelection(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-1",
        attempt_generation: 1,
        decision: "selected",
        selection_reason: "auto_matched",
      },
      { now },
    );
    expect(claim1Stale).toEqual({ recorded: false, reason: "stale_generation", row: null });
    expect(await listClaimSelections(db, { lesson_id: lesson.id, job_id: "job-1" })).toHaveLength(
      1,
    );

    // Stage 2: presentation/reference
    // job-2 gen 1 で auto_presented を記録した後、job-2 が gen 2 にリトライされて再度 auto_presented される
    const refJob2Gen1 = await recordLessonReference(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        reference_kind: "auto_presented",
        job_id: "job-2",
        attempt_generation: 1,
        conversation_id: "conv-1",
        reader_type: "ai_member",
        reader_id: "mem-1",
      },
      { now },
    );
    expect(refJob2Gen1.recorded).toBe(true);
    expect(refJob2Gen1.row?.lesson_project_id).toBe("proj-1");

    // Advance job-2 to canonical generation 2
    await db.prepare("UPDATE ai_jobs SET attempt_generation = 2 WHERE id = 'job-2'").run();

    const refJob2Gen2 = await recordLessonReference(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        reference_kind: "auto_presented",
        job_id: "job-2",
        attempt_generation: 2,
        conversation_id: "conv-1",
        reader_type: "ai_member",
        reader_id: "mem-1",
      },
      { now },
    );
    expect(refJob2Gen2.recorded).toBe(true);

    const refAutoDup = await recordLessonReference(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        reference_kind: "auto_presented",
        job_id: "job-2",
        attempt_generation: 2,
        conversation_id: "conv-1",
        reader_type: "ai_member",
        reader_id: "mem-1",
      },
      { now },
    );
    expect(refAutoDup).toEqual({ recorded: false, reason: "duplicate", row: null });

    const refOpened = await recordLessonReference(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        reference_kind: "index_opened",
        job_id: "job-2",
        attempt_generation: 2,
        conversation_id: "conv-1",
        reader_type: "ai_member",
        reader_id: "mem-1",
      },
      { now },
    );
    expect(refOpened.recorded).toBe(true);

    // 義務6回帰：consultation_read の同一 read_event_id 再送は時刻が変わっても duplicate で初回 referenced_at を維持
    const refConsult = await recordLessonReference(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        reference_kind: "consultation_read",
        conversation_id: "conv-main",
        read_event_id: "read-evt-1",
        reader_type: "ai_member",
        reader_id: "mem-1",
        referenced_at: "2026-12-22T02:00:00.000Z",
      },
      { now },
    );
    expect(refConsult.recorded).toBe(true);
    expect(refConsult.row?.read_event_id).toBe("read-evt-1");

    // Resend same read_event_id WITHOUT referenced_at (clock advances) -> duplicate, original preserved
    const refConsultResend = await recordLessonReference(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        reference_kind: "consultation_read",
        conversation_id: "conv-main",
        read_event_id: "read-evt-1",
        reader_type: "ai_member",
        reader_id: "mem-1",
      },
      { now },
    );
    expect(refConsultResend).toEqual({ recorded: false, reason: "duplicate", row: null });

    // A genuine second read with a new read_event_id is recorded separately
    const refConsultSecond = await recordLessonReference(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        reference_kind: "consultation_read",
        conversation_id: "conv-main",
        read_event_id: "read-evt-2",
        reader_type: "ai_member",
        reader_id: "mem-1",
        referenced_at: "2026-12-22T02:00:30.000Z",
      },
      { now },
    );
    expect(refConsultSecond.recorded).toBe(true);

    const consultRows = await listLessonReferences(db, {
      lesson_id: lesson.id,
      reference_kind: "consultation_read",
    });
    expect(consultRows).toHaveLength(2);
    expect(consultRows[0]?.referenced_at).toBe("2026-12-22T02:00:00.000Z");

    // Stage 3: outcomes
    await expect(
      recordLessonOutcome(
        db,
        {
          lesson_id: lesson.id,
          lesson_revision: 1,
          job_id: "job-1",
          attempt_generation: 2,
          usage_status: "not_used",
          relevance_confirmed: false,
        },
        { now },
      ),
    ).rejects.toMatchObject({
      code: "validation_error",
      reason: "not_used_requires_confirmed_relevance",
    });

    // job-1 (canonical gen 2): unknown
    const outUnknown = await recordLessonOutcome(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-1",
        attempt_generation: 2,
        usage_status: null,
      },
      { now },
    );
    expect(outUnknown.recorded).toBe(true);
    expect(outUnknown.row?.usage_status).toBe("unknown");

    // 義務7回帰：job-late は ai_jobs.attempt_generation=2 で gen 2 outcome 未記録。
    // そこへ旧世代 gen 1 の遅着 outcome が来ても stale_generation で拒否され確定実績に混ざらない
    const outLate = await recordLessonOutcome(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-late",
        attempt_generation: 1,
        usage_status: "used",
        followed: true,
        outcome: "success",
      },
      { now },
    );
    expect(outLate).toEqual({ recorded: false, reason: "stale_generation", row: null });

    // 義務7回帰：job-pending-retry は gen 1 outcome を記録した後に正規世代が gen 2 へ進行（gen 2 outcome 未到着）。
    // 生履歴には gen 1 が残るが、確定サマリには数えない。
    const outPendingGen1 = await recordLessonOutcome(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-pending-retry",
        attempt_generation: 1,
        usage_status: "used",
        followed: true,
        outcome: "failed",
        recorded_at: "2026-12-22T02:00:10.000Z",
      },
      { now },
    );
    expect(outPendingGen1.recorded).toBe(true);
    await db
      .prepare("UPDATE ai_jobs SET attempt_generation = 2 WHERE id = 'job-pending-retry'")
      .run();

    // job-2 (canonical gen 2): gen 1 failed (recorded while gen 1 was active) + gen 2 succeeded
    // Temporarily seed gen 1 row directly via recordLessonOutcome before advancing? job-2 is already gen 2,
    // so let's record gen 1 before advancing on a dedicated check, or insert historical gen 1 then advance:
    await db.prepare("UPDATE ai_jobs SET attempt_generation = 1 WHERE id = 'job-2'").run();
    const outJob2Gen1 = await recordLessonOutcome(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-2",
        attempt_generation: 1,
        usage_status: "used",
        followed: true,
        outcome: "failed",
        recorded_at: "2026-12-22T02:01:00.000Z",
      },
      { now },
    );
    expect(outJob2Gen1.recorded).toBe(true);
    await db.prepare("UPDATE ai_jobs SET attempt_generation = 2 WHERE id = 'job-2'").run();

    const outJob2Gen2 = await recordLessonOutcome(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-2",
        attempt_generation: 2,
        usage_status: "used",
        followed: true,
        outcome: "success",
        recorded_at: "2026-12-22T02:02:00.000Z",
      },
      { now },
    );
    expect(outJob2Gen2.recorded).toBe(true);

    // job-3: not_used (confirmed)
    await recordLessonOutcome(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-3",
        attempt_generation: 1,
        usage_status: "not_used",
        relevance_confirmed: true,
      },
      { now },
    );

    // job-4: misapplied with latest timestamp (2026-12-22T02:06:00.000Z) -> counts as real usage & updates last_used_at!
    await recordLessonOutcome(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-4",
        attempt_generation: 1,
        usage_status: "misapplied",
        followed: false,
        outcome: "corrected",
        recorded_at: "2026-12-22T02:06:00.000Z",
      },
      { now },
    );

    // job-5: used + followed + corrected
    await recordLessonOutcome(
      db,
      {
        lesson_id: lesson.id,
        lesson_revision: 1,
        job_id: "job-5",
        attempt_generation: 1,
        usage_status: "used",
        followed: true,
        outcome: "corrected",
        recorded_at: "2026-12-22T02:05:00.000Z",
      },
      { now },
    );

    // 生履歴は旧世代（job-2 gen 1, job-pending-retry gen 1）を含めて捨てず保持する
    expect(await listLessonOutcomes(db, { lesson_id: lesson.id, job_id: "job-2" })).toHaveLength(2);
    expect(
      await listLessonOutcomes(db, { lesson_id: lesson.id, job_id: "job-pending-retry" }),
    ).toHaveLength(1);

    // 義務7対応：仕様 §6（誤適用＝利用あり・誤適用）に合わせて期待値を更新。
    // 実利用（used_count）= used(2: job-2 gen2, job-5) + misapplied(1: job-4) = 3、
    // 正しく利用（correctly_used_count）= 2、last_used_at は misapplied の 02:06:00.000Z。
    // 参照回数は採用世代分と生履歴（全世代）を区別（job-2 は gen1+gen2 で raw=2 / adopted=1）。
    const summary = await getLessonUsageSummary(db, lesson.id);
    expect(summary).toEqual({
      lesson_id: lesson.id,
      last_used_at: "2026-12-22T02:06:00.000Z",
      used_count: 3, // job-2 gen 2 (used) + job-5 (used) + job-4 (misapplied)
      correctly_used_count: 2, // job-2 gen 2 + job-5
      not_used_count: 1, // job-3
      misapplied_count: 1, // job-4
      unknown_count: 1, // job-1 gen 2
      followed_failed_or_corrected_count: 1, // job-5 only (job-2 gen 1 & job-pending-retry gen 1 are non-canonical)
      adopted_auto_presented_count: 1, // job-2 gen 2 only
      adopted_index_opened_count: 1, // job-2 gen 2
      adopted_consultation_read_count: 2, // read-evt-1 + read-evt-2
      raw_auto_presented_count: 2, // job-2 gen 1 + job-2 gen 2
      raw_index_opened_count: 1,
      raw_consultation_read_count: 2,
    });

    // ジョブ付きでも実閲覧イベントは別。別読者・時刻が残り、同一イベントだけ初回維持。
    const read = {
      lesson_id: lesson.id,
      lesson_revision: 1,
      job_id: "job-1",
      attempt_generation: 2,
      reference_kind: "consultation_read" as const,
      conversation_id: "r2-consult",
      reader_type: "user" as const,
      reader_id: "u1",
      read_event_id: "e1",
      referenced_at: "2026-12-22T03:00:00Z",
    };
    expect((await recordLessonReference(db, read, { now })).recorded).toBe(true);
    expect(
      (
        await recordLessonReference(
          db,
          { ...read, read_event_id: "e2", reader_id: "u2", referenced_at: "2026-12-22T03:00:30Z" },
          { now },
        )
      ).recorded,
    ).toBe(true);
    expect(
      (await recordLessonReference(db, { ...read, referenced_at: "2026-12-22T03:01:00Z" }, { now }))
        .reason,
    ).toBe("duplicate");
    const log = await listLessonReferences(db, {
      lesson_id: lesson.id,
      conversation_id: "r2-consult",
    });
    expect(log.map((r) => [r.read_event_id, r.reader_id, r.referenced_at])).toEqual([
      ["e1", "u1", "2026-12-22T03:00:00Z"],
      ["e2", "u2", "2026-12-22T03:00:30Z"],
    ]);
    // 正本世代を進めても過去に拒否した未来世代のレコードは出現しない。
    await db.prepare("UPDATE ai_jobs SET attempt_generation = 3 WHERE id = 'job-1'").run();
    expect(
      (await listLessonOutcomes(db, { lesson_id: lesson.id, job_id: "job-1" })).map(
        (r) => r.attempt_generation,
      ),
    ).toEqual([2]);
    expect(
      (
        await recordLessonOutcome(
          db,
          {
            lesson_id: lesson.id,
            lesson_revision: 1,
            job_id: "job-1",
            attempt_generation: 3,
            usage_status: "used",
          },
          { now },
        )
      ).recorded,
    ).toBe(true);

    // 義務7回帰：誤適用のみの教訓でも last_used_at が NULL にならず used_count=1, correctly_used_count=0 になる
    const misappliedOnlyDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-1",
        title: "Misapplied only",
        content_md: "body",
        source_type: "review",
        proposed_by_member_id: "mem-1",
        sources: [{ source_kind: "job", source_id: "job-4" }],
      },
      { now },
    );
    const { lesson: misappliedOnly } = await approveLesson(
      db,
      misappliedOnlyDraft.id,
      {
        expected_sources: await displaySources(db, misappliedOnlyDraft.id),
        approved_by: "kiyoshi",
        approval_ref: "ref-mis",
        expected_revision: 1,
      },
      { now },
    );
    await recordLessonOutcome(
      db,
      {
        lesson_id: misappliedOnly.id,
        lesson_revision: 1,
        job_id: "job-4",
        attempt_generation: 1,
        usage_status: "misapplied",
        recorded_at: "2026-12-22T02:10:00.000Z",
      },
      { now },
    );
    const misSummary = await getLessonUsageSummary(db, misappliedOnly.id);
    expect(misSummary.last_used_at).toBe("2026-12-22T02:10:00.000Z");
    expect(misSummary.used_count).toBe(1);
    expect(misSummary.correctly_used_count).toBe(0);
    expect(misSummary.misapplied_count).toBe(1);
  }, 30_000);

  // 義務2・義務5・義務8＋任意改善回帰：member_id必須・資格SELECT統合・max_auto上限3・operation_kind・prioritized_lesson_ids・非教訓行除外
  it("enforces member eligibility, max_auto=3 cap, operation_kind guard, prioritized_lesson_ids, and lesson identification in recall (obligations 2, 5, 8)", async () => {
    const db = await setupDb();
    await seedProject(db, "proj-a", "active");
    await seedProject(db, "proj-b", "active");
    await seedProject(db, "proj-archived", "archived");
    await seedMemberAndAssignment(db, { memberId: "mem-a", projectId: "proj-a" });
    await seedMemberAndAssignment(db, {
      memberId: "mem-inactive-assign",
      projectId: "proj-a",
      assignmentActive: 0,
    });
    await seedMemberAndAssignment(db, {
      memberId: "mem-archived",
      projectId: "proj-a",
      memberArchived: 1,
    });
    await seedMemberAndAssignment(db, { memberId: "mem-b", projectId: "proj-b" });
    await seedMemberAndAssignment(db, { memberId: "mem-arch-proj", projectId: "proj-archived" });

    await seedJob(db, { jobId: "job-a", projectId: "proj-a", memberId: "mem-a" });
    await seedJob(db, { jobId: "job-b", projectId: "proj-b", memberId: "mem-b" });
    await seedJob(db, { jobId: "job-arch", projectId: "proj-archived", memberId: "mem-arch-proj" });

    const now = makeClock();

    // 義務1対応：実在提案者＋実在根拠＋承認証跡つきで4件の auto 教訓を作成・承認
    const autoIds: string[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const draft = await createLessonDraft(
        db,
        {
          scope_id: "proj-a",
          title: `Auto ${i}`,
          content_md: `Rule ${i}`,
          source_type: "verification",
          proposed_by_member_id: "mem-a",
          apply_target: "migration",
          apply_stage: "pre_apply",
          auto_include: true,
          index_topic: "DB",
          index_summary: `Summary ${i}`,
          sources: [{ source_kind: "job", source_id: "job-a" }],
        },
        { now },
      );
      const { lesson } = await approveLesson(
        db,
        draft.id,
        {
          expected_sources: await displaySources(db, draft.id),
          approved_by: "kiyoshi",
          approval_ref: `ref-auto-${i}`,
          expected_revision: 1,
        },
        { now },
      );
      autoIds.push(lesson.id);
    }

    // Approved lesson in proj-a with auto_include=0 (appears in index only)
    const indexOnlyDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-a",
        title: "Index only",
        content_md: "General advice",
        source_type: "review",
        proposed_by_member_id: "mem-a",
        apply_target: "migration",
        apply_stage: "pre_apply",
        auto_include: false,
        index_topic: "Ops",
        index_summary: "Index summary",
        sources: [{ source_kind: "job", source_id: "job-a" }],
      },
      { now },
    );
    const { lesson: indexOnly } = await approveLesson(
      db,
      indexOnlyDraft.id,
      {
        expected_sources: await displaySources(db, indexOnlyDraft.id),
        approved_by: "kiyoshi",
        approval_ref: "ref-idx",
        expected_revision: 1,
      },
      { now },
    );

    // 義務8回帰：memories_and_rules に直接入った一般記憶行（glossary／source_type NULL）は想起にも管理教訓取得にも出ない
    const rawTime = "2026-12-22T00:10:00.000Z";
    await db
      .prepare(
        `INSERT INTO memories_and_rules (
           id, scope_type, scope_id, category, title, content_md,
           status, is_active, revision, approved_by, approved_at, approval_ref,
           source_type, apply_target, apply_stage, auto_include, created_at, updated_at
         ) VALUES ('glossary-row', 'project', 'proj-a', 'glossary', 'Term', 'Def',
           'approved', 1, 1, 'kiyoshi', ?, 'ref-g', 'review', 'migration', 'pre_apply', 1, ?, ?)`,
      )
      .bind(rawTime, rawTime, rawTime)
      .run();

    await db
      .prepare(
        `INSERT INTO memories_and_rules (
           id, scope_type, scope_id, category, title, content_md,
           status, is_active, revision, source_type, apply_target, apply_stage, auto_include, created_at, updated_at
         ) VALUES ('general-mem-null-source', 'project', 'proj-a', 'memory', 'General', 'Memo',
           'draft', 0, 1, NULL, 'migration', 'pre_apply', 1, ?, ?)`,
      )
      .bind(rawTime, rawTime)
      .run();

    expect(
      await getLessonForAdmin(db, { lesson_id: "glossary-row", access: "admin_internal" }),
    ).toBeNull();
    expect(
      await getLessonForAdmin(db, {
        lesson_id: "general-mem-null-source",
        access: "admin_internal",
      }),
    ).toBeNull();
    await expect(
      approveLesson(
        db,
        "general-mem-null-source",
        {
          expected_sources: await displaySources(db, "general-mem-null-source"),
          approved_by: "kiyoshi",
          approval_ref: "ref-bad-null",
          expected_revision: 1,
        },
        { now },
      ),
    ).rejects.toMatchObject({ code: "not_found", reason: "lesson_not_found" });

    await expect(getLessonUsageSummary(db, "missing-summary-parent")).rejects.toMatchObject({
      code: "not_found",
      reason: "lesson_not_found",
    });
    for (const nonLesson of ["glossary-row", "general-mem-null-source"]) {
      await expect(getLessonUsageSummary(db, nonLesson)).rejects.toMatchObject({
        reason: "not_a_lesson_record",
      });
    }

    // Non-approved statuses in proj-a MUST NOT appear
    await createLessonDraft(
      db,
      {
        scope_id: "proj-a",
        title: "Still Draft",
        content_md: "d",
        source_type: "review",
        proposed_by_member_id: "mem-a",
        apply_target: "migration",
        apply_stage: "pre_apply",
        auto_include: true,
        sources: [{ source_kind: "job", source_id: "job-a" }],
      },
      { now },
    );
    const rejectedDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-a",
        title: "Rejected",
        content_md: "r",
        source_type: "review",
        proposed_by_member_id: "mem-a",
        apply_target: "migration",
        apply_stage: "pre_apply",
        auto_include: true,
        sources: [{ source_kind: "job", source_id: "job-a" }],
      },
      { now },
    );
    await rejectLesson(db, rejectedDraft.id, { now });

    const inactiveDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-a",
        title: "Deactivated",
        content_md: "i",
        source_type: "review",
        proposed_by_member_id: "mem-a",
        apply_target: "migration",
        apply_stage: "pre_apply",
        auto_include: true,
        sources: [{ source_kind: "job", source_id: "job-a" }],
      },
      { now },
    );
    const { lesson: toDeactivate } = await approveLesson(
      db,
      inactiveDraft.id,
      {
        expected_sources: await displaySources(db, inactiveDraft.id),
        approved_by: "kiyoshi",
        approval_ref: "ref-inact",
        expected_revision: 1,
      },
      { now },
    );
    await deactivateLesson(db, toDeactivate.id, { now });

    // Approved lesson in proj-b MUST NOT leak into proj-a
    const otherProjDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-b",
        title: "Proj B secret",
        content_md: "secret",
        source_type: "user_correction",
        proposed_by_member_id: "mem-b",
        apply_target: "migration",
        apply_stage: "pre_apply",
        auto_include: true,
        index_topic: "B",
        index_summary: "B summary",
        sources: [{ source_kind: "job", source_id: "job-b" }],
      },
      { now },
    );
    const { lesson: otherProjApproved } = await approveLesson(
      db,
      otherProjDraft.id,
      {
        expected_sources: await displaySources(db, otherProjDraft.id),
        approved_by: "kiyoshi",
        approval_ref: "ref-b",
        expected_revision: 1,
      },
      { now },
    );

    // 義務2回帰：member_id 欠落・空文字時はデータなし＋理由（member_id_required）
    expect(
      await listRecallCandidates(db, {
        project_id: "proj-a",
        member_id: "",
        apply_target: "migration",
        apply_stage: "pre_apply",
        operation_kind: "schema_migrate",
      }),
    ).toEqual({
      eligible: false,
      ineligible_reason: "member_id_required",
      auto: [],
      auto_overflow: [],
      index: [],
    });
    expect(
      await listRecallCandidates(db, {
        project_id: "proj-a",
        member_id: undefined as never,
        apply_target: "migration",
        apply_stage: "pre_apply",
        operation_kind: "schema_migrate",
      }),
    ).toEqual({
      eligible: false,
      ineligible_reason: "member_id_required",
      auto: [],
      auto_overflow: [],
      index: [],
    });
    expect(
      await getRecallLessonById(db, {
        project_id: "proj-a",
        member_id: "",
        lesson_id: indexOnly.id,
      }),
    ).toEqual({
      eligible: false,
      ineligible_reason: "member_id_required",
      lesson: null,
    });

    // 義務5回帰：operation_kind 未指定・unknown では対象＋段階が一致しても自動選定しない
    for (const op of [undefined, null, "", "unknown", "UNKNOWN"] as const) {
      const noOpRes = await listRecallCandidates(db, {
        project_id: "proj-a",
        member_id: "mem-a",
        apply_target: "migration",
        apply_stage: "pre_apply",
        operation_kind: op,
      });
      expect(noOpRes.eligible).toBe(true);
      expect(noOpRes.auto).toEqual([]);
      expect(noOpRes.auto_overflow).toEqual([]);
      expect(noOpRes.index).toHaveLength(5);
    }

    // 義務5回帰：max_auto に 3 超（例：10）を渡しても本文は最大 3 件まで、任意改善で auto_overflow には content_md を含めない
    const cappedRes = await listRecallCandidates(db, {
      project_id: "proj-a",
      member_id: "mem-a",
      apply_target: "migration",
      apply_stage: "pre_apply",
      operation_kind: "schema_migrate",
      max_auto: 10,
    });
    expect(cappedRes.eligible).toBe(true);
    expect(cappedRes.auto.map((l) => l.id)).toEqual(autoIds.slice(0, 3));
    expect(cappedRes.auto[0]?.content_md).toBe("Rule 1");
    expect(cappedRes.auto_overflow.map((e) => e.id)).toEqual(autoIds.slice(3));
    expect("content_md" in (cappedRes.auto_overflow[0] ?? {})).toBe(false);
    expect("content_md" in (cappedRes.index[0] ?? {})).toBe(false);
    // glossary-row は目次にも自動層にも出ない（義務8）
    expect(cappedRes.index.map((e) => e.id)).toEqual([...autoIds, indexOnly.id]);
    expect(cappedRes.index.some((e) => e.id === "glossary-row")).toBe(false);
    expect(cappedRes.index.some((e) => e.id === otherProjApproved.id)).toBe(false);

    // 義務5回帰：prioritized_lesson_ids に4件目（最新）と2件目を指定順で渡すと先頭へ繰り上がる
    const [auto0, auto1, auto2, auto3] = autoIds;
    expect(auto0 && auto1 && auto2 && auto3).toBeTruthy();
    if (!auto0 || !auto1 || !auto2 || !auto3) {
      throw new Error("Expected 4 auto lesson ids");
    }
    const prioritizedRes = await listRecallCandidates(db, {
      project_id: "proj-a",
      member_id: "mem-a",
      apply_target: "migration",
      apply_stage: "pre_apply",
      operation_kind: "irreversible_publish",
      prioritized_lesson_ids: [auto3, auto1],
    });
    expect(prioritizedRes.auto.map((l) => l.id)).toEqual([auto3, auto1, auto0]);
    expect(prioritizedRes.auto_overflow.map((e) => e.id)).toEqual([auto2]);

    // excluded_lesson_ids も引き続き効く
    const excludedRes = await listRecallCandidates(db, {
      project_id: "proj-a",
      member_id: "mem-a",
      apply_target: "migration",
      apply_stage: "pre_apply",
      operation_kind: "schema_migrate",
      excluded_lesson_ids: [auto0],
    });
    expect(excludedRes.auto.map((l) => l.id)).toEqual([auto1, auto2, auto3]);
    expect(excludedRes.auto_overflow).toEqual([]);

    // Missing target or stage -> auto is empty, index still returns all approved lessons
    const noStageRes = await listRecallCandidates(db, {
      project_id: "proj-a",
      member_id: "mem-a",
      apply_target: "migration",
      apply_stage: null,
      operation_kind: "schema_migrate",
    });
    expect(noStageRes.eligible).toBe(true);
    expect(noStageRes.auto).toEqual([]);
    expect(noStageRes.index).toHaveLength(5);

    // Member from another project / inactive assignment / archived member is ineligible
    expect(
      await listRecallCandidates(db, {
        project_id: "proj-a",
        member_id: "mem-b",
        apply_target: "migration",
        apply_stage: "pre_apply",
        operation_kind: "schema_migrate",
      }),
    ).toEqual({
      eligible: false,
      ineligible_reason: "member_not_eligible",
      auto: [],
      auto_overflow: [],
      index: [],
    });
    expect(
      (
        await listRecallCandidates(db, {
          project_id: "proj-a",
          member_id: "mem-inactive-assign",
        })
      ).ineligible_reason,
    ).toBe("member_not_eligible");
    expect(
      (
        await listRecallCandidates(db, {
          project_id: "proj-a",
          member_id: "mem-archived",
        })
      ).ineligible_reason,
    ).toBe("member_not_eligible");

    // Archived project blocks recall (M-8)
    const archivedDraft = await createLessonDraft(
      db,
      {
        scope_id: "proj-archived",
        title: "Archived project lesson",
        content_md: "body",
        source_type: "review",
        proposed_by_member_id: "mem-arch-proj",
        apply_target: "migration",
        apply_stage: "pre_apply",
        auto_include: true,
        sources: [{ source_kind: "job", source_id: "job-arch" }],
      },
      { now },
    );
    await approveLesson(
      db,
      archivedDraft.id,
      {
        expected_sources: await displaySources(db, archivedDraft.id),
        approved_by: "kiyoshi",
        approval_ref: "ref-arch",
        expected_revision: 1,
      },
      { now },
    );
    expect(
      await listRecallCandidates(db, {
        project_id: "proj-archived",
        member_id: "mem-arch-proj",
        apply_target: "migration",
        apply_stage: "pre_apply",
        operation_kind: "schema_migrate",
      }),
    ).toEqual({
      eligible: false,
      ineligible_reason: "project_archived",
      auto: [],
      auto_overflow: [],
      index: [],
    });

    // getRecallLessonById enforces same-project, member eligibility, approved status, and lesson identification
    expect(
      (
        await getRecallLessonById(db, {
          project_id: "proj-a",
          member_id: "mem-a",
          lesson_id: indexOnly.id,
        })
      ).lesson?.id,
    ).toBe(indexOnly.id);
    expect(
      await getRecallLessonById(db, {
        project_id: "proj-a",
        member_id: "mem-a",
        lesson_id: "glossary-row",
      }),
    ).toEqual({ eligible: true, ineligible_reason: null, lesson: null });
    expect(
      await getRecallLessonById(db, {
        project_id: "proj-a",
        member_id: "mem-a",
        lesson_id: otherProjApproved.id,
      }),
    ).toEqual({ eligible: true, ineligible_reason: null, lesson: null });
    expect(
      await getRecallLessonById(db, {
        project_id: "proj-a",
        member_id: "mem-b",
        lesson_id: indexOnly.id,
      }),
    ).toEqual({ eligible: false, ineligible_reason: "member_not_eligible", lesson: null });

    // Immediate deactivation reflection ("教訓あり -> 0件")
    await deactivateLesson(db, otherProjApproved.id, { now });
    const afterDeactivate = await listRecallCandidates(db, {
      project_id: "proj-b",
      member_id: "mem-b",
      apply_target: "migration",
      apply_stage: "pre_apply",
      operation_kind: "schema_migrate",
    });
    expect(afterDeactivate.eligible).toBe(true);
    expect(afterDeactivate.auto).toEqual([]);
    expect(afterDeactivate.index).toEqual([]);
  }, 30_000);
});
