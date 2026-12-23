import { EXP_REWARDS } from "@ai-chat-app/shared";
import type { Context, Handler, Hono } from "hono";
import type { AppEnv } from "../env";
import { buildExpCreditStatements } from "../exp";
import {
  AUDIT_EVENT_TYPES,
  type AuditEventType,
  auditInsertStatement,
  auditInsertStatementGuarded,
} from "../observability/audit";
import {
  approveLesson,
  assertAllowedLessonTransition,
  type CreateLessonDraftInput,
  createLessonDraft,
  type DisplayedLessonSource,
  deactivateLesson,
  getLessonForAdmin,
  isLessonCategory,
  isLessonSourceKind,
  isLessonSourceType,
  LessonDataError,
  type LessonRow,
  lessonRowSqlCondition,
  listLessonSources,
  type ReviseLessonInput,
  rejectLesson,
  reviseLesson,
} from "./index";
import {
  assertEstablishedProposer,
  assertExpectedSources,
  resolveProposer,
  verifyRegisteredSourcesForApproval,
} from "./store";

type C = Context<AppEnv>;
type Obj = Record<string, unknown>;
function bad(reason: string): never {
  throw new LessonDataError("validation_error", reason, reason);
}
function conflict(reason: string): never {
  throw new LessonDataError("conflict", reason, reason);
}
function object(v: unknown): Obj {
  if (v === null || typeof v !== "object" || Array.isArray(v)) bad("invalid_object");
  return v as Obj;
}
function fields(o: Obj, allowed: string[]) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) bad("unexpected_field:" + k);
}
function str(v: unknown, name: string) {
  if (typeof v !== "string" || !v.trim()) bad(name + "_required");
  return v.trim();
}
function positive(v: unknown, name: string) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) bad(name + "_invalid");
  return v;
}
async function body(c: C): Promise<Obj> {
  let value: unknown;
  try {
    value = await c.req.json();
  } catch {
    return bad("invalid_json");
  }
  return object(value);
}
function wrap(fn: (c: C) => Promise<Response>): Handler<AppEnv> {
  return async (c) => {
    try {
      return await fn(c);
    } catch (e) {
      if (!(e instanceof LessonDataError)) throw e;
      const status = e.code === "not_found" ? 404 : e.code === "validation_error" ? 400 : 409;
      return c.json({ error: e.code, reason: e.reason }, status);
    }
  };
}
function id(c: C) {
  return str(c.req.param("id"), "id");
}
function actor(c: C) {
  return str(c.get("appUserId"), "authenticated_actor");
}

