import { generateUuidV7 } from "@ai-chat-app/shared";
import { lessonRowSqlCondition } from "./state";
import { getLessonRowInternal } from "./store";
import {
  isLessonClaimDecision,
  isLessonOutcome,
  isLessonReaderType,
  isLessonReferenceKind,
  isLessonUsageStatus,
  type LessonClaimSelectionRow,
  type LessonClockOptions,
  LessonDataError,
  type LessonFlag,
  type LessonOutcomeRow,
  type LessonReferenceKind,
  type LessonReferenceRow,
  type LessonRow,
  type LessonUsageStatus,
  type LessonUsageSummary,
  type RecordClaimSelectionInput,
  type RecordLessonOutcomeInput,
  type RecordLessonReferenceInput,
  type UsageWriteResult,
} from "./types";

function newUsageId(timestampMs: number): string {
  return generateUuidV7({
    timestampMs,
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
}

function resolveNow(options?: LessonClockOptions): { timestampMs: number; nowIso: string } {
  const timestampMs = (options?.now ?? Date.now)();
  return { timestampMs, nowIso: new Date(timestampMs).toISOString() };
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new LessonDataError(
      "validation_error",
      `${field}_required`,
      `${field} must be a non-empty string`,
      { field },
    );
  }
  return value.trim();
}

function optionalTrimmedString(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new LessonDataError(
      "validation_error",
      `${field}_invalid`,
      `${field} must be a positive safe integer`,
      { field, value },
    );
  }
  return value;
}

function requireNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new LessonDataError(
      "validation_error",
      `${field}_invalid`,
      `${field} must be a non-negative safe integer`,
      { field, value },
    );
  }
  return value;
}

function normalizeNullableFlag(
  value: boolean | LessonFlag | null | undefined,
  field: string,
): LessonFlag | null {
  if (value === undefined || value === null) return null;
  if (value === false || value === 0) return 0;
  if (value === true || value === 1) return 1;
  throw new LessonDataError("validation_error", `${field}_invalid`, `${field} must be 0 or 1`, {
    field,
  });
}

function normalizeFlag(value: boolean | LessonFlag | undefined, field: string): LessonFlag {
  return normalizeNullableFlag(value ?? 0, field) ?? 0;
}

async function requireLessonWithMatchingRevision(
  db: D1Database,
  lessonId: string,
  lessonRevision: number,
): Promise<LessonRow> {
  const lesson = await getLessonRowInternal(db, lessonId);
  if (!lesson) {
    throw new LessonDataError("not_found", "lesson_not_found", `Lesson '${lessonId}' not found`, {
      lesson_id: lessonId,
    });
  }
  if (lesson.revision !== lessonRevision) {
    throw new LessonDataError(
      "validation_error",
      "lesson_revision_mismatch",
      `lesson_revision ${lessonRevision} does not match lesson '${lessonId}' revision ${lesson.revision}`,
      {
        lesson_id: lessonId,
        expected_revision: lesson.revision,
        actual_revision: lessonRevision,
      },
    );
  }
  return lesson;
}

async function getJobCanonicalGeneration(db: D1Database, jobId: string): Promise<number | null> {
  const job = await db
    .prepare("SELECT attempt_generation FROM ai_jobs WHERE id = ?")
    .bind(jobId)
    .first<{ attempt_generation: number }>();
  return job ? job.attempt_generation : null;
}

type NotRecorded = Extract<UsageWriteResult<never>, { recorded: false }>;
async function explainRefused(
  db: D1Database,
  jobId: string | null,
  gen: number | null,
  duplicate: D1PreparedStatement,
  eventKey = false,
): Promise<NotRecorded> {
  // 重複とみなすのは実際に一意キーの行がある時だけ（競合を成功扱いしない）。
  const exists = await duplicate.first<{ hit: number }>();
  if (eventKey && exists) return { recorded: false, reason: "duplicate", row: null };
  if (jobId !== null && gen !== null) {
    const canonical = await getJobCanonicalGeneration(db, jobId);
    if (canonical === null) return { recorded: false, reason: "job_not_found", row: null };
    if (gen !== canonical)
      return {
        recorded: false,
        reason: gen < canonical ? "stale_generation" : "future_generation",
        row: null,
      };
  }
  if (exists) return { recorded: false, reason: "duplicate", row: null };
  throw new LessonDataError(
    "conflict",
    "usage_write_not_confirmed",
    "Write not confirmed and matching row absent",
  );
}

