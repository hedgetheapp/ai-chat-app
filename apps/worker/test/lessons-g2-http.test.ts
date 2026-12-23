import { EXP_REWARDS } from "@ai-chat-app/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src";
import type { DisplayedLessonSource, LessonRow } from "../src/lessons";
import type { G2IsolatedFixture } from "./lessons-g2-fixture";

type Cred = "session" | "runner" | "none";
type Detail = { lesson: LessonRow; expected_sources: DisplayedLessonSource[] };

type Make = () => Promise<G2IsolatedFixture>;
const key = Symbol.for("ai-chat-app:test:G2:isolated-fixture");
function isolated(): Promise<G2IsolatedFixture> {
  const make = (globalThis as unknown as Record<symbol, Make | undefined>)[key];
  if (!make)
    throw Error(
      "G2 integration fixture not bound: connect the isolated harness via Symbol.for('ai-chat-app:test:G2:isolated-fixture'); the authenticated HTTP test is NOT verified",
    );
  return make();
}
const md =
  "## 状況\na\n## 起きたこと\nb\n## 次回のルール\nc\n当てはまらない場面：d\n確認方法：e\n## 根拠\nf";
async function using(fn: (f: G2IsolatedFixture) => Promise<void>) {
  const f = await isolated();
  try {
    await fn(f);
  } finally {
    await f.dispose();
  }
}
function client(f: G2IsolatedFixture) {
  const app = createApp(f.authFor ? { authFor: f.authFor } : {});
  return (method: string, path: string, value?: unknown, cred: Cred = "session") => {
    const h = new Headers(f.headers(cred));
    h.set("Origin", f.origin);
    if (value !== undefined) h.set("Content-Type", "application/json");
    const req = new Request(new URL("/api/v1/lessons" + path, f.apiBase), {
      method,
      headers: h,
      body: value === undefined ? undefined : JSON.stringify(value),
    });
    // In-process: exercise host, origin and real requireSingleUser routing; never invoke external fetch.
    return app.fetch(req, f.env);
  };
}
function draft(f: G2IsolatedFixture, kind: "ai_member" | "user" | "system" = "ai_member") {
  return {
    scope_id: f.projectId,
    title: "g2",
    content_md: md,
    source_type: "user_correction",
    proposed_by_type: kind,
    proposed_by_id: kind === "ai_member" ? f.memberId : kind === "user" ? f.userId : f.jobId,
    sources: [
      { source_kind: "message", source_id: f.userMessageId },
      { source_kind: "job", source_id: f.jobId },
    ],
  };
}
async function documentDraft(f: G2IsolatedFixture) {
  await f.env.APP_DB.prepare(`INSERT INTO documents (id,project_id,title,author_type,doc_status,created_at,updated_at)
    VALUES ('doc',?,'test','user','canonical','t','t')`)
    .bind(f.projectId)
    .run();
  return {
    ...draft(f, "user"),
    source_type: "verification",
    sources: [
      { source_kind: "document", source_id: "doc", source_revision: 1 },
      { source_kind: "message", source_id: f.userMessageId },
    ],
  };
}
// These helpers only inspect the test's isolated fixture.
async function auditSummaries(db: D1Database, id: string, eventType: string) {
  const rows = await db
    .prepare(
      "SELECT summary_json FROM audit_logs WHERE target_type='lesson' AND target_id=? AND event_type=? ORDER BY id",
    )
    .bind(id, eventType)
    .all<{ summary_json: string }>();
  return rows.results.map((row) => JSON.parse(row.summary_json) as unknown);
}