// D-6: fenced code examples are not headings/labels of the body.
export function checkG2Content(md: string) {
  const main = new Set<string>();
  const labels = new Set<string>();
  let fence = "";
  for (const line of md.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark)
        fence = "";
      continue;
    }
    if (mark) {
      fence = mark;
      continue;
    }
    const h = /^ {0,3}#{1,6}\s+(状況|起きたこと|次回のルール|根拠)(?:\s+#+)?\s*$/.exec(line);
    if (h) main.add(h[1] ?? "");
    const l =
      /^ {0,3}(?:[-*]\s+)?(?:\*\*)?(当てはまらない場面|従えたかの確認方法|確認方法)(?:\*\*)?\s*[：:]\s*\S/.exec(
        line,
      );
    if (l) labels.add(l[1] === "当てはまらない場面" ? "outside" : "check");
  }
  if (main.size !== 4 || labels.size !== 2) bad("content_structure_required");
}
function sources(v: unknown, allowEmpty = false): DisplayedLessonSource[] {
  if (!Array.isArray(v) || (!allowEmpty && !v.length)) bad("sources_required");
  return v.map((raw) => {
    const x = object(raw);
    if (!isLessonSourceKind(x.source_kind)) bad("invalid_source_kind");
    const source_id = str(x.source_id, "source_id");
    if (x.source_kind === "document") {
      fields(x, ["source_kind", "source_id", "source_revision"]);
      return {
        source_kind: "document",
        source_id,
        source_revision: positive(x.source_revision, "source_revision"),
      };
    }
    fields(x, ["source_kind", "source_id"]);
    return { source_kind: x.source_kind, source_id };
  });
}
function proposer(
  o: Obj,
): Pick<CreateLessonDraftInput, "proposed_by_type" | "proposed_by_id" | "proposed_by_member_id"> {
  const p: Pick<
    CreateLessonDraftInput,
    "proposed_by_type" | "proposed_by_id" | "proposed_by_member_id"
  > = {};
  if ("proposed_by_member_id" in o)
    p.proposed_by_member_id =
      o.proposed_by_member_id === null
        ? null
        : str(o.proposed_by_member_id, "proposed_by_member_id");
  if ("proposed_by_type" in o || "proposed_by_id" in o) {
    if (
      o.proposed_by_type !== "ai_member" &&
      o.proposed_by_type !== "user" &&
      o.proposed_by_type !== "system"
    )
      bad("invalid_proposer");
    assertEstablishedProposer(o.proposed_by_type);
    p.proposed_by_type = o.proposed_by_type;
    p.proposed_by_id = str(o.proposed_by_id, "proposed_by_id");
  }
  return p;
}
const editable = [
  "category",
  "title",
  "content_md",
  "source_type",
  "proposed_by_type",
  "proposed_by_id",
  "proposed_by_member_id",
  "sources",
  "apply_target",
  "apply_stage",
  "auto_include",
  "index_topic",
  "index_summary",
];
function edit(o: Obj): ReviseLessonInput {
  const r: ReviseLessonInput = proposer(o);
  if ("title" in o) r.title = str(o.title, "title");
  if ("content_md" in o) {
    r.content_md = str(o.content_md, "content_md");
    checkG2Content(r.content_md);
  }
  if ("source_type" in o) {
    if (!isLessonSourceType(o.source_type)) bad("invalid_source_type");
    r.source_type = o.source_type;
  }
  if ("category" in o) {
    if (!isLessonCategory(o.category)) bad("invalid_category");
    r.category = o.category;
  }
  for (const k of ["apply_target", "apply_stage", "index_topic", "index_summary"] as const) {
    if (k in o) r[k] = o[k] === null ? null : str(o[k], k);
  }
  if ("auto_include" in o) {
    if (typeof o.auto_include !== "boolean" && o.auto_include !== 0 && o.auto_include !== 1)
      bad("invalid_auto_include");
    r.auto_include = o.auto_include;
  }
  if ("expected_revision" in o)
    r.expected_revision = positive(o.expected_revision, "expected_revision");
  return r;
}
async function displayed(db: D1Database, lesson: LessonRow): Promise<DisplayedLessonSource[]> {
  const rows = await listLessonSources(db, lesson.id);
  return rows.map((s) => {
    if (s.source_kind === "document") {
      if (s.source_revision === null) conflict("document_source_revision_required");
      return {
        source_kind: "document",
        source_id: s.source_id,
        source_revision: s.source_revision,
      };
    }
    return { source_kind: s.source_kind, source_id: s.source_id };
  });
}
async function find(db: D1Database, lesson_id: string) {
  const r = await getLessonForAdmin(db, { access: "admin_internal", lesson_id });
  if (!r) throw new LessonDataError("not_found", "lesson_not_found", "Lesson not found");
  return r;
}
// Verify physical sources at the manual intake boundary. Approval still revalidates the complete set in SQL.
async function evidence(
  db: D1Database,
  scope: string,
  refs: DisplayedLessonSource[],
  type: CreateLessonDraftInput["source_type"],
) {
  if (!refs.length) bad("sources_required");
  let humanSource = false;
  let resultSource = false;
  for (const s of refs) {
    if (s.source_kind === "job") {
      const row = await db
        .prepare("SELECT status, result_message_id FROM ai_jobs WHERE id=? AND project_id=?")
        .bind(s.source_id, scope)
        .first<{ status: string; result_message_id: string | null }>();
      if (!row) conflict("source_missing_or_wrong_project");
      if (type !== "user_correction" && row.result_message_id && row.status === "completed") {
        const linked = await db
          .prepare(
            "SELECT m.id FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=? AND COALESCE(m.project_id,c.project_id)=?",
          )
          .bind(row.result_message_id, scope)
          .first();
        if (linked) resultSource = true;
      }
    } else if (s.source_kind === "document") {
      const row = await db
        .prepare(
          "SELECT d.id, d.doc_status FROM documents d WHERE d.id=? AND (d.project_id=? OR d.project_id IS NULL) AND d.revision=? AND d.doc_status!='archived' AND NOT EXISTS(SELECT 1 FROM documents n WHERE n.base_document_id=d.id AND n.doc_status='canonical')",
        )
        .bind(s.source_id, scope, s.source_revision)
        .first<{ id: string; doc_status: string }>();
      if (!row) conflict("document_missing_wrong_project_or_revision");
      if (type !== "user_correction" && row.doc_status === "canonical") resultSource = true;
    } else {
      const row = await db
        .prepare(
          "SELECT m.* FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=? AND COALESCE(m.project_id,c.project_id)=?",
        )
        .bind(s.source_id, scope)
        .first<Record<string, unknown>>();
      if (!row) conflict("source_missing_or_wrong_project");
      // Never infer human authorship from display names or message text.
      if (row.sender_type === "user") humanSource = true;
    }
  }
  // No authoritative machine-verification/reviewer provenance schema is in the packet.
  // Completed jobs and canonical documents alone cannot prove independent evidence.
  // The manual route accepts a human source; verification additionally needs a real output.
  // Unsupported machine-only/reviewer-only evidence fails closed, rather than inferring trust.
  if (!humanSource || (type === "verification" && !resultSource))
    bad("independent_evidence_required");
}
const approvalAuditSql = `SELECT 1 FROM audit_logs
  WHERE target_type='lesson' AND target_id=? AND event_type='lesson.approved'`;