/**
 * Claim-only audit statements. The caller passes the existing, newly
 * generated claim identity; this code neither creates nor exports it.
 * All fields come from the authorized job and recall snapshot, not a request.
 */
type ClaimAuditStatementInput = {
  id: string;
  lesson_id: string;
  lesson_revision: number;
  job_id: string;
  attempt_generation: number;
  lease_token: string;
  project_id: string;
  conversation_id: string;
  member_id: string;
  now_iso: string;
};

function claimAuditGuard(input: ClaimAuditStatementInput): {
  sql: string;
  binds: unknown[];
} {
  // Retain the original row identification/version guard and constrain it to
  // the approved, currently eligible project and the exact existing claim.
  // Never normalize, persist, or log the opaque ownership value.
  const fields = [
    input.id,
    input.lesson_id,
    input.job_id,
    input.lease_token,
    input.project_id,
    input.conversation_id,
    input.member_id,
    input.now_iso,
  ];
  if (fields.some((value) => typeof value !== "string" || value.trim().length === 0)) {
    throw new Error("invalid_claim_lesson_audit_input");
  }
  requirePositiveInt(input.lesson_revision, "lesson_revision");
  requirePositiveInt(input.attempt_generation, "attempt_generation");
  return {
    sql: `EXISTS (
      SELECT 1 FROM memories_and_rules m
      WHERE m.id = ? AND m.revision = ? AND ${lessonRowSqlCondition("m")}
        AND m.scope_type = 'project' AND m.scope_id = ?
        AND m.status = 'approved' AND m.is_active = 1
    )
    AND EXISTS (
      SELECT 1 FROM ai_jobs j
      JOIN conversations c ON c.id = j.conversation_id
      JOIN messages origin ON origin.id = j.message_id
        AND origin.conversation_id = c.id AND origin.project_id = c.project_id
      JOIN projects p ON p.id = c.project_id AND p.status = 'active'
      JOIN project_members pm
        ON pm.project_id = p.id AND pm.member_id = j.target_member_id AND pm.is_active = 1
      JOIN ai_members mem ON mem.id = j.target_member_id AND mem.is_archived = 0
      WHERE j.id = ? AND j.attempt_generation = ?
        AND j.status = 'running' AND j.lease_token = ?
        AND j.conversation_id = ? AND j.target_member_id = ?
        AND c.scope_type IN ('project_stream', 'thread') AND c.project_id = ?
        AND (j.project_id IS NULL OR j.project_id = c.project_id)
    )`,
    binds: [
      input.lesson_id,
      input.lesson_revision,
      input.project_id,
      input.job_id,
      input.attempt_generation,
      input.lease_token,
      input.conversation_id,
      input.member_id,
      input.project_id,
    ],
  };
}

/**
 * Build exactly one statement for an atomic claim batch, after its job UPDATE.
 * An unmet guard maps to NULL in the NOT NULL selection_reason column in
 * migration 0007. Plain VALUES + OR ABORT makes either that guard or a unique-key
 * collision a statement exception, never an ignored zero-row write.
 * Standalone recordClaimSelection retains its original idempotent behavior.
 */
export function buildClaimLessonSelectionStatement(
  db: D1Database,
  input: ClaimAuditStatementInput & {
    decision: "selected" | "excluded";
  },
): D1PreparedStatement {
  const guard = claimAuditGuard(input);
  if (input.decision !== "selected" && input.decision !== "excluded") {
    throw new Error("invalid_claim_lesson_selection");
  }
  const reason = input.decision === "selected" ? "auto_selected" : "over_auto_cap";
  return db
    .prepare(
      `INSERT OR ABORT INTO lesson_claim_selections (
       id, lesson_id, lesson_revision, job_id, attempt_generation,
       decision, selection_reason, is_relevant, created_at
     ) VALUES (?, ?, ?, ?, ?, ?,
       CASE WHEN ${guard.sql}
         AND NOT EXISTS (
           SELECT 1 FROM lesson_claim_selections
           WHERE lesson_id = ? AND job_id = ? AND attempt_generation = ?
         )
       THEN ? ELSE NULL END, NULL, ?)
     RETURNING *`,
    )
    .bind(
      input.id,
      input.lesson_id,
      input.lesson_revision,
      input.job_id,
      input.attempt_generation,
      input.decision,
      ...guard.binds,
      input.lesson_id,
      input.job_id,
      input.attempt_generation,
      reason,
      input.now_iso,
    );
}