describe("G2 HTTP boundary and credit (isolated fixture; never production)", () => {
  it.each(["ai_member", "user", "system"] as const)(
    "credits %s appropriately; request replay has no effect on origin or reward",
    async (kind) =>
      using(async (f) => {
        const req = client(f),
          db = f.env.APP_DB;
        const job = () => db.prepare("SELECT * FROM ai_jobs WHERE id=?").bind(f.jobId).first();
        const exp = async () =>
          Number(
            await db
              .prepare("SELECT rpg_exp FROM ai_members WHERE id=?")
              .bind(f.memberId)
              .first("rpg_exp"),
          );
        const before = await job(),
          startExp = await exp();
        const created = await req("POST", "/candidates", draft(f, kind));
        if (kind === "system") {
          expect(created.status).toBe(400);
          expect(await created.json()).toMatchObject({ reason: "system_proposer_not_established" });
          expect(await job()).toEqual(before);
          expect(await exp()).toBe(startExp);
          return;
        }
        expect(created.status).toBe(201);
        const { lesson } = (await created.json()) as { lesson: LessonRow };
        expect(lesson.status).toBe("draft");
        const path = "/candidates/" + lesson.id,
          url = path + "/approve";
        const detail = await req("GET", path);
        expect(detail.status).toBe(200);
        const d = (await detail.json()) as Detail;
        expect(d.expected_sources).toHaveLength(2);
        expect(await job()).toEqual(before);
        const pending = await req("GET", "/candidates");
        expect(pending.status).toBe(200);
        expect(
          ((await pending.json()) as { candidates: Detail[] }).candidates.some(
            (c) => c.lesson.id === lesson.id,
          ),
        ).toBe(true);
        const ap = {
          expected_revision: d.lesson.revision,
          expected_sources: d.expected_sources,
          approval_ref: "isolated-approval",
        };
        expect(
          (await req("POST", url, { ...ap, expected_revision: d.lesson.revision + 1 })).status,
        ).toBe(409);
        const subset = await req("POST", url, {
          ...ap,
          expected_sources: d.expected_sources.slice(0, 1),
        });
        expect(subset.status).toBe(409);
        expect(await subset.json()).toEqual({
          error: "conflict",
          reason: "incomplete_expected_sources",
        });
        const extra = await req("POST", url, {
          ...ap,
          expected_sources: [...d.expected_sources, { source_kind: "job", source_id: "unknown" }],
        });
        expect(extra.status).toBe(409);
        expect(await extra.json()).toEqual({
          error: "conflict",
          reason: "unexpected_source_target",
        });
        for (const cred of ["none", "runner"] as const) {
          const denied = await req("POST", url, ap, cred);
          expect([401, 403]).toContain(denied.status);
          expect(
            await db
              .prepare("SELECT status FROM memories_and_rules WHERE id=?")
              .bind(lesson.id)
              .first("status"),
          ).toBe("draft");
        }
        expect((await req("POST", url, { ...ap, approved_by: "different" })).status).toBe(400);
        const ok = await req("POST", url, ap);
        expect(ok.status).toBe(200);
        expect(((await ok.json()) as { lesson: LessonRow }).lesson.approved_by).toBe(f.userId);
        expect((await req("POST", url, ap)).status).toBe(409);
        const credit = await db
          .prepare(
            "SELECT target_type,target_id,source_ref_type,exp_delta FROM exp_events WHERE event_type='lesson_approved' AND source_ref_id=?",
          )
          .bind(lesson.id)
          .all();
        expect(credit.results).toEqual(
          kind === "ai_member"
            ? [
                {
                  target_type: "ai_member",
                  target_id: f.memberId,
                  source_ref_type: "lesson",
                  exp_delta: EXP_REWARDS.lessonApproved,
                },
              ]
            : [],
        );
        expect((await exp()) - startExp).toBe(
          kind === "ai_member" ? EXP_REWARDS.lessonApproved : 0,
        );
        expect(
          await db
            .prepare(
              "SELECT count(*) FROM audit_logs WHERE target_id=? AND event_type='lesson.approved' AND actor_id=?",
            )
            .bind(lesson.id, f.userId)
            .first("count(*)"),
        ).toBe(1);
        expect(await job()).toEqual(before);
        expect(
          (
            await req("POST", "/" + lesson.id + "/deactivate", {
              expected_revision: d.lesson.revision,
            })
          ).status,
        ).toBe(200);
      }),
    // Timeout headroom only: this case spins up the isolated fixture and runs
    // many sequential requests, so the 5s default is too tight under parallel
    // full-suite load (measured up to ~18s on a loaded VM). Assertions unchanged.
    120_000,
  );
  it("rejects a foreign queued chat job without a result even with a human and canonical document", async () =>
    using(async (f) => {
      const req = client(f),
        db = f.env.APP_DB,
        input = await documentDraft(f);
      await db
        .prepare(
          "INSERT INTO projects (id,name,created_at,updated_at) VALUES ('other','other','t','t')",
        )
        .run();
      await db
        .prepare(
          "UPDATE ai_jobs SET project_id='other',status='queued',result_message_id=NULL WHERE id=?",
        )
        .bind(f.jobId)
        .run();
      const proposer = { proposed_by_type: "system", proposed_by_id: f.jobId };
      const created = await req("POST", "/candidates", input);
      expect(created.status).toBe(201);
      const { lesson } = (await created.json()) as Detail;
      const path = "/candidates/" + lesson.id;
      const denied = async (res: Response) => {
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ reason: "system_proposer_not_established" });
      };
      await denied(await req("POST", "/candidates", { ...input, ...proposer }));
      await denied(
        await req("POST", path + "/revise", { ...proposer, expected_revision: lesson.revision }),
      );
      await db
        .prepare(
          "UPDATE memories_and_rules SET proposed_by_type='system',proposed_by_id=? WHERE id=?",
        )
        .bind(f.jobId, lesson.id)
        .run();
      await denied(
        await req("POST", path + "/approve", {
          expected_revision: lesson.revision,
          expected_sources: input.sources,
          approval_ref: "proof",
        }),
      );
    }));
  it("lists an unversioned draft separately and reports document drift on a valid display", async () =>
    using(async (f) => {
      const req = client(f),
        db = f.env.APP_DB,
        input = await documentDraft(f);
      const make = async () => {
        const res = await req("POST", "/candidates", input);
        expect(res.status).toBe(201);
        return ((await res.json()) as Detail).lesson;
      };
      const broken = await make(),
        valid = await make();
      await db
        .prepare(
          "UPDATE lesson_sources SET source_revision=NULL WHERE lesson_id=? AND source_kind='document'",
        )
        .bind(broken.id)
        .run();
      const list = await req("GET", "/candidates");
      expect(list.status).toBe(200);
      expect(((await list.json()) as { candidates: unknown[] }).candidates).toEqual(
        expect.arrayContaining([
          {
            lesson: broken,
            expected_sources: null,
            source_error: "document_source_revision_required",
          },
          { lesson: valid, expected_sources: input.sources },
        ]),
      );
      expect((await req("GET", "/candidates/" + broken.id)).status).toBe(409);
      const approve = (row: LessonRow) =>
        req("POST", "/candidates/" + row.id + "/approve", {
          expected_revision: row.revision,
          expected_sources: input.sources,
          approval_ref: "proof",
        });
      const missing = await approve(broken);
      expect(missing.status).toBe(400);
      expect(await missing.json()).toMatchObject({ reason: "document_source_revision_required" });
      await db.prepare("UPDATE documents SET revision=2 WHERE id='doc'").run();
      const drift = await approve(valid);
      expect(drift.status).toBe(409);
      expect(await drift.json()).toEqual({ error: "conflict", reason: "source_revision_drifted" });
    }));
  it("repairs missing audit and credit once after a committed approval", async () =>
    using(async (f) => {
      const req = client(f),
        db = f.env.APP_DB,
        input = draft(f);
      const created = await req("POST", "/candidates", input);
      expect(created.status).toBe(201);
      const { lesson } = (await created.json()) as Detail;
      const approve = () =>
        req("POST", "/candidates/" + lesson.id + "/approve", {
          expected_revision: lesson.revision,
          expected_sources: input.sources,
          approval_ref: "proof",
        });
      const check = async () => {
        expect(
          await db
            .prepare(
              "SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='lesson.approved' AND target_id=?",
            )
            .bind(lesson.id)
            .first("n"),
        ).toBe(1);
        expect(
          await db
            .prepare(
              "SELECT COUNT(*) AS n, SUM(exp_delta) AS total FROM exp_events WHERE event_type='lesson_approved' AND source_ref_id=?",
            )
            .bind(lesson.id)
            .first(),
        ).toEqual({ n: 1, total: 10 });
        expect(
          await db
            .prepare("SELECT rpg_exp FROM ai_members WHERE id=?")
            .bind(f.memberId)
            .first("rpg_exp"),
        ).toBe(10);
      };
      await db
        .prepare(`CREATE TRIGGER fail_approval BEFORE INSERT ON audit_logs
      WHEN NEW.event_type='lesson.approved' BEGIN SELECT RAISE(ABORT,'test failure'); END`)
        .run();
      for (let i = 0; i < 2; i++) {
        const failed = await approve();
        expect(failed.status).toBe(503);
        expect(await failed.json()).toEqual({
          error: "approval_committed_followup_unconfirmed",
          lesson_id: lesson.id,
          approved: true,
        });
      }
      await db.prepare("DROP TRIGGER fail_approval").run();
      expect((await approve()).status).toBe(200);
      await check();
      const removeAudit = () =>
        db
          .prepare("DELETE FROM audit_logs WHERE event_type='lesson.approved' AND target_id=?")
          .bind(lesson.id)
          .run();
      const removeCredit = () =>
        db
          .prepare("DELETE FROM exp_events WHERE event_type='lesson_approved' AND source_ref_id=?")
          .bind(lesson.id)
          .run();
      for (const remove of [[removeAudit, removeCredit], [removeAudit], [removeCredit]]) {
        for (const action of remove) await action();
        expect((await approve()).status).toBe(200);
        await check();
        expect((await approve()).status).toBe(409);
        await check();
      }
    }));
  it("repairs two lost approval events for one member without crediting either twice", async () =>
    using(async (f) => {
      const req = client(f),
        db = f.env.APP_DB,
        input = draft(f);
      const make = async (title: string) => {
        const created = await req("POST", "/candidates", { ...input, title });
        expect(created.status).toBe(201);
        return ((await created.json()) as Detail).lesson;
      };
      const first = await make("first"),
        second = await make("second");
      const approve = (lesson: LessonRow) =>
        req("POST", "/candidates/" + lesson.id + "/approve", {
          expected_revision: lesson.revision,
          expected_sources: input.sources,
          approval_ref: "proof-" + lesson.id,
        });
      const check = async (n: number, total: number) => {
        expect(
          await db
            .prepare(
              `SELECT COUNT(*) AS n, COALESCE(SUM(exp_delta),0) AS total FROM exp_events
               WHERE target_type='ai_member' AND target_id=? AND event_type='lesson_approved'
                 AND source_ref_type='lesson' AND source_ref_id IN (?,?)`,
            )
            .bind(f.memberId, first.id, second.id)
            .first(),
        ).toEqual({ n, total });
        expect(
          await db
            .prepare("SELECT rpg_exp FROM ai_members WHERE id=?")
            .bind(f.memberId)
            .first("rpg_exp"),
        ).toBe(20);
      };
      expect((await approve(first)).status).toBe(200);
      expect((await approve(second)).status).toBe(200);
      await check(2, 20);
      for (const lesson of [first, second]) {
        await db.batch([
          db
            .prepare("DELETE FROM audit_logs WHERE event_type='lesson.approved' AND target_id=?")
            .bind(lesson.id),
          db
            .prepare(
              "DELETE FROM exp_events WHERE event_type='lesson_approved' AND source_ref_id=?",
            )
            .bind(lesson.id),
        ]);
      }
      await check(0, 0);
      expect((await approve(first)).status).toBe(200);
      await check(1, 10);
      expect((await approve(second)).status).toBe(200);
      await check(2, 20);
      for (const lesson of [first, second]) {
        expect((await approve(lesson)).status).toBe(409);
        expect(
          await db
            .prepare(
              "SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='lesson.approved' AND target_id=?",
            )
            .bind(lesson.id)
            .first("n"),
        ).toBe(1);
      }
      await check(2, 20);
    }));
  it("keeps the approval receipt out of the user-writable operations table", async () =>
    using(async (f) => {
      const req = client(f),
        db = f.env.APP_DB,
        input = draft(f);
      const make = async (title: string) => {
        const created = await req("POST", "/candidates", { ...input, title });
        expect(created.status).toBe(201);
        return ((await created.json()) as Detail).lesson;
      };
      const first = await make("first"),
        second = await make("second");
      // A user-supplied task operation may reuse the receipt's former operation_id.
      const collide = (lesson: LessonRow) =>
        db
          .prepare(
            `INSERT INTO operations (
               app_user_id, operation_id, command_type, request_fingerprint, response_json, created_at
             )
             VALUES (?, ?, 'task_create', 'foreign-fingerprint', '{"foreign":true}', ?)`,
          )
          .bind(f.userId, "lesson_approved:" + lesson.id, "2026-12-22T00:00:00.000Z")
          .run();
      const approve = (lesson: LessonRow) =>
        req("POST", "/candidates/" + lesson.id + "/approve", {
          expected_revision: lesson.revision,
          expected_sources: input.sources,
          approval_ref: "proof-" + lesson.id,
        });
      const check = async (n: number, total: number) => {
        expect(
          await db
            .prepare(
              `SELECT COUNT(*) AS n, COALESCE(SUM(exp_delta),0) AS total FROM exp_events
               WHERE target_type='ai_member' AND target_id=? AND event_type='lesson_approved'
                 AND source_ref_type='lesson' AND source_ref_id IN (?,?)`,
            )
            .bind(f.memberId, first.id, second.id)
            .first(),
        ).toEqual({ n, total });
        expect(
          await db
            .prepare("SELECT rpg_exp FROM ai_members WHERE id=?")
            .bind(f.memberId)
            .first("rpg_exp"),
        ).toBe(20);
      };
      for (const lesson of [first, second]) await collide(lesson);
      expect((await approve(first)).status).toBe(200);
      expect((await approve(second)).status).toBe(200);
      await check(2, 20);
      for (const lesson of [first, second]) {
        expect(
          await db
            .prepare(
              "SELECT COUNT(*) AS n FROM audit_logs WHERE event_type='lesson.approved' AND target_id=?",
            )
            .bind(lesson.id)
            .first("n"),
        ).toBe(1);
        await db.batch([
          db
            .prepare("DELETE FROM audit_logs WHERE event_type='lesson.approved' AND target_id=?")
            .bind(lesson.id),
          db
            .prepare(
              "DELETE FROM exp_events WHERE event_type='lesson_approved' AND source_ref_id=?",
            )
            .bind(lesson.id),
        ]);
      }
      await check(0, 0);
      expect((await approve(first)).status).toBe(200);
      await check(1, 10);
      expect((await approve(second)).status).toBe(200);
      await check(2, 20);
      for (const lesson of [first, second]) expect((await approve(lesson)).status).toBe(409);
      await check(2, 20);
      const foreign = await db
        .prepare(
          `SELECT app_user_id, operation_id, command_type, request_fingerprint, response_json
           FROM operations WHERE app_user_id=? ORDER BY operation_id`,
        )
        .bind(f.userId)
        .all();
      expect(foreign.results).toEqual(
        [first, second]
          .map((lesson) => ({
            app_user_id: f.userId,
            operation_id: "lesson_approved:" + lesson.id,
            command_type: "task_create",
            request_fingerprint: "foreign-fingerprint",
            response_json: '{"foreign":true}',
          }))
          .sort((a, b) => (a.operation_id < b.operation_id ? -1 : 1)),
      );
    }));
  it("rejects no evidence, unknown class, fictional records and AI self-report alone", async () =>
    using(async (f) => {
      const req = client(f),
        base = draft(f);
      for (const changed of [
        { sources: [] },
        { source_type: "self_rating" },
        { sources: [{ source_kind: "job", source_id: "not-a-job" }] },
        {
          source_type: "review",
          sources: [{ source_kind: "message", source_id: f.aiOnlyMessageId }],
        },
        { content_md: md.replace("## 根拠", "根拠") },
      ]) {
        const res = await req("POST", "/candidates", { ...base, ...changed });
        expect([400, 409]).toContain(res.status);
      }
    }));
  it("completes only the missing audit row after a committed rejection", async () =>
    using(async (f) => {
      const req = client(f),
        db = f.env.APP_DB;
      const created = await req("POST", "/candidates", draft(f));
      expect(created.status).toBe(201);
      const { lesson } = (await created.json()) as Detail;
      const reject = () =>
        req("POST", "/candidates/" + lesson.id + "/reject", {
          expected_revision: lesson.revision,
        });
      const status = () =>
        db
          .prepare("SELECT status FROM memories_and_rules WHERE id=?")
          .bind(lesson.id)
          .first("status");
      const audits = () =>
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM audit_logs
             WHERE target_type='lesson' AND target_id=? AND event_type='lesson.rejected'`,
          )
          .bind(lesson.id)
          .first("n");
      await db
        .prepare(`CREATE TRIGGER fail_reject BEFORE INSERT ON audit_logs
      WHEN NEW.event_type='lesson.rejected' BEGIN SELECT RAISE(ABORT,'test failure'); END`)
        .run();
      const failed = await reject();
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({
        error: "transition_committed_audit_unconfirmed",
        lesson_id: lesson.id,
      });
      expect(await status()).toBe("rejected");
      expect(await audits()).toBe(0);
      await db.prepare("DROP TRIGGER fail_reject").run();
      const repaired = await reject();
      expect(repaired.status).toBe(200);
      expect(await repaired.json()).toEqual({
        lesson: expect.objectContaining({ id: lesson.id, status: "rejected" }),
      });
      expect(await status()).toBe("rejected");
      expect(await audits()).toBe(1);
      expect((await reject()).status).toBe(409);
      expect(await audits()).toBe(1);
    }));
  it("completes only the missing audit row after a committed deactivation", async () =>
    using(async (f) => {
      const req = client(f),
        db = f.env.APP_DB,
        input = draft(f);
      const created = await req("POST", "/candidates", input);
      expect(created.status).toBe(201);
      const { lesson } = (await created.json()) as Detail;
      const approved = await req("POST", "/candidates/" + lesson.id + "/approve", {
        expected_revision: lesson.revision,
        expected_sources: input.sources,
        approval_ref: "proof",
      });
      expect(approved.status).toBe(200);
      const { lesson: active } = (await approved.json()) as { lesson: LessonRow };
      expect(active.status).toBe("approved");
      const deactivate = () =>
        req("POST", "/" + lesson.id + "/deactivate", { expected_revision: active.revision });
      const status = () =>
        db
          .prepare("SELECT status FROM memories_and_rules WHERE id=?")
          .bind(lesson.id)
          .first("status");
      const audits = () =>
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM audit_logs
             WHERE target_type='lesson' AND target_id=? AND event_type='lesson.deactivated'`,
          )
          .bind(lesson.id)
          .first("n");
      await db
        .prepare(`CREATE TRIGGER fail_deactivate BEFORE INSERT ON audit_logs
      WHEN NEW.event_type='lesson.deactivated' BEGIN SELECT RAISE(ABORT,'test failure'); END`)
        .run();
      const failed = await deactivate();
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({
        error: "transition_committed_audit_unconfirmed",
        lesson_id: lesson.id,
      });
      expect(await status()).toBe("inactive");
      expect(await audits()).toBe(0);
      await db.prepare("DROP TRIGGER fail_deactivate").run();
      const repaired = await deactivate();
      expect(repaired.status).toBe(200);
      expect(await repaired.json()).toEqual({
        lesson: expect.objectContaining({ id: lesson.id, status: "inactive" }),
      });
      expect(await status()).toBe("inactive");
      expect(await audits()).toBe(1);
      expect((await deactivate()).status).toBe(409);
      expect(await audits()).toBe(1);
    }));
  it("completes only the missing audit row after a committed revision", async () =>
    using(async (f) => {
      const req = client(f),
        db = f.env.APP_DB;
      const created = await req("POST", "/candidates", draft(f));
      expect(created.status).toBe(201);
      const { lesson: old } = (await created.json()) as Detail;
      const revise = () =>
        req("POST", "/candidates/" + old.id + "/revise", {
          expected_revision: old.revision,
          title: "revision",
        });
      const original = () =>
        db
          .prepare("SELECT status, replaced_by_id FROM memories_and_rules WHERE id=?")
          .bind(old.id)
          .first<{ status: string; replaced_by_id: string | null }>();
      const audits = (successorId: string) =>
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM audit_logs
             WHERE target_type='lesson' AND target_id=? AND event_type='lesson.revised'`,
          )
          .bind(successorId)
          .first("n");
      await db
        .prepare(`CREATE TRIGGER fail_revise BEFORE INSERT ON audit_logs
      WHEN NEW.event_type='lesson.revised' BEGIN SELECT RAISE(ABORT,'test failure'); END`)
        .run();
      const failed = await revise();
      expect(failed.status).toBe(503);
      const committed = await original();
      expect(committed?.status).toBe("superseded");
      const successorId = committed?.replaced_by_id;
      if (!successorId) throw new Error("committed revise did not record a successor");
      expect(await failed.json()).toEqual({
        error: "revision_committed_audit_unconfirmed",
        lesson_id: successorId,
      });
      expect(await audits(successorId)).toBe(0);
      await db.prepare("DROP TRIGGER fail_revise").run();
      const distinct = await req("POST", "/candidates/" + old.id + "/revise", {
        expected_revision: old.revision,
        title: "different",
      });
      expect(distinct.status).toBe(409);
      expect(await audits(successorId)).toBe(0);
      const repaired = await revise();
      expect(repaired.status).toBe(201);
      const body = (await repaired.json()) as { original: LessonRow; successor: LessonRow };
      expect(body.original.id).toBe(old.id);
      expect(body.original.status).toBe("superseded");
      expect(body.successor.id).toBe(successorId);
      expect(body.successor.status).toBe("draft");
      expect(await audits(successorId)).toBe(1);
      const replay = await revise();
      expect(replay.status).toBe(201);
      expect(((await replay.json()) as { successor: LessonRow }).successor.id).toBe(successorId);
      expect(await audits(successorId)).toBe(1);
      expect(
        await db
          .prepare("SELECT COUNT(*) AS n FROM memories_and_rules WHERE revised_from_id=?")
          .bind(old.id)
          .first("n"),
      ).toBe(1);
    }));
  it.each(["audit", "receipt"] as const)(
    "repairs the same approved-origin revision after %s failure despite later document drift",
    async (fault) =>
      using(async (f) => {
        const req = client(f),
          db = f.env.APP_DB,
          draftInput = await documentDraft(f);
        const created = await req("POST", "/candidates", draftInput);
        expect(created.status).toBe(201);
        const { lesson } = (await created.json()) as Detail;
        const path = "/candidates/" + lesson.id;
        expect(
          (
            await req("POST", path + "/approve", {
              expected_revision: lesson.revision,
              expected_sources: draftInput.sources,
              approval_ref: "r4-fixture",
            })
          ).status,
        ).toBe(200);
        const revise = (extra: Record<string, unknown> = {}) =>
          req("POST", path + "/revise", {
            expected_revision: lesson.revision,
            title: "first",
            ...extra,
          });
        const count = (sql: string, key: string) => db.prepare(sql).bind(key).first<number>("n");
        const audits = (key: string) =>
          count(
            "SELECT count(*) AS n FROM audit_logs WHERE target_id=? AND event_type='lesson.revised'",
            key,
          );
        const children = () =>
          count("SELECT count(*) AS n FROM memories_and_rules WHERE revised_from_id=?", lesson.id);
        await db
          .prepare(
            fault === "audit"
              ? "CREATE TRIGGER r4_fail BEFORE INSERT ON audit_logs WHEN NEW.event_type='lesson.revised' BEGIN SELECT RAISE(ABORT,'fixture'); END"
              : "CREATE TRIGGER r4_fail BEFORE INSERT ON lesson_revision_receipts BEGIN SELECT RAISE(ABORT,'fixture'); END",
          )
          .run();
        const failed = await revise();
        expect(failed.status).toBe(503);
        const first = ((await failed.json()) as { lesson_id: string }).lesson_id;
        expect(first).toBeTruthy();
        expect(await audits(first)).toBe(0);
        expect(await children()).toBe(1);
        await db.prepare("DROP TRIGGER r4_fail").run();

        // Distinct input against an approved original is a legitimate new operation.
        const second = await revise({ index_summary: "distinct operation" });
        expect(second.status).toBe(201);
        const secondId = ((await second.json()) as { successor: LessonRow }).successor.id;
        expect(secondId).not.toBe(first);
        expect(await audits(first)).toBe(0);
        expect(await audits(secondId)).toBe(1);
        const snapshot = async () =>
          Promise.all(
            [
              db
                .prepare(
                  "SELECT * FROM memories_and_rules WHERE id=? OR revised_from_id=? ORDER BY id",
                )
                .bind(lesson.id, lesson.id)
                .all(),
              db
                .prepare(
                  "SELECT * FROM lesson_sources WHERE lesson_id IN (?, ?, ?) ORDER BY lesson_id, source_kind, source_id",
                )
                .bind(lesson.id, first, secondId)
                .all(),
            ].map(async (part) => (await part).results),
          );
        const before = await snapshot();
        await db.prepare("UPDATE documents SET revision=2 WHERE id='doc'").run();
        // Ref ordering/explicit-vs-inherited sources cannot change the effective identity.
        for (const extra of [{ sources: [...draftInput.sources].reverse() }, {}]) {
          const replay = await revise(extra);
          expect(replay.status).toBe(201);
          expect(await replay.json()).toMatchObject({
            original: { id: lesson.id, status: "approved" },
            successor: { id: first },
          });
        }
        expect(await snapshot()).toEqual(before);
        expect(await children()).toBe(2);
        expect(await audits(first)).toBe(1);
        expect(await audits(secondId)).toBe(1);
        expect(
          await count(
            "SELECT count(*) AS n FROM lesson_revision_receipts WHERE successor_id=?",
            first,
          ),
        ).toBe(1);
        expect((await revise({ apply_stage: "new operation" })).status).toBe(409);
        expect((await revise({ expected_revision: lesson.revision + 1 })).status).toBe(409);
        expect(await children()).toBe(2);
      }),
  );
  it.each(["inactive", "superseded"] as const)(
    "recovers only the original approval follow-up after the row becomes %s",
    async (later) =>
      using(async (f) => {
        const req = client(f),
          db = f.env.APP_DB,
          input = draft(f);
        const made = await req("POST", "/candidates", input);
        expect(made.status).toBe(201);
        const old = ((await made.json()) as Detail).lesson;
        const path = "/candidates/" + old.id;
        const ap = {
          expected_revision: old.revision,
          expected_sources: input.sources,
          approval_ref: "first",
        };
        const baseline = Number(
          await db
            .prepare("SELECT rpg_exp FROM ai_members WHERE id=?")
            .bind(f.memberId)
            .first("rpg_exp"),
        );
        await db
          .prepare(
            "CREATE TRIGGER r4_approve BEFORE INSERT ON audit_logs WHEN NEW.event_type='lesson.approved' BEGIN SELECT RAISE(ABORT,'fixture'); END",
          )
          .run();
        expect((await req("POST", path + "/approve", ap)).status).toBe(503);
        await db.prepare("DROP TRIGGER r4_approve").run();
        if (later === "inactive") {
          expect(
            (await req("POST", "/" + old.id + "/deactivate", { expected_revision: old.revision }))
              .status,
          ).toBe(200);
        } else {
          const changed = await req("POST", path + "/revise", {
            expected_revision: old.revision,
            title: "replacement",
            proposed_by_type: "user",
            proposed_by_id: f.userId,
          });
          expect(changed.status).toBe(201);
          const next = ((await changed.json()) as { successor: LessonRow }).successor;
          expect(
            (
              await req("POST", "/candidates/" + next.id + "/approve", {
                ...ap,
                expected_revision: next.revision,
                approval_ref: "second",
              })
            ).status,
          ).toBe(200);
        }
        const state = () =>
          db.prepare("SELECT * FROM memories_and_rules WHERE id=?").bind(old.id).first();
        const before = await state();
        expect(before).toMatchObject({ status: later, is_active: 0 });
        const otherAudits = async () =>
          (
            await db
              .prepare(
                "SELECT * FROM audit_logs WHERE target_id=? AND event_type!='lesson.approved' ORDER BY id",
              )
              .bind(old.id)
              .all()
          ).results;
        const previousAudits = await otherAudits();
        if (later === "inactive")
          expect(previousAudits).toEqual(
            expect.arrayContaining([expect.objectContaining({ event_type: "lesson.deactivated" })]),
          );
        expect(
          (await req("POST", path + "/approve", { ...ap, approval_ref: "wrong" })).status,
        ).toBe(409);
        expect(
          (await req("POST", path + "/approve", { ...ap, expected_revision: old.revision + 1 }))
            .status,
        ).toBe(409);
        for (const status of [200, 409]) {
          expect((await req("POST", path + "/approve", ap)).status).toBe(status);
          expect(await state()).toEqual(before);
          expect(await otherAudits()).toEqual(previousAudits);
          expect(
            await db
              .prepare(
                "SELECT count(*) AS n FROM audit_logs WHERE event_type='lesson.approved' AND target_id=?",
              )
              .bind(old.id)
              .first("n"),
          ).toBe(1);
          expect(
            await db
              .prepare(
                "SELECT count(*) AS n, sum(exp_delta) AS total FROM exp_events WHERE event_type='lesson_approved' AND source_ref_type='lesson' AND source_ref_id=?",
              )
              .bind(old.id)
              .first(),
          ).toEqual({ n: 1, total: EXP_REWARDS.lessonApproved });
          expect(
            Number(
              await db
                .prepare("SELECT rpg_exp FROM ai_members WHERE id=?")
                .bind(f.memberId)
                .first("rpg_exp"),
            ) - baseline,
          ).toBe(EXP_REWARDS.lessonApproved);
        }
      }),
  );
  it.each(["inactive", "superseded"] as const)(
    "records the committed approval summary after the lesson becomes %s",
    async (later) =>
      using(async (f) => {
        const req = client(f),
          db = f.env.APP_DB,
          input = draft(f);
        const created = await req("POST", "/candidates", input);
        expect(created.status).toBe(201);
        const { lesson } = (await created.json()) as Detail;
        const path = "/candidates/" + lesson.id;
        const body = {
          expected_revision: lesson.revision,
          expected_sources: input.sources,
          approval_ref: "r5-original",
        };
        const approve = () => req("POST", path + "/approve", body);
        const balance = () =>
          db.prepare("SELECT rpg_exp FROM ai_members WHERE id=?").bind(f.memberId).first("rpg_exp");
        const baseline = Number(await balance());
        const state = () =>
          db
            .prepare("SELECT revision, status FROM memories_and_rules WHERE id=?")
            .bind(lesson.id)
            .first<{ revision: number; status: string }>();
        const summaries = () => auditSummaries(db, lesson.id, "lesson.approved");

        await db
          .prepare(`CREATE TRIGGER r5_approval BEFORE INSERT ON audit_logs
            WHEN NEW.event_type='lesson.approved' BEGIN SELECT RAISE(ABORT,'fixture'); END`)
          .run();
        const failed = await approve();
        expect(failed.status).toBe(503);
        expect(await failed.json()).toMatchObject({
          error: "approval_committed_followup_unconfirmed",
          lesson_id: lesson.id,
        });
        const committed = await state();
        expect(committed).toEqual({ revision: lesson.revision, status: "approved" });
        expect(await summaries()).toEqual([]);
        await db.prepare("DROP TRIGGER r5_approval").run();

        if (later === "inactive") {
          const res = await req("POST", "/" + lesson.id + "/deactivate", {
            expected_revision: lesson.revision,
          });
          expect(res.status).toBe(200);
        } else {
          const res = await req("POST", path + "/revise", {
            expected_revision: lesson.revision,
            title: "r5-replacement",
            proposed_by_type: "user",
            proposed_by_id: f.userId,
          });
          expect(res.status).toBe(201);
          const { successor } = (await res.json()) as { successor: LessonRow };
          const next = await req("POST", "/candidates/" + successor.id + "/approve", {
            ...body,
            expected_revision: successor.revision,
            approval_ref: "r5-successor",
          });
          expect(next.status).toBe(200);
        }
        const beforeRepair = await state();
        expect(beforeRepair).toEqual({ revision: lesson.revision, status: later });
        for (const code of [200, 409]) {
          expect((await approve()).status).toBe(code);
          expect(await summaries()).toEqual([committed]);
          expect(await state()).toEqual(beforeRepair);
          const credited = await db
            .prepare(
              "SELECT exp_delta FROM exp_events WHERE event_type='lesson_approved' AND source_ref_type='lesson' AND source_ref_id=? AND target_type='ai_member' AND target_id=?",
            )
            .bind(lesson.id, f.memberId)
            .all();
          expect(credited.results).toEqual([{ exp_delta: EXP_REWARDS.lessonApproved }]);
          expect(Number(await balance()) - baseline).toBe(EXP_REWARDS.lessonApproved);
        }
      }),
  );
  it("repairs the original draft revision summary after its successor has been approved", async () =>
    using(async (f) => {
      const req = client(f),
        db = f.env.APP_DB,
        input = draft(f);
      const created = await req("POST", "/candidates", input);
      expect(created.status).toBe(201);
      const { lesson: old } = (await created.json()) as Detail;
      const revise = () =>
        req("POST", "/candidates/" + old.id + "/revise", {
          expected_revision: old.revision,
          title: "r5-revised",
        });
      await db
        .prepare(`CREATE TRIGGER r5_revision BEFORE INSERT ON audit_logs
          WHEN NEW.event_type='lesson.revised' BEGIN SELECT RAISE(ABORT,'fixture'); END`)
        .run();
      const failed = await revise();
      expect(failed.status).toBe(503);
      const failure = (await failed.json()) as { error: string; lesson_id: string };
      expect(failure.error).toBe("revision_committed_audit_unconfirmed");
      const id = failure.lesson_id;
      const state = () =>
        db
          .prepare("SELECT revision, status FROM memories_and_rules WHERE id=?")
          .bind(id)
          .first<{ revision: number; status: string }>();
      const committed = await state();
      if (!committed) throw new Error("missing committed successor");
      expect(committed.status).toBe("draft");
      expect(committed.revision).toBe(1);
      const summaries = () => auditSummaries(db, id, "lesson.revised");
      expect(await summaries()).toEqual([]);
      await db.prepare("DROP TRIGGER r5_revision").run();
      const approved = await req("POST", "/candidates/" + id + "/approve", {
        expected_revision: committed.revision,
        expected_sources: input.sources,
        approval_ref: "r5-successor",
      });
      expect(approved.status).toBe(200);
      expect(await state()).toEqual({ revision: committed.revision, status: "approved" });

      const snapshot = async () =>
        Promise.all(
          [
            db.prepare("SELECT * FROM memories_and_rules ORDER BY id"),
            db.prepare("SELECT * FROM lesson_sources ORDER BY lesson_id, source_kind, source_id"),
            db
              .prepare(
                "SELECT * FROM audit_logs WHERE NOT (target_type IS 'lesson' AND target_id IS ? AND event_type IS 'lesson.revised') ORDER BY id",
              )
              .bind(id),
            db.prepare(
              "SELECT * FROM exp_events ORDER BY target_type, target_id, event_type, source_ref_type, source_ref_id, exp_delta",
            ),
            db.prepare("SELECT rpg_exp FROM ai_members WHERE id=?").bind(f.memberId),
          ].map(async (stmt) => (await stmt.all()).results),
        );
      const beforeRepair = await snapshot();
      for (let attempt = 0; attempt < 2; attempt++) {
        const repaired = await revise();
        expect(repaired.status).toBe(201);
        expect(await repaired.json()).toMatchObject({
          successor: { id, revision: committed.revision, status: "approved" },
        });
        expect(await summaries()).toEqual([committed]);
        expect(await snapshot()).toEqual(beforeRepair);
      }
    }));
  it("rejects pending predecessor after revision, preserves the source job, and audits both operations", async () =>
    using(async (f) => {
      const req = client(f),
        db = f.env.APP_DB;
      const make = await req("POST", "/candidates", draft(f));
      expect(make.status).toBe(201);
      const old = ((await make.json()) as { lesson: LessonRow }).lesson;
      const path = "/candidates/" + old.id;
      const rev = await req("POST", path + "/revise", {
        expected_revision: old.revision,
        title: "revision",
      });
      expect(rev.status).toBe(201);
      const { successor } = (await rev.json()) as { successor: LessonRow };
      const stale = await req("POST", path + "/approve", {
        expected_revision: old.revision,
        expected_sources: draft(f).sources,
        approval_ref: "old",
      });
      expect(stale.status).toBe(409);
      expect(
        (
          await req("POST", "/candidates/" + successor.id + "/reject", {
            expected_revision: successor.revision,
          })
        ).status,
      ).toBe(200);
      const events = await db
        .prepare("SELECT event_type FROM audit_logs WHERE target_id=? ORDER BY event_type")
        .bind(successor.id)
        .all();
      expect(events.results).toEqual([
        { event_type: "lesson.rejected" },
        { event_type: "lesson.revised" },
      ]);
    }));
});