// Audit the committed transition, not the status observed when repairing it later.
// A revision is immutable; revising creates a new row with its own revision.
function committedAuditSummary(eventType: AuditEventType, lesson: LessonRow) {
  const revision = lesson.revision;
  switch (eventType) {
    case AUDIT_EVENT_TYPES.lessonApproved:
      return { revision, status: "approved" };
    case AUDIT_EVENT_TYPES.lessonRevised:
      return { revision, status: "draft" };
    default:
      return { revision, status: lesson.status };
  }
}

function audit(
  db: D1Database,
  who: string,
  eventType: AuditEventType,
  lesson: LessonRow,
  at: string,
) {
  const entry = {
    actorType: "user",
    actorId: who,
    eventType,
    targetType: "lesson",
    targetId: lesson.id,
    summary: committedAuditSummary(eventType, lesson),
  } as const;
  return eventType === AUDIT_EVENT_TYPES.lessonApproved
    ? auditInsertStatementGuarded(db, entry, at, {
        sql: `NOT EXISTS (${approvalAuditSql})`,
        binds: [lesson.id],
      })
    : auditInsertStatement(db, entry, at);
}

// 遷移が確定済みのときの後始末は「欠けている監査行だけ」を一度だけ書く。
// 既存の監査行があるかどうかは再送時の完了判定に使い、書き込み自体も同じ条件で守る。
const lessonAuditSql = `SELECT 1 FROM audit_logs
  WHERE target_type='lesson' AND target_id=? AND event_type=?`;
const lessonAuditCountSql = `SELECT COUNT(*) AS n FROM audit_logs
  WHERE target_type='lesson' AND target_id=? AND event_type=?`;

async function auditRecorded(db: D1Database, lessonId: string, eventType: AuditEventType) {
  const n = await db.prepare(lessonAuditCountSql).bind(lessonId, eventType).first<number>("n");
  return (n ?? 0) > 0;
}

async function auditMissingTransition(
  db: D1Database,
  who: string,
  eventType: AuditEventType,
  lesson: LessonRow,
  at: string,
) {
  await auditInsertStatementGuarded(
    db,
    {
      actorType: "user",
      actorId: who,
      eventType,
      targetType: "lesson",
      targetId: lesson.id,
      summary: committedAuditSummary(eventType, lesson),
    },
    at,
    { sql: `NOT EXISTS (${lessonAuditSql})`, binds: [lesson.id, eventType] },
  ).run();
}