/**
 * Analogous claim-only auto-presented statement. reader_type is an explicit
 * NOT NULL column (not merely a SQLite text primary key). The project ID
 * passed from assembly is required to match the approved lesson's own scope.
 * No new ownership value is saved in the audit row or exposed in an error.
 * Standalone recordLessonReference remains unchanged.
 */
export function buildClaimLessonPresentationStatement(
  db: D1Database,
  input: ClaimAuditStatementInput,
): D1PreparedStatement {
  const guard = claimAuditGuard(input);
  return db
    .prepare(
      `INSERT OR ABORT INTO lesson_references (
       id, lesson_id, lesson_revision, lesson_project_id, reference_kind,
       job_id, attempt_generation, conversation_id, read_event_id, reader_type,
       reader_id, referenced_at, created_at
     ) VALUES (?, ?, ?, ?, 'auto_presented', ?, ?, ?, NULL,
       CASE WHEN ${guard.sql}
         AND NOT EXISTS (
           SELECT 1 FROM lesson_references
           WHERE lesson_id = ? AND job_id = ? AND reference_kind = 'auto_presented'
             AND attempt_generation = ?
         )
       THEN 'ai_member' ELSE NULL END, ?, ?, ?)
     RETURNING *`,
    )
    .bind(
      input.id,
      input.lesson_id,
      input.lesson_revision,
      input.project_id,
      input.job_id,
      input.attempt_generation,
      input.conversation_id,
      ...guard.binds,
      input.lesson_id,
      input.job_id,
      input.attempt_generation,
      input.member_id,
      input.now_iso,
      input.now_iso,
    );
}

/**
 * 改訂9 (§30): index-only claims write no audit rows, so re-confirm the
 * recipient's authorization inside the same batch instead. Writing the
 * current status back only when the guard holds; otherwise NULL violates
 * the NOT NULL status column and the whole batch (claim included) rolls
 * back. No rows are written to any audit table.
 */
export function buildClaimLessonRecheckStatement(
  db: D1Database,
  input: {
    job_id: string;
    attempt_generation: number;
    lease_token: string;
    project_id: string;
    conversation_id: string;
    member_id: string;
  },
): D1PreparedStatement {
  const fields = [
    input.job_id,
    input.lease_token,
    input.project_id,
    input.conversation_id,
    input.member_id,
  ];
  if (
    fields.some((value) => typeof value !== "string" || value.trim().length === 0) ||
    !Number.isSafeInteger(input.attempt_generation) ||
    input.attempt_generation < 1
  ) {
    throw new Error("invalid_claim_lesson_recheck_input");
  }
  return db
    .prepare(
      `UPDATE ai_jobs
     SET status = CASE WHEN EXISTS (
       SELECT 1 FROM ai_jobs j
       JOIN conversations c ON c.id = j.conversation_id
       JOIN messages origin ON origin.id = j.message_id
         AND origin.conversation_id = c.id AND origin.project_id = c.project_id
       JOIN projects p ON p.id = c.project_id AND p.status = 'active'
       JOIN project_members pm
         ON pm.project_id = p.id AND pm.member_id = j.target_member_id AND pm.is_active = 1
       JOIN ai_members mem ON mem.id = j.target_member_id AND mem.is_archived = 0
       WHERE j.id = ? AND j.attempt_generation = ?
         AND j.status = 'running' AND j.lease_token = ?
         AND j.conversation_id = ? AND j.target_member_id = ?
         AND c.scope_type IN ('project_stream', 'thread') AND c.project_id = ?
         AND (j.project_id IS NULL OR j.project_id = c.project_id)
     ) THEN status ELSE NULL END
     WHERE id = ? AND attempt_generation = ? AND lease_token = ?`,
    )
    .bind(
      input.job_id,
      input.attempt_generation,
      input.lease_token,
      input.conversation_id,
      input.member_id,
      input.project_id,
      input.job_id,
      input.attempt_generation,
      input.lease_token,
    );
}

/**
 * 利用記録①（claim 時）：ジョブID・試行世代・教訓IDと版・選定／選外とその理由を記録する（v0.9 §6①・④）。
 * - 義務6: lesson_revision が教訓行の実在 revision と一致しなければ拒否する。
 * - 同一 (lesson_id, job_id, attempt_generation) の再送は duplicate として無視する。
 * - ジョブの不存在・未来／旧世代は別理由で不記録。正規世代と一致する初回だけ挿入する。
 */
export async function recordClaimSelection(
  db: D1Database,
  input: RecordClaimSelectionInput,
  options?: LessonClockOptions,
): Promise<UsageWriteResult<LessonClaimSelectionRow>> {
  const lessonId = requireNonEmptyString(input.lesson_id, "lesson_id");
  const lessonRevision = requirePositiveInt(input.lesson_revision, "lesson_revision");
  const jobId = requireNonEmptyString(input.job_id, "job_id");
  const attemptGeneration = requireNonNegativeInt(input.attempt_generation, "attempt_generation");
  if (!isLessonClaimDecision(input.decision)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_decision",
      "decision must be 'selected' or 'excluded'",
      { decision: input.decision },
    );
  }
  const selectionReason = requireNonEmptyString(input.selection_reason, "selection_reason");
  const isRelevant = normalizeNullableFlag(input.is_relevant, "is_relevant");

  await requireLessonWithMatchingRevision(db, lessonId, lessonRevision);

  const { timestampMs, nowIso } = resolveNow(options);
  const id = newUsageId(timestampMs);

  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO lesson_claim_selections (
         id, lesson_id, lesson_revision, job_id, attempt_generation,
         decision, selection_reason, is_relevant, created_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM memories_and_rules m
         WHERE m.id = ? AND m.revision = ? AND ${lessonRowSqlCondition("m")}
       )
         AND EXISTS (
           SELECT 1 FROM ai_jobs j
           WHERE j.id = ? AND j.attempt_generation = ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM lesson_claim_selections
           WHERE lesson_id = ? AND job_id = ? AND attempt_generation = ?
         )
       RETURNING *`,
    )
    .bind(
      id,
      lessonId,
      lessonRevision,
      jobId,
      attemptGeneration,
      input.decision,
      selectionReason,
      isRelevant,
      nowIso,
      lessonId,
      lessonRevision,
      jobId,
      attemptGeneration,
      lessonId,
      jobId,
      attemptGeneration,
    )
    .first<LessonClaimSelectionRow>();

  if (inserted) {
    return { recorded: true, reason: "recorded", row: inserted };
  }

  return explainRefused(
    db,
    jobId,
    attemptGeneration,
    db
      .prepare(
        "SELECT 1 AS hit FROM lesson_claim_selections WHERE lesson_id = ? AND job_id = ? AND attempt_generation = ?",
      )
      .bind(lessonId, jobId, attemptGeneration),
  );
}

export async function listClaimSelections(
  db: D1Database,
  filter: { lesson_id?: string; job_id?: string; attempt_generation?: number },
): Promise<LessonClaimSelectionRow[]> {
  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (filter.lesson_id !== undefined) {
    clauses.push("lesson_id = ?");
    binds.push(filter.lesson_id);
  }
  if (filter.job_id !== undefined) {
    clauses.push("job_id = ?");
    binds.push(filter.job_id);
  }
  if (filter.attempt_generation !== undefined) {
    clauses.push("attempt_generation = ?");
    binds.push(filter.attempt_generation);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const { results } = await db
    .prepare(
      `SELECT * FROM lesson_claim_selections ${where}
       ORDER BY created_at ASC, attempt_generation ASC, id ASC`,
    )
    .bind(...binds)
    .all<LessonClaimSelectionRow>();
  return results;
}

/**
 * 利用記録②（提示・参照時）：自動提示／目次からの本文取得／相談での閲覧を区別し、
 * 誰が・いつ・どの相談で・どの版を読んだかを記録する（v0.9 §6②・④、§13）。
 * - 義務6:
 *   - lesson_revision が教訓行の revision と一致しなければ拒否する。
 *   - lesson_project_id は教訓行から導出し、呼出側が異なる値を渡したら拒否する。
 *   - consultation_read は conversation_id と read_event_id を必須とし、同一 read_event_id 再送は初回の referenced_at・結果を維持して duplicate を返す。
 */
export async function recordLessonReference(
  db: D1Database,
  input: RecordLessonReferenceInput,
  options?: LessonClockOptions,
): Promise<UsageWriteResult<LessonReferenceRow>> {
  const lessonId = requireNonEmptyString(input.lesson_id, "lesson_id");
  const lessonRevision = requirePositiveInt(input.lesson_revision, "lesson_revision");
  if (!isLessonReferenceKind(input.reference_kind)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_reference_kind",
      "reference_kind must be 'auto_presented', 'index_opened', or 'consultation_read'",
      { reference_kind: input.reference_kind },
    );
  }
  if (!isLessonReaderType(input.reader_type)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_reader_type",
      "reader_type must be 'ai_member', 'user', or 'system'",
      { reader_type: input.reader_type },
    );
  }
  const readerId = requireNonEmptyString(input.reader_id, "reader_id");
  const jobId = optionalTrimmedString(input.job_id);
  const attemptGeneration =
    input.attempt_generation === undefined || input.attempt_generation === null
      ? null
      : requireNonNegativeInt(input.attempt_generation, "attempt_generation");

  if ((jobId === null) !== (attemptGeneration === null)) {
    throw new LessonDataError(
      "validation_error",
      "job_and_generation_pair_required",
      "job_id and attempt_generation must either both be set or both be null",
      { job_id: jobId, attempt_generation: attemptGeneration },
    );
  }
  if (input.reference_kind !== "consultation_read" && jobId === null) {
    throw new LessonDataError(
      "validation_error",
      "job_id_required",
      `job_id and attempt_generation are required for reference_kind '${input.reference_kind}'`,
      { reference_kind: input.reference_kind },
    );
  }

  let conversationId = optionalTrimmedString(input.conversation_id);
  let readEventId = optionalTrimmedString(input.read_event_id);
  if (input.reference_kind === "consultation_read") {
    conversationId = requireNonEmptyString(input.conversation_id, "conversation_id");
    readEventId = requireNonEmptyString(input.read_event_id, "read_event_id");
  }

  const lesson = await requireLessonWithMatchingRevision(db, lessonId, lessonRevision);
  const derivedProjectId = lesson.scope_type === "project" ? lesson.scope_id : null;

  if (input.lesson_project_id !== undefined) {
    const providedProjectId = optionalTrimmedString(input.lesson_project_id);
    if (providedProjectId !== derivedProjectId) {
      throw new LessonDataError(
        "validation_error",
        "lesson_project_id_mismatch",
        `lesson_project_id '${providedProjectId ?? "null"}' does not match lesson '${lessonId}' project '${derivedProjectId ?? "null"}'`,
        {
          lesson_id: lessonId,
          expected_project_id: derivedProjectId,
          provided_project_id: providedProjectId,
        },
      );
    }
  }

  const { timestampMs, nowIso } = resolveNow(options);
  const referencedAt =
    input.referenced_at !== undefined
      ? requireNonEmptyString(input.referenced_at, "referenced_at")
      : nowIso;
  const id = newUsageId(timestampMs);

  if (
    input.reference_kind !== "consultation_read" &&
    jobId !== null &&
    attemptGeneration !== null
  ) {
    const inserted = await db
      .prepare(
        `INSERT OR IGNORE INTO lesson_references (
           id, lesson_id, lesson_revision, lesson_project_id,
           reference_kind, job_id, attempt_generation, conversation_id, read_event_id,
           reader_type, reader_id, referenced_at, created_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM memories_and_rules m
           WHERE m.id = ? AND m.revision = ? AND ${lessonRowSqlCondition("m")}
         )
           AND EXISTS (
           SELECT 1 FROM ai_jobs j
           WHERE j.id = ? AND j.attempt_generation = ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM lesson_references
             WHERE lesson_id = ? AND job_id = ? AND reference_kind = ? AND attempt_generation = ?
           )
         RETURNING *`,
      )
      .bind(
        id,
        lessonId,
        lessonRevision,
        derivedProjectId,
        input.reference_kind,
        jobId,
        attemptGeneration,
        conversationId,
        readEventId,
        input.reader_type,
        readerId,
        referencedAt,
        nowIso,
        lessonId,
        lessonRevision,
        jobId,
        attemptGeneration,
        lessonId,
        jobId,
        input.reference_kind,
        attemptGeneration,
      )
      .first<LessonReferenceRow>();

    if (inserted) {
      return { recorded: true, reason: "recorded", row: inserted };
    }

    return explainRefused(
      db,
      jobId,
      attemptGeneration,
      db
        .prepare(
          "SELECT 1 AS hit FROM lesson_references WHERE lesson_id = ? AND job_id = ? AND attempt_generation = ? AND reference_kind = ?",
        )
        .bind(lessonId, jobId, attemptGeneration, input.reference_kind),
    );
  }

  // consultation_read は閲覧イベントで一意。ジョブ付きなら挿入時にのみ正本の現世代を照合。
  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO lesson_references (
         id, lesson_id, lesson_revision, lesson_project_id,
         reference_kind, job_id, attempt_generation, conversation_id, read_event_id,
         reader_type, reader_id, referenced_at, created_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM memories_and_rules m
         WHERE m.id = ? AND m.revision = ? AND ${lessonRowSqlCondition("m")}
       )
       AND (? IS NULL OR EXISTS (SELECT 1 FROM ai_jobs j WHERE j.id = ? AND j.attempt_generation = ?))
       RETURNING *`,
    )
    .bind(
      id,
      lessonId,
      lessonRevision,
      derivedProjectId,
      input.reference_kind,
      jobId,
      attemptGeneration,
      conversationId,
      readEventId,
      input.reader_type,
      readerId,
      referencedAt,
      nowIso,
      lessonId,
      lessonRevision,
      jobId,
      jobId,
      attemptGeneration,
    )
    .first<LessonReferenceRow>();

  if (inserted) {
    return { recorded: true, reason: "recorded", row: inserted };
  }
  return explainRefused(
    db,
    jobId,
    attemptGeneration,
    db
      .prepare(
        "SELECT 1 AS hit FROM lesson_references WHERE reference_kind = 'consultation_read' AND lesson_id = ? AND conversation_id = ? AND read_event_id = ?",
      )
      .bind(lessonId, conversationId, readEventId),
    true,
  );
}