async function approvalFollowup(
  db: D1Database,
  who: string,
  row: LessonRow,
  at: string,
  retry: boolean,
) {
  const stmts = [audit(db, who, AUDIT_EVENT_TYPES.lessonApproved, row, at)];
  let check = db.prepare(approvalAuditSql).bind(row.id);
  if (row.proposed_by_type === "ai_member") {
    const member = row.proposed_by_id;
    if (!member) throw new Error("Missing approval credit target");
    const credit = {
      target_type: "ai_member",
      target_id: member,
      event_type: "lesson_approved",
      exp_delta: EXP_REWARDS.lessonApproved,
      source_ref_type: "lesson",
      source_ref_id: row.id,
    } as const;
    const receiptSql = `SELECT 1 FROM lesson_approval_receipts WHERE lesson_id=?`;
    const receipt = [row.id];
    const eventSql = `SELECT 1 FROM exp_events WHERE target_type='ai_member' AND target_id=?
      AND event_type='lesson_approved' AND exp_delta=? AND source_ref_type='lesson' AND source_ref_id=?`;
    const event = [member, credit.exp_delta, row.id];
    if (retry) {
      // A committed credit needs only the event insert, never another balance update.
      const [restoreEvent] = buildExpCreditStatements(db, [credit], at, {
        sql: `EXISTS (${receiptSql})`,
        binds: receipt,
      });
      if (restoreEvent) stmts.push(restoreEvent);
    }
    // Persist the per-lesson receipt in the same batch as the balance update.
    stmts.push(
      ...buildExpCreditStatements(db, [credit], at, {
        sql: `NOT EXISTS (${receiptSql})`,
        binds: receipt,
      }),
      db
        .prepare(
          `INSERT INTO lesson_approval_receipts (lesson_id, app_user_id, member_id, created_at)
           SELECT ?, ?, ?, ?
           WHERE EXISTS (${eventSql}) AND NOT EXISTS (${receiptSql})`,
        )
        .bind(row.id, who, member, at, ...event, ...receipt),
    );
    check = db.prepare(`${approvalAuditSql} AND EXISTS (${eventSql})`).bind(row.id, ...event);
  }
  // Read and repair in one batch. INSERT OR IGNORE alone cannot confirm the reward.
  const post = await db.batch([check, ...stmts, check]);
  if (!post.at(-1)?.results.length) throw new Error("Approval follow-up incomplete");
  return !post[0]?.results.length;
}

type FingerprintRef = {
  source_kind: string;
  source_id: string;
  source_revision?: number | null;
};