export async function listLessonReferences(
  db: D1Database,
  filter: {
    lesson_id?: string;
    job_id?: string;
    conversation_id?: string;
    reference_kind?: LessonReferenceKind;
  },
): Promise<LessonReferenceRow[]> {
  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (filter.lesson_id !== undefined) {
    clauses.push("lesson_id = ?");
    binds.push(filter.lesson_id);
  }
  if (filter.job_id !== undefined) {
    clauses.push("job_id = ?");
    binds.push(filter.job_id);
  }
  if (filter.conversation_id !== undefined) {
    clauses.push("conversation_id = ?");
    binds.push(filter.conversation_id);
  }
  if (filter.reference_kind !== undefined) {
    clauses.push("reference_kind = ?");
    binds.push(filter.reference_kind);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const { results } = await db
    .prepare(`SELECT * FROM lesson_references ${where} ORDER BY referenced_at ASC, id ASC`)
    .bind(...binds)
    .all<LessonReferenceRow>();
  return results;
}

/**
 * 利用記録③（終了・検証時）：利用の有無・従えたか・結果を別々に記録する（v0.9 §6③・④）。
 * - 義務6: lesson_revision が教訓行の revision と一致しなければ拒否する。
 * - usage_status 省略または null は 'unknown' として保存する（仮置き③維持）。
 * - usage_status = 'not_used' は relevance_confirmed = true(1) の場合のみ許可する。
 * - 同一世代の再送は重複記録せず、ジョブ不存在・旧世代・未来世代も記録しない。
 */
export async function recordLessonOutcome(
  db: D1Database,
  input: RecordLessonOutcomeInput,
  options?: LessonClockOptions,
): Promise<UsageWriteResult<LessonOutcomeRow>> {
  const lessonId = requireNonEmptyString(input.lesson_id, "lesson_id");
  const lessonRevision = requirePositiveInt(input.lesson_revision, "lesson_revision");
  const jobId = requireNonEmptyString(input.job_id, "job_id");
  const attemptGeneration = requireNonNegativeInt(input.attempt_generation, "attempt_generation");

  const usageStatus: LessonUsageStatus = input.usage_status ?? "unknown";
  if (!isLessonUsageStatus(usageStatus)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_usage_status",
      "usage_status must be one of 'used', 'not_used', 'misapplied', or 'unknown'",
      { usage_status: input.usage_status },
    );
  }

  const relevanceConfirmed = normalizeFlag(input.relevance_confirmed, "relevance_confirmed");
  if (usageStatus === "not_used" && relevanceConfirmed !== 1) {
    throw new LessonDataError(
      "validation_error",
      "not_used_requires_confirmed_relevance",
      "usage_status 'not_used' can only be recorded when relevance_confirmed is true",
      { lesson_id: lessonId, job_id: jobId },
    );
  }

  const followed = normalizeNullableFlag(input.followed, "followed");
  const outcome = input.outcome ?? null;
  if (outcome !== null && !isLessonOutcome(outcome)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_outcome",
      "outcome must be one of 'success', 'failed', or 'corrected'",
      { outcome },
    );
  }

  await requireLessonWithMatchingRevision(db, lessonId, lessonRevision);

  const { timestampMs, nowIso } = resolveNow(options);
  const recordedAt =
    input.recorded_at !== undefined
      ? requireNonEmptyString(input.recorded_at, "recorded_at")
      : nowIso;
  const id = newUsageId(timestampMs);

  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO lesson_outcomes (
         id, lesson_id, lesson_revision, job_id, attempt_generation,
         usage_status, relevance_confirmed, followed, outcome,
         recorded_at, created_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM memories_and_rules m
         WHERE m.id = ? AND m.revision = ? AND ${lessonRowSqlCondition("m")}
       )
         AND EXISTS (
           SELECT 1 FROM ai_jobs j
           WHERE j.id = ? AND j.attempt_generation = ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM lesson_outcomes
           WHERE lesson_id = ? AND job_id = ? AND attempt_generation = ?
         )
       RETURNING *`,
    )
    .bind(
      id,
      lessonId,
      lessonRevision,
      jobId,
      attemptGeneration,
      usageStatus,
      relevanceConfirmed,
      followed,
      outcome,
      recordedAt,
      nowIso,
      lessonId,
      lessonRevision,
      jobId,
      attemptGeneration,
      lessonId,
      jobId,
      attemptGeneration,
    )
    .first<LessonOutcomeRow>();

  if (inserted) {
    return { recorded: true, reason: "recorded", row: inserted };
  }

  return explainRefused(
    db,
    jobId,
    attemptGeneration,
    db
      .prepare(
        "SELECT 1 AS hit FROM lesson_outcomes WHERE lesson_id = ? AND job_id = ? AND attempt_generation = ?",
      )
      .bind(lessonId, jobId, attemptGeneration),
  );
}

export async function listLessonOutcomes(
  db: D1Database,
  filter: { lesson_id?: string; job_id?: string },
): Promise<LessonOutcomeRow[]> {
  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (filter.lesson_id !== undefined) {
    clauses.push("lesson_id = ?");
    binds.push(filter.lesson_id);
  }
  if (filter.job_id !== undefined) {
    clauses.push("job_id = ?");
    binds.push(filter.job_id);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const { results } = await db
    .prepare(
      `SELECT * FROM lesson_outcomes ${where}
       ORDER BY recorded_at ASC, attempt_generation ASC, id ASC`,
    )
    .bind(...binds)
    .all<LessonOutcomeRow>();
  return results;
}

/**
 * 教訓ごとの集計サマリを返す（v0.9 §6・義務7）。
 * - 確定側の outcome 指標は、ジョブごとに ai_jobs.attempt_generation（正規世代）と一致する行だけを集計する。
 *   正規世代の outcome がまだ無いジョブの旧世代行は確定実績に数えない（生履歴は listLessonOutcomes で維持）。
 * - 実利用（last_used_at・used_count）は used + misapplied を数え、正しく利用した件数（used のみ）は correctly_used_count で返す。
 * - 参照回数は採用世代分（adopted_*_count）と全世代の生履歴（raw_*_count）を区別して返す。
 */
export async function getLessonUsageSummary(
  db: D1Database,
  lessonId: string,
): Promise<LessonUsageSummary> {
  const parent = await db
    .prepare(
      `SELECT CASE WHEN ${lessonRowSqlCondition("m")} THEN 1 ELSE 0 END AS is_lesson FROM memories_and_rules m WHERE m.id = ?`,
    )
    .bind(lessonId)
    .first<{ is_lesson: number }>();
  if (!parent)
    throw new LessonDataError("not_found", "lesson_not_found", "Lesson does not exist", {
      lesson_id: lessonId,
    });
  if (parent.is_lesson !== 1)
    throw new LessonDataError("validation_error", "not_a_lesson_record", "Not a lesson record", {
      lesson_id: lessonId,
    });
  const outcomeStats = await db
    .prepare(
      `SELECT
         MAX(CASE WHEN o.usage_status IN ('used', 'misapplied') THEN o.recorded_at END) AS last_used_at,
         COALESCE(SUM(CASE WHEN o.usage_status IN ('used', 'misapplied') THEN 1 ELSE 0 END), 0) AS used_count,
         COALESCE(SUM(CASE WHEN o.usage_status = 'used' THEN 1 ELSE 0 END), 0) AS correctly_used_count,
         COALESCE(SUM(CASE WHEN o.usage_status = 'not_used' THEN 1 ELSE 0 END), 0) AS not_used_count,
         COALESCE(SUM(CASE WHEN o.usage_status = 'misapplied' THEN 1 ELSE 0 END), 0) AS misapplied_count,
         COALESCE(SUM(CASE WHEN o.usage_status = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_count,
         COALESCE(SUM(CASE WHEN o.followed = 1 AND o.outcome IN ('failed', 'corrected') THEN 1 ELSE 0 END), 0)
           AS followed_failed_or_corrected_count
       FROM lesson_outcomes o
       INNER JOIN ai_jobs j
         ON j.id = o.job_id
        AND o.attempt_generation = j.attempt_generation
       WHERE o.lesson_id = ?`,
    )
    .bind(lessonId)
    .first<{
      last_used_at: string | null;
      used_count: number;
      correctly_used_count: number;
      not_used_count: number;
      misapplied_count: number;
      unknown_count: number;
      followed_failed_or_corrected_count: number;
    }>();

  const refStats = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN r.reference_kind = 'auto_presented' THEN 1 ELSE 0 END), 0) AS raw_auto_presented_count,
         COALESCE(SUM(CASE WHEN r.reference_kind = 'index_opened' THEN 1 ELSE 0 END), 0) AS raw_index_opened_count,
         COALESCE(SUM(CASE WHEN r.reference_kind = 'consultation_read' THEN 1 ELSE 0 END), 0) AS raw_consultation_read_count,
         COALESCE(
           SUM(
             CASE
               WHEN r.reference_kind = 'auto_presented'
                 AND j.id IS NOT NULL
                 AND r.attempt_generation = j.attempt_generation
               THEN 1 ELSE 0
             END
           ),
           0
         ) AS adopted_auto_presented_count,
         COALESCE(
           SUM(
             CASE
               WHEN r.reference_kind = 'index_opened'
                 AND j.id IS NOT NULL
                 AND r.attempt_generation = j.attempt_generation
               THEN 1 ELSE 0
             END
           ),
           0
         ) AS adopted_index_opened_count,
         COALESCE(
           SUM(
             CASE
               WHEN r.reference_kind = 'consultation_read'
                 AND (r.job_id IS NULL OR (j.id IS NOT NULL AND r.attempt_generation = j.attempt_generation))
               THEN 1 ELSE 0
             END
           ),
           0
         ) AS adopted_consultation_read_count
       FROM lesson_references r
       LEFT JOIN ai_jobs j ON j.id = r.job_id
       WHERE r.lesson_id = ?`,
    )
    .bind(lessonId)
    .first<{
      raw_auto_presented_count: number;
      raw_index_opened_count: number;
      raw_consultation_read_count: number;
      adopted_auto_presented_count: number;
      adopted_index_opened_count: number;
      adopted_consultation_read_count: number;
    }>();

  return {
    lesson_id: lessonId,
    last_used_at: outcomeStats?.last_used_at ?? null,
    used_count: outcomeStats?.used_count ?? 0,
    correctly_used_count: outcomeStats?.correctly_used_count ?? 0,
    not_used_count: outcomeStats?.not_used_count ?? 0,
    misapplied_count: outcomeStats?.misapplied_count ?? 0,
    unknown_count: outcomeStats?.unknown_count ?? 0,
    followed_failed_or_corrected_count: outcomeStats?.followed_failed_or_corrected_count ?? 0,
    adopted_auto_presented_count: refStats?.adopted_auto_presented_count ?? 0,
    adopted_index_opened_count: refStats?.adopted_index_opened_count ?? 0,
    adopted_consultation_read_count: refStats?.adopted_consultation_read_count ?? 0,
    raw_auto_presented_count: refStats?.raw_auto_presented_count ?? 0,
    raw_index_opened_count: refStats?.raw_index_opened_count ?? 0,
    raw_consultation_read_count: refStats?.raw_consultation_read_count ?? 0,
  };
}