// Fixed tuple layout. Distinguish explicit null from an omitted edit; only source order is immaterial.
async function revisionFingerprint(
  row: LessonRow,
  r: ReviseLessonInput,
  refs: readonly FingerprintRef[],
) {
  const p = resolveProposer(r, row);
  const keys = refs.map((v) =>
    JSON.stringify([
      v.source_kind,
      v.source_id,
      v.source_kind === "document" ? (v.source_revision ?? null) : null,
    ]),
  );
  const values = [
    "lesson-revise-v1",
    r.title ?? row.title,
    r.content_md ?? row.content_md,
    r.category ?? row.category,
    r.source_type ?? row.source_type,
    r.apply_target === undefined ? row.apply_target : r.apply_target,
    r.apply_stage === undefined ? row.apply_stage : r.apply_stage,
    r.auto_include === undefined ? row.auto_include : Number(r.auto_include),
    r.index_topic === undefined ? row.index_topic : r.index_topic,
    r.index_summary === undefined ? row.index_summary : r.index_summary,
    p?.type ?? null,
    p?.id ?? null,
    keys.sort(),
  ];
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(values)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function writeRevisionReceipt(
  db: D1Database,
  original: string,
  fingerprint: string,
  successor: string,
) {
  await db
    .prepare(
      "INSERT INTO lesson_revision_receipts (original_id, input_fingerprint, successor_id) VALUES (?, ?, ?)",
    )
    .bind(original, fingerprint, successor)
    .run();
}

async function committedRevision(db: D1Database, old: LessonRow, fingerprint: string) {
  const receipt = await db
    .prepare(
      "SELECT successor_id FROM lesson_revision_receipts WHERE original_id=? AND input_fingerprint=?",
    )
    .bind(old.id, fingerprint)
    .first<{ successor_id: string }>();
  if (receipt) {
    const row = await find(db, receipt.successor_id);
    if (row.revised_from_id !== old.id) conflict("revision_receipt_target_mismatch");
    return { row, hasReceipt: true };
  }
  // Receipt insertion may itself have failed. Never infer ownership from latest draft/replaced_by_id.
  const missing = await db
    .prepare(`SELECT m.* FROM memories_and_rules m WHERE m.revised_from_id=? AND ${lessonRowSqlCondition("m")}
      AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.target_type='lesson' AND a.target_id=m.id AND a.event_type=?)
      AND NOT EXISTS (SELECT 1 FROM lesson_revision_receipts rr WHERE rr.successor_id=m.id)`)
    .bind(old.id, AUDIT_EVENT_TYPES.lessonRevised)
    .all<LessonRow>();
  let match: LessonRow | null = null;
  for (const candidate of missing.results) {
    if (candidate.proposed_by_type === "system") continue;
    const refs = await listLessonSources(db, candidate.id);
    if ((await revisionFingerprint(candidate, {}, refs)) !== fingerprint) continue;
    if (match) conflict("revision_recovery_ambiguous");
    match = candidate;
  }
  return match ? { row: match, hasReceipt: false } : null;
}

export function registerLessonRoutes(
  app: Hono<AppEnv>,
  { now = Date.now }: { now?: () => number } = {},
) {
  const p = "/api/v1/lessons";
  app.post(
    p + "/candidates",
    wrap(async (c) => {
      actor(c);
      const db = c.env.APP_DB,
        o = await body(c);
      fields(o, [...editable, "scope_id"]);
      const r = edit(o),
        scope_id = str(o.scope_id, "scope_id");
      const refs = sources(o.sources);
      if (!r.source_type || !r.content_md || !r.title) bad("required_draft_fields");
      if (!r.proposed_by_id && !r.proposed_by_member_id) bad("proposer_required");
      await evidence(db, scope_id, refs, r.source_type);
      const lesson = await createLessonDraft(
        db,
        {
          ...r,
          scope_id,
          title: r.title,
          content_md: r.content_md,
          source_type: r.source_type,
          sources: refs,
        },
        { now },
      );
      return c.json({ lesson }, 201);
    }),
  );
  app.get(
    p + "/candidates",
    wrap(async (c) => {
      actor(c);
      const db = c.env.APP_DB;
      const { results } = await db
        .prepare(
          "SELECT * FROM memories_and_rules WHERE status='draft' AND " +
            lessonRowSqlCondition() +
            " ORDER BY created_at,id",
        )
        .all<LessonRow>();
      const candidates = [];
      for (const lesson of results) {
        try {
          candidates.push({ lesson, expected_sources: await displayed(db, lesson) });
        } catch (error) {
          if (!(error instanceof LessonDataError)) throw error;
          candidates.push({ lesson, expected_sources: null, source_error: error.reason });
        }
      }
      return c.json({ candidates });
    }),
  );
  app.get(
    p + "/candidates/:id",
    wrap(async (c) => {
      actor(c);
      const db = c.env.APP_DB,
        lesson = await find(db, id(c));
      if (lesson.status !== "draft") conflict("not_pending");
      return c.json({ lesson, expected_sources: await displayed(db, lesson) });
    }),
  );
  app.post(
    p + "/candidates/:id/approve",
    wrap(async (c) => {
      const who = actor(c),
        db = c.env.APP_DB,
        lessonId = id(c),
        o = await body(c);
      fields(o, ["expected_revision", "expected_sources", "approval_ref"]);
      const refs = sources(o.expected_sources, true);
      const candidate = await find(db, lessonId);
      const approval_ref = str(o.approval_ref, "approval_ref"),
        expected_revision = positive(o.expected_revision, "expected_revision");
      if (!isLessonSourceType(candidate.source_type) || !candidate.scope_id) bad("invalid_lesson");
      checkG2Content(candidate.content_md);
      assertEstablishedProposer(candidate.proposed_by_type);
      const retry =
        (candidate.status === "approved" ||
          candidate.status === "inactive" ||
          candidate.status === "superseded") &&
        candidate.approved_at !== null &&
        candidate.approved_by === who &&
        candidate.approval_ref === approval_ref &&
        expected_revision === candidate.revision;
      if (!retry) {
        assertAllowedLessonTransition(candidate.status, "approved");
      }
      if (expected_revision !== candidate.revision) conflict("revision_mismatch");
      const registered = await listLessonSources(db, lessonId);
      assertExpectedSources(candidate, registered, refs);
      if (!retry) {
        try {
          await evidence(db, candidate.scope_id, refs, candidate.source_type);
        } catch (error) {
          // Prefer G1's precise source conflict over a generic intake error.
          if (error instanceof LessonDataError) {
            await verifyRegisteredSourcesForApproval(db, candidate, registered, refs);
          }
          throw error;
        }
      }
      const result = retry
        ? { lesson: candidate, superseded: null }
        : await approveLesson(
            db,
            lessonId,
            { approved_by: who, expected_revision, expected_sources: refs, approval_ref },
            { now },
          );
      let repaired: boolean;
      try {
        repaired = await approvalFollowup(
          db,
          who,
          result.lesson,
          new Date(now()).toISOString(),
          retry,
        );
      } catch {
        return c.json(
          { error: "approval_committed_followup_unconfirmed", lesson_id: lessonId, approved: true },
          503,
        );
      }
      if (retry && !repaired) assertAllowedLessonTransition(candidate.status, "approved");
      return c.json(result);
    }),
  );
  app.post(
    p + "/candidates/:id/revise",
    wrap(async (c) => {
      const db = c.env.APP_DB,
        who = actor(c),
        o = await body(c),
        lessonId = id(c);
      fields(o, [...editable, "expected_revision"]);
      const r = edit(o),
        old = await find(db, lessonId);
      assertEstablishedProposer(old.proposed_by_type);
      const expectedRevision = positive(o.expected_revision, "expected_revision");
      if (expectedRevision !== old.revision) conflict("revision_mismatch");
      const sourceType = r.source_type ?? old.source_type;
      if (!isLessonSourceType(sourceType) || !old.scope_id) bad("invalid_lesson");
      checkG2Content(r.content_md ?? old.content_md);

      // Raw registered evidence is immutable input, not a fresh display or a current-document check.
      const explicit = "sources" in o ? sources(o.sources) : null;
      const inputRefs = explicit ?? (await listLessonSources(db, old.id));
      const fingerprint = await revisionFingerprint(old, r, inputRefs);
      const hit = await committedRevision(db, old, fingerprint);
      if (hit) {
        try {
          if (!hit.hasReceipt) await writeRevisionReceipt(db, old.id, fingerprint, hit.row.id);
          if (!(await auditRecorded(db, hit.row.id, AUDIT_EVENT_TYPES.lessonRevised))) {
            await auditMissingTransition(
              db,
              who,
              AUDIT_EVENT_TYPES.lessonRevised,
              hit.row,
              new Date(now()).toISOString(),
            );
          }
        } catch {
          return c.json(
            { error: "revision_committed_audit_unconfirmed", lesson_id: hit.row.id },
            503,
          );
        }
        return c.json({ original: old, successor: hit.row }, 201);
      }
      const refs = explicit ?? (await displayed(db, old));
      await evidence(db, old.scope_id, refs, sourceType);
      const result = await reviseLesson(
        db,
        lessonId,
        { ...r, sources: refs, expected_revision: expectedRevision },
        { now },
      );
      try {
        await writeRevisionReceipt(db, old.id, fingerprint, result.successor.id);
        await auditMissingTransition(
          db,
          who,
          AUDIT_EVENT_TYPES.lessonRevised,
          result.successor,
          new Date(now()).toISOString(),
        );
      } catch {
        return c.json(
          { error: "revision_committed_audit_unconfirmed", lesson_id: result.successor.id },
          503,
        );
      }
      return c.json(result, 201);
    }),
  );
  for (const op of ["reject", "deactivate"] as const) {
    const path = op === "reject" ? p + "/candidates/:id/reject" : p + "/:id/deactivate";
    const eventType =
      op === "reject" ? AUDIT_EVENT_TYPES.lessonRejected : AUDIT_EVENT_TYPES.lessonDeactivated;
    const committedStatus = op === "reject" ? "rejected" : "inactive";
    app.post(
      path,
      wrap(async (c) => {
        const db = c.env.APP_DB,
          who = actor(c),
          o = await body(c);
        fields(o, ["expected_revision"]);
        const opts = { now, expected_revision: positive(o.expected_revision, "expected_revision") };
        const current = await find(db, id(c));
        // A committed transition cannot run again; complete only its missing audit row.
        if (
          current.status === committedStatus &&
          opts.expected_revision === current.revision &&
          !(await auditRecorded(db, current.id, eventType))
        ) {
          try {
            await auditMissingTransition(
              db,
              who,
              eventType,
              current,
              new Date(now()).toISOString(),
            );
          } catch {
            return c.json(
              { error: "transition_committed_audit_unconfirmed", lesson_id: current.id },
              503,
            );
          }
          return c.json({ lesson: current });
        }
        const row = await (op === "reject" ? rejectLesson : deactivateLesson)(db, id(c), opts);
        try {
          await audit(db, who, eventType, row, new Date(now()).toISOString()).run();
        } catch {
          return c.json(
            { error: "transition_committed_audit_unconfirmed", lesson_id: row.id },
            503,
          );
        }
        return c.json({ lesson: row });
      }),
    );
  }
}
