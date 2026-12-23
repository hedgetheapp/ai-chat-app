import { generateUuidV7 } from "@ai-chat-app/shared";
import { nextUpdatedAtSql } from "../jobs/shared";
import {
  assertAllowedLessonTransition,
  deriveIsActive,
  isLessonRecord,
  lessonRowSqlCondition,
} from "./state";
import {
  type AdminFindLessonsBySourceInput,
  type AdminLessonLookupInput,
  type ApproveLessonInput,
  type CreateLessonDraftInput,
  type CreateLessonSourceInput,
  isLessonCategory,
  isLessonDriftKind,
  isLessonScopeType,
  isLessonSourceKind,
  isLessonSourceType,
  type LessonCategory,
  type LessonCheckPendingRow,
  type LessonClockOptions,
  LessonDataError,
  type LessonDriftKind,
  type LessonFlag,
  type LessonProposerType,
  type LessonResolution,
  type LessonRow,
  type LessonSourceKind,
  type LessonSourceRow,
  type LessonSourceType,
  type LessonStatus,
  type ReviseLessonInput,
} from "./types";

const MAX_REPLACEMENT_WALK_DEPTH = 256;

function newLessonId(timestampMs: number): string {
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

function normalizeFlag(value: boolean | LessonFlag | undefined, field: string): LessonFlag {
  if (value === undefined || value === false || value === 0) return 0;
  if (value === true || value === 1) return 1;
  throw new LessonDataError("validation_error", `${field}_invalid`, `${field} must be 0 or 1`, {
    field,
  });
}

function validateOptionalPositiveInt(
  value: number | null | undefined,
  field: string,
): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new LessonDataError(
      "validation_error",
      `${field}_invalid`,
      `${field} must be a positive safe integer`,
      { field, value },
    );
  }
  return value;
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new LessonDataError(
      "validation_error",
      `${field}_required`,
      `${field} must be a positive safe integer`,
      { field, value },
    );
  }
  return value;
}

function validateSourceType(value: unknown): LessonSourceType {
  if (!isLessonSourceType(value)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_source_type",
      "source_type must be one of 'user_correction', 'verification', or 'review'",
      { source_type: value },
    );
  }
  return value;
}

/**
 * 義務8: 教訓の作成・改稿では category は memory（既定）または明示時の rule のみ受理し、glossary は拒否する。
 */
function validateCategory(value: unknown): LessonCategory {
  if (value === undefined) return "memory";
  if (!isLessonCategory(value)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_category",
      "category for lessons must be 'memory' or 'rule' ('glossary' is not accepted)",
      { category: value },
    );
  }
  return value;
}

function validateSourceInput(source: CreateLessonSourceInput): {
  source_kind: LessonSourceKind;
  source_id: string;
  source_revision: number | null;
  last_checked_revision: number | null;
} {
  if (!isLessonSourceKind(source.source_kind)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_source_kind",
      "source_kind must be one of 'document', 'job', or 'message'",
      { source_kind: source.source_kind },
    );
  }
  const sourceId = requireNonEmptyString(source.source_id, "source_id");
  const sourceRevision = validateOptionalPositiveInt(source.source_revision, "source_revision");
  const lastCheckedRevision = validateOptionalPositiveInt(
    source.last_checked_revision,
    "last_checked_revision",
  );
  return {
    source_kind: source.source_kind,
    source_id: sourceId,
    source_revision: sourceRevision,
    last_checked_revision: lastCheckedRevision,
  };
}

function validateSourceListInput(sources: readonly CreateLessonSourceInput[]) {
  const validated = sources.map(validateSourceInput);
  const seen = new Set<string>();
  for (const source of validated) {
    const key = `${source.source_kind}:${source.source_id}`;
    if (seen.has(key)) {
      throw new LessonDataError(
        "validation_error",
        "duplicate_source_in_input",
        `Duplicate source (${source.source_kind}, ${source.source_id}) in input`,
        { source_kind: source.source_kind, source_id: source.source_id },
      );
    }
    seen.add(key);
  }
  return validated;
}

function assertAdminAccess(access: unknown): void {
  if (access !== "admin_internal") {
    throw new LessonDataError(
      "validation_error",
      "admin_access_required",
      "Admin/internal lesson read requires access='admin_internal'",
      { access },
    );
  }
}

async function assertProjectExists(db: D1Database, projectId: string): Promise<void> {
  const project = await db
    .prepare("SELECT id FROM projects WHERE id = ?")
    .bind(projectId)
    .first<{ id: string }>();
  if (!project) {
    throw new LessonDataError(
      "not_found",
      "project_not_found",
      `Project '${projectId}' does not exist`,
      { project_id: projectId },
    );
  }
}

type Proposer = { type: LessonProposerType; id: string } | null;

export function assertEstablishedProposer(kind: LessonProposerType | null | undefined) {
  if (kind === "system") {
    throw new LessonDataError(
      "validation_error",
      "system_proposer_not_established",
      "System proposal provenance is not established",
    );
  }
}

export function resolveProposer(
  input: Pick<
    CreateLessonDraftInput,
    "proposed_by_member_id" | "proposed_by_type" | "proposed_by_id"
  >,
  original?: LessonRow,
): Proposer {
  assertEstablishedProposer(original?.proposed_by_type);
  assertEstablishedProposer(input.proposed_by_type);
  const legacy = input.proposed_by_member_id;
  const kind = input.proposed_by_type;
  const id = input.proposed_by_id;
  if (kind === undefined && id === undefined) {
    if (legacy !== undefined) {
      const normalized = optionalTrimmedString(legacy);
      return normalized === null ? null : { type: "ai_member", id: normalized };
    }
    if (!original || (original.proposed_by_type === null && original.proposed_by_id === null))
      return null;
    return resolveProposer({
      proposed_by_member_id: original.proposed_by_member_id,
      proposed_by_type: original.proposed_by_type,
      proposed_by_id: original.proposed_by_id,
    });
  }
  if (kind === null && id === null && legacy == null) return null;
  if (
    (kind !== "ai_member" && kind !== "user" && kind !== "system") ||
    typeof id !== "string" ||
    !id.trim()
  ) {
    throw new LessonDataError(
      "validation_error",
      "invalid_proposer",
      "Specify a valid proposer type and id together",
    );
  }
  const value = id.trim();
  if (legacy !== undefined && (kind === "ai_member" ? legacy?.trim() !== value : legacy !== null)) {
    throw new LessonDataError(
      "validation_error",
      "proposer_mismatch",
      "Legacy proposer and typed proposer differ",
    );
  }
  return { type: kind, id: value };
}

async function assertProposerExists(db: D1Database, p: NonNullable<Proposer>): Promise<void> {
  assertEstablishedProposer(p.type);
  const query =
    p.type === "ai_member"
      ? "SELECT id FROM ai_members WHERE id = ?"
      : "SELECT id FROM app_users WHERE id = ?";
  if (!(await db.prepare(query).bind(p.id).first())) {
    throw new LessonDataError("not_found", "proposer_not_found", "Proposer does not exist", {
      proposed_by_type: p.type,
      proposed_by_id: p.id,
    });
  }
}

const proposerCommitSql = `proposed_by_type = ? AND proposed_by_id = ? AND (
  (proposed_by_type = 'ai_member' AND proposed_by_member_id = proposed_by_id AND EXISTS
    (SELECT 1 FROM ai_members am WHERE am.id = memories_and_rules.proposed_by_id))
  OR (proposed_by_type = 'user' AND proposed_by_member_id IS NULL AND EXISTS
    (SELECT 1 FROM app_users u WHERE u.id = memories_and_rules.proposed_by_id))
)`;

// Migration 0011 remains unchanged; the data boundary no longer admits system candidates.
function writeDraftBatch(
  db: D1Database,
  writes: D1PreparedStatement[],
  sources: D1PreparedStatement[],
) {
  return db.batch<LessonRow>([...writes, ...sources]);
}

/**
 * 内部用：教訓識別条件を満たす行を1件取得する（store / usage 内部専用）。
 */
export async function getLessonRowInternal(
  db: D1Database,
  lessonId: string,
): Promise<LessonRow | null> {
  return db
    .prepare(`SELECT * FROM memories_and_rules WHERE id = ? AND ${lessonRowSqlCondition()}`)
    .bind(lessonId)
    .first<LessonRow>();
}

/**
 * 管理・内部用の教訓1件取得（義務2・義務8）。
 * メンバー向け想起出口（recall.ts）とは用途・名前・型を明示的に分離する。
 */
export async function getLessonForAdmin(
  db: D1Database,
  input: AdminLessonLookupInput,
): Promise<LessonRow | null> {
  assertAdminAccess(input.access);
  const lessonId = requireNonEmptyString(input.lesson_id, "lesson_id");
  return getLessonRowInternal(db, lessonId);
}

async function requireLesson(db: D1Database, lessonId: string): Promise<LessonRow> {
  const row = await getLessonRowInternal(db, lessonId);
  if (!row) {
    throw new LessonDataError("not_found", "lesson_not_found", `Lesson '${lessonId}' not found`, {
      lesson_id: lessonId,
    });
  }
  return row;
}

/**
 * 置換先（replaced_by_id）の検証。
 * 1. 置換先の欠落（空文字・未存在）を拒否
 * 2. 自己参照を拒否
 * 3. replaced_by_id チェーンの循環を拒否
 * 4. 置換元・置換先のスコープ整合と置換先の状態制約を検証
 */
export async function validateLessonReplacement(
  db: D1Database,
  sourceLesson: LessonRow,
  replacedById: string,
  options?: { targetPendingApproval?: boolean },
): Promise<LessonRow> {
  if (typeof replacedById !== "string" || replacedById.trim().length === 0) {
    throw new LessonDataError(
      "invalid_replacement",
      "target_missing",
      "replaced_by_id must be a non-empty lesson id",
      { lesson_id: sourceLesson.id },
    );
  }

  const targetId = replacedById.trim();
  if (targetId === sourceLesson.id) {
    throw new LessonDataError(
      "invalid_replacement",
      "self_reference",
      `Lesson '${sourceLesson.id}' cannot replace itself`,
      { lesson_id: sourceLesson.id, replaced_by_id: targetId },
    );
  }

  const target = await getLessonRowInternal(db, targetId);
  if (!target) {
    throw new LessonDataError(
      "invalid_replacement",
      "target_missing",
      `Replacement lesson '${targetId}' does not exist`,
      { lesson_id: sourceLesson.id, replaced_by_id: targetId },
    );
  }

  // replaced_by_id チェーンを辿って循環を検出する。
  const visited = new Set<string>([sourceLesson.id, target.id]);
  let nextId = target.replaced_by_id;
  let steps = 0;
  while (nextId !== null) {
    if (visited.has(nextId)) {
      throw new LessonDataError(
        "invalid_replacement",
        "cycle",
        `Replacing '${sourceLesson.id}' with '${targetId}' would create a replacement cycle`,
        { lesson_id: sourceLesson.id, replaced_by_id: targetId, cycle_at: nextId },
      );
    }
    steps += 1;
    if (steps > MAX_REPLACEMENT_WALK_DEPTH) {
      throw new LessonDataError(
        "invalid_replacement",
        "cycle_depth_exceeded",
        "Replacement chain exceeded maximum walk depth",
        { lesson_id: sourceLesson.id, replaced_by_id: targetId },
      );
    }
    visited.add(nextId);
    const hop = await db
      .prepare("SELECT replaced_by_id FROM memories_and_rules WHERE id = ?")
      .bind(nextId)
      .first<{ replaced_by_id: string | null }>();
    nextId = hop?.replaced_by_id ?? null;
  }

  if (target.scope_type !== sourceLesson.scope_type || target.scope_id !== sourceLesson.scope_id) {
    throw new LessonDataError(
      "invalid_replacement",
      "scope_mismatch",
      "Replacement lesson must belong to the same scope",
      {
        lesson_id: sourceLesson.id,
        replaced_by_id: targetId,
        source_scope: `${sourceLesson.scope_type}:${sourceLesson.scope_id ?? ""}`,
        target_scope: `${target.scope_type}:${target.scope_id ?? ""}`,
      },
    );
  }

  if (sourceLesson.status === "approved") {
    const allowed = options?.targetPendingApproval
      ? target.status === "draft"
      : target.status === "approved";
    if (!allowed) {
      throw new LessonDataError(
        "invalid_replacement",
        "invalid_target_status",
        "An approved lesson can only be superseded by an approved successor",
        {
          lesson_id: sourceLesson.id,
          replaced_by_id: targetId,
          target_status: target.status,
        },
      );
    }
  } else if (sourceLesson.status === "draft") {
    if (target.status !== "draft" && target.status !== "approved") {
      throw new LessonDataError(
        "invalid_replacement",
        "invalid_target_status",
        "A draft lesson can only be superseded by a draft or approved successor",
        {
          lesson_id: sourceLesson.id,
          replaced_by_id: targetId,
          target_status: target.status,
        },
      );
    }
  }

  return target;
}

/**
 * 下書き教訓を新規作成する（status='draft', is_active=0）。
 * - source_type が3種（user_correction / verification / review）でない作成は拒否する。
 * - category は memory（既定）または明示時のみ rule（glossary は拒否。義務8）。
 * - 初版では実在するプロジェクト（scope_type='project'）への書き込みに限定する（v0.9 §3、仮置き④）。
 */
export async function createLessonDraft(
  db: D1Database,
  input: CreateLessonDraftInput,
  options?: LessonClockOptions,
): Promise<LessonRow> {
  const scopeType = input.scope_type ?? "project";
  if (!isLessonScopeType(scopeType)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_scope_type",
      `Unsupported scope_type '${String(scopeType)}'`,
      { scope_type: scopeType },
    );
  }
  if (scopeType !== "project") {
    throw new LessonDataError(
      "validation_error",
      "project_scope_required_in_v1",
      "Initial version restricts lesson creation to existing project scopes",
      { scope_type: scopeType },
    );
  }

  const scopeId = requireNonEmptyString(input.scope_id, "scope_id");
  const title = requireNonEmptyString(input.title, "title");
  const contentMd = requireNonEmptyString(input.content_md, "content_md");
  const sourceType = validateSourceType(input.source_type);
  const category = validateCategory(input.category);
  const autoInclude = normalizeFlag(input.auto_include, "auto_include");
  const proposedBy = resolveProposer(input);
  const validatedSources = validateSourceListInput(input.sources ?? []);

  await assertProjectExists(db, scopeId);
  if (proposedBy !== null) {
    await assertProposerExists(db, proposedBy);
  }

  const { timestampMs, nowIso } = resolveNow(options);
  const id = newLessonId(timestampMs);
  const status: LessonStatus = "draft";
  const isActive = deriveIsActive(status);

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO memories_and_rules (
           id, scope_type, scope_id, category, title, content_md,
           status, is_active, revision,
           approved_by, approved_at, approval_ref, proposed_by_member_id, proposed_by_type, proposed_by_id,
           source_type, apply_target, apply_stage, auto_include,
           index_topic, index_summary,
           needs_check, needs_check_reason,
           revised_from_id, replaced_by_id,
           created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?)
         RETURNING *`,
      )
      .bind(
        id,
        scopeType,
        scopeId,
        category,
        title,
        contentMd,
        status,
        isActive,
        proposedBy?.type === "ai_member" ? proposedBy.id : null,
        proposedBy?.type ?? null,
        proposedBy?.id ?? null,
        sourceType,
        optionalTrimmedString(input.apply_target),
        optionalTrimmedString(input.apply_stage),
        autoInclude,
        optionalTrimmedString(input.index_topic),
        optionalTrimmedString(input.index_summary),
        nowIso,
        nowIso,
      ),
  ];

  const sourceStatements: D1PreparedStatement[] = [];
  for (const source of validatedSources) {
    sourceStatements.push(
      db
        .prepare(
          `INSERT INTO lesson_sources (
             lesson_id, source_kind, source_id, source_revision,
             last_checked_revision, last_checked_at, created_at
           )
           VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        )
        .bind(
          id,
          source.source_kind,
          source.source_id,
          source.source_revision,
          source.last_checked_revision,
          nowIso,
        ),
    );
  }

  const [insertResult] = await writeDraftBatch(db, statements, sourceStatements);
  const created = insertResult?.results[0];
  if (!created) {
    throw new Error("Lesson draft insert returned no row");
  }
  return created;
}

/**
 * 既存の教訓（draft または approved）を改稿し、新しい下書き候補を作成する（v0.9 §3・§7）。
 * - 改稿元が draft の場合：新下書き作成と同時に改稿元を superseded（replaced_by_id = 新ID）へ遷移し承認対象から外す。
 *   片方だけ効く部分更新は rollback ガードで全体を失敗として巻き戻す（義務3）。
 * - 改稿元が approved の場合：新下書き（revised_from_id = 元ID）のみ作成し、改稿元は後継の承認時まで approved のまま維持する。
 */
export async function reviseLesson(
  db: D1Database,
  originalLessonId: string,
  input: ReviseLessonInput,
  options?: LessonClockOptions,
): Promise<{ original: LessonRow; successor: LessonRow }> {
  const original = await requireLesson(db, originalLessonId);
  assertEstablishedProposer(original.proposed_by_type);
  assertEstablishedProposer(input.proposed_by_type);
  if (original.status !== "draft" && original.status !== "approved") {
    throw new LessonDataError(
      "invalid_transition",
      `cannot_revise_${original.status}`,
      `Only 'draft' or 'approved' lessons can be revised in place (got '${original.status}'); create a new draft for re-adoption`,
      { lesson_id: original.id, status: original.status },
    );
  }
  if (input.expected_revision !== undefined && original.revision !== input.expected_revision) {
    throw new LessonDataError(
      "conflict",
      "revision_mismatch",
      `Expected revision ${input.expected_revision}, got ${original.revision}`,
      {
        lesson_id: original.id,
        expected_revision: input.expected_revision,
        actual_revision: original.revision,
      },
    );
  }

  const title =
    input.title !== undefined ? requireNonEmptyString(input.title, "title") : original.title;
  const contentMd =
    input.content_md !== undefined
      ? requireNonEmptyString(input.content_md, "content_md")
      : original.content_md;
  const category =
    input.category !== undefined
      ? validateCategory(input.category)
      : validateCategory(original.category);
  const sourceType = validateSourceType(input.source_type ?? original.source_type);
  const applyTarget =
    input.apply_target !== undefined
      ? optionalTrimmedString(input.apply_target)
      : original.apply_target;
  const applyStage =
    input.apply_stage !== undefined
      ? optionalTrimmedString(input.apply_stage)
      : original.apply_stage;
  const autoInclude =
    input.auto_include !== undefined
      ? normalizeFlag(input.auto_include, "auto_include")
      : original.auto_include;
  const indexTopic =
    input.index_topic !== undefined
      ? optionalTrimmedString(input.index_topic)
      : original.index_topic;
  const indexSummary =
    input.index_summary !== undefined
      ? optionalTrimmedString(input.index_summary)
      : original.index_summary;
  const proposedBy = resolveProposer(input, original);

  const validatedSources = input.sources ? validateSourceListInput(input.sources) : null;
  if (proposedBy !== null) {
    await assertProposerExists(db, proposedBy);
  }
  const { timestampMs, nowIso } = resolveNow(options);
  const successorId = newLessonId(timestampMs);
  const draftStatus: LessonStatus = "draft";
  const draftIsActive = deriveIsActive(draftStatus);
  const canRevise = `EXISTS (
    SELECT 1 FROM memories_and_rules orig
    WHERE orig.id = ? AND orig.status = ? AND orig.revision = ?
      AND orig.replaced_by_id IS NULL
      AND ${lessonRowSqlCondition("orig")}
  )`;
  const revisionBinds = [original.id, original.status, original.revision];

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO memories_and_rules (
           id, scope_type, scope_id, category, title, content_md,
           status, is_active, revision,
           approved_by, approved_at, approval_ref, proposed_by_member_id, proposed_by_type, proposed_by_id,
           source_type, apply_target, apply_stage, auto_include,
           index_topic, index_summary,
           needs_check, needs_check_reason,
           revised_from_id, replaced_by_id,
           created_at, updated_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, 1,
                NULL, NULL, NULL, ?, ?, ?,
                ?, ?, ?, ?,
                ?, ?,
                0, NULL,
                ?, NULL,
                ?, ?
         WHERE ${canRevise}
         RETURNING *`,
      )
      .bind(
        successorId,
        original.scope_type,
        original.scope_id,
        category,
        title,
        contentMd,
        draftStatus,
        draftIsActive,
        proposedBy?.type === "ai_member" ? proposedBy.id : null,
        proposedBy?.type ?? null,
        proposedBy?.id ?? null,
        sourceType,
        applyTarget,
        applyStage,
        autoInclude,
        indexTopic,
        indexSummary,
        original.id,
        nowIso,
        nowIso,
        ...revisionBinds,
      ),
  ];

  if (original.status === "draft") {
    const supersededStatus: LessonStatus = "superseded";
    const supersededIsActive = deriveIsActive(supersededStatus);
    statements.push(
      db
        .prepare(
          `UPDATE memories_and_rules
           SET status = ?,
               is_active = ?,
               replaced_by_id = ?,
               updated_at = ${nextUpdatedAtSql}
           WHERE id = ? AND status = 'draft' AND revision = ? AND replaced_by_id IS NULL
             AND changes() = 1
             AND EXISTS (
               SELECT 1 FROM memories_and_rules succ
               WHERE succ.id = ? AND succ.revised_from_id = ?
             )
           RETURNING *`,
        )
        .bind(
          supersededStatus,
          supersededIsActive,
          successorId,
          nowIso,
          original.id,
          original.revision,
          successorId,
          original.id,
        ),
      // Rollback guard: if successor was inserted but original was not superseded, abort entire batch.
      db
        .prepare(
          `UPDATE memories_and_rules
           SET is_active = 2
           WHERE id = ?
             AND EXISTS (
               SELECT 1 FROM memories_and_rules orig
               WHERE orig.id = ? AND (orig.status != 'superseded' OR orig.replaced_by_id IS NOT ?)
             )`,
        )
        .bind(successorId, original.id, successorId),
    );
  }

  const sourceGuard = {
    sql: "EXISTS (SELECT 1 FROM memories_and_rules WHERE id = ?)",
    binds: [successorId],
  };
  const sourceStatements: D1PreparedStatement[] = [];
  if (validatedSources !== null) {
    for (const source of validatedSources) {
      sourceStatements.push(
        db
          .prepare(
            `INSERT INTO lesson_sources (
               lesson_id, source_kind, source_id, source_revision,
               last_checked_revision, last_checked_at, created_at
             )
             SELECT ?, ?, ?, ?, ?, NULL, ?
             WHERE ${sourceGuard.sql}`,
          )
          .bind(
            successorId,
            source.source_kind,
            source.source_id,
            source.source_revision,
            source.last_checked_revision,
            nowIso,
            ...sourceGuard.binds,
          ),
      );
    }
  } else {
    // 明示指定が無い場合は改稿元の根拠参照を引き継ぐ。
    sourceStatements.push(
      db
        .prepare(
          `INSERT INTO lesson_sources (
             lesson_id, source_kind, source_id, source_revision,
             last_checked_revision, last_checked_at, created_at
           )
           SELECT ?, source_kind, source_id, source_revision,
                  last_checked_revision, last_checked_at, ?
           FROM lesson_sources
           WHERE lesson_id = ?
             AND ${sourceGuard.sql}`,
        )
        .bind(successorId, nowIso, original.id, ...sourceGuard.binds),
    );
  }

  let results: D1Result<LessonRow>[];
  try {
    results = await writeDraftBatch(db, statements, sourceStatements);
  } catch (error) {
    if (error instanceof Error && error.message.includes("CHECK constraint failed")) {
      throw new LessonDataError(
        "conflict",
        "concurrent_state_change",
        `Lesson '${original.id}' changed concurrently while revising`,
        { lesson_id: original.id },
      );
    }
    throw error;
  }

  const successor = results[0]?.results[0];
  if (!successor) {
    throw new LessonDataError(
      "conflict",
      "concurrent_state_change",
      `Lesson '${original.id}' changed concurrently while revising`,
      { lesson_id: original.id },
    );
  }

  if (original.status === "draft") {
    const updatedOriginal = results[1]?.results[0];
    if (!updatedOriginal) {
      throw new LessonDataError(
        "conflict",
        "concurrent_state_change",
        `Lesson '${original.id}' changed concurrently while superseding during revision`,
        { lesson_id: original.id },
      );
    }
    return { original: updatedOriginal, successor };
  }

  return { original, successor };
}

// Shared with the HTTP boundary, including retries of an already committed approval.
export function assertExpectedSources(
  lesson: LessonRow,
  sources: readonly LessonSourceRow[],
  expected: ApproveLessonInput["expected_sources"],
): void {
  if (sources.length === 0) {
    throw new LessonDataError(
      "validation_error",
      "sources_required_for_approval",
      `Lesson '${lesson.id}' must have at least one registered source before approval`,
      { lesson_id: lesson.id },
    );
  }

  if (!Array.isArray(expected)) {
    throw new LessonDataError(
      "validation_error",
      "expected_sources_required",
      "Displayed source set is required",
    );
  }
  const key = (kind: string, id: string) => JSON.stringify([kind, id]);
  const registered = new Map(sources.map((s) => [key(s.source_kind, s.source_id), s] as const));
  const seen = new Set<string>();
  for (const item of expected) {
    if (!item || !isLessonSourceKind(item.source_kind)) {
      throw new LessonDataError(
        "validation_error",
        "invalid_source_kind",
        "Invalid displayed source kind",
      );
    }
    const id = requireNonEmptyString(item.source_id, "expected_sources.source_id");
    const k = key(item.source_kind, id);
    if (seen.has(k))
      throw new LessonDataError(
        "validation_error",
        "duplicate_expected_source",
        "Duplicate displayed source",
      );
    seen.add(k);
    const linked = registered.get(k);
    if (!linked)
      throw new LessonDataError(
        "conflict",
        "unexpected_source_target",
        "Displayed source no longer registered",
      );
    if (item.source_kind === "document") {
      if (linked.source_revision === null) {
        throw new LessonDataError(
          "validation_error",
          "document_source_revision_required",
          "Registered document has no revision",
        );
      }
      if (
        requirePositiveInt(item.source_revision, "expected_sources.source_revision") !==
        linked.source_revision
      ) {
        throw new LessonDataError(
          "conflict",
          "source_revision_drifted",
          "Displayed document revision differs from registered revision",
        );
      }
    }
  }
  if (seen.size !== registered.size) {
    throw new LessonDataError(
      "conflict",
      "incomplete_expected_sources",
      "Displayed source set omits registered material",
    );
  }
}

/**
 * 義務1: 承認対象の全登録根拠について、種別ごとの実在・プロジェクト帰属・現行版・後継正本を検証する。
 */
export async function verifyRegisteredSourcesForApproval(
  db: D1Database,
  lesson: LessonRow,
  sources: readonly LessonSourceRow[],
  expected: ApproveLessonInput["expected_sources"],
): Promise<void> {
  assertExpectedSources(lesson, sources, expected);
  for (const source of sources) {
    if (source.source_kind === "document") {
      if (source.source_revision === null) {
        throw new LessonDataError(
          "validation_error",
          "document_source_revision_required",
          `Document source '${source.source_id}' must specify a non-null source_revision for approval`,
          { lesson_id: lesson.id, source_id: source.source_id },
        );
      }
      const doc = await db
        .prepare("SELECT id, project_id, revision, doc_status FROM documents WHERE id = ?")
        .bind(source.source_id)
        .first<{ id: string; project_id: string | null; revision: number; doc_status: string }>();
      if (!doc) {
        throw new LessonDataError(
          "conflict",
          "source_not_found",
          `Source document '${source.source_id}' does not exist`,
          { lesson_id: lesson.id, source_kind: "document", source_id: source.source_id },
        );
      }
      if (doc.project_id !== null && doc.project_id !== lesson.scope_id) {
        throw new LessonDataError(
          "conflict",
          "source_project_mismatch",
          `Source document '${source.source_id}' belongs to project '${doc.project_id}', not '${lesson.scope_id ?? ""}'`,
          {
            lesson_id: lesson.id,
            source_kind: "document",
            source_id: source.source_id,
            source_project_id: doc.project_id,
            lesson_project_id: lesson.scope_id,
          },
        );
      }
      if (doc.doc_status === "archived") {
        throw new LessonDataError(
          "conflict",
          "source_archived",
          `Source document '${source.source_id}' is archived`,
          { lesson_id: lesson.id, source_id: source.source_id, doc_status: doc.doc_status },
        );
      }
      const successor = await db
        .prepare(
          `SELECT id FROM documents
           WHERE base_document_id = ? AND doc_status = 'canonical'
           LIMIT 1`,
        )
        .bind(doc.id)
        .first<{ id: string }>();
      if (successor) {
        throw new LessonDataError(
          "conflict",
          "source_superseded",
          `Source document '${source.source_id}' has canonical successor '${successor.id}'`,
          {
            lesson_id: lesson.id,
            source_id: source.source_id,
            successor_document_id: successor.id,
          },
        );
      }
      if (doc.revision !== source.source_revision) {
        throw new LessonDataError(
          "conflict",
          "source_revision_drifted",
          `Source document '${source.source_id}' drifted from registered revision ${source.source_revision} to ${doc.revision}`,
          {
            lesson_id: lesson.id,
            source_id: source.source_id,
            expected_revision: source.source_revision,
            actual_revision: doc.revision,
          },
        );
      }
    } else if (source.source_kind === "job") {
      const job = await db
        .prepare("SELECT id, project_id FROM ai_jobs WHERE id = ?")
        .bind(source.source_id)
        .first<{ id: string; project_id: string | null }>();
      if (!job) {
        throw new LessonDataError(
          "conflict",
          "source_not_found",
          `Source job '${source.source_id}' does not exist`,
          { lesson_id: lesson.id, source_kind: "job", source_id: source.source_id },
        );
      }
      if (job.project_id === null || job.project_id !== lesson.scope_id) {
        throw new LessonDataError(
          "conflict",
          "source_project_mismatch",
          `Source job '${source.source_id}' belongs to project '${job.project_id}', not '${lesson.scope_id ?? ""}'`,
          {
            lesson_id: lesson.id,
            source_kind: "job",
            source_id: source.source_id,
            source_project_id: job.project_id,
            lesson_project_id: lesson.scope_id,
          },
        );
      }
    } else if (source.source_kind === "message") {
      const msg = await db
        .prepare(
          `SELECT m.id, COALESCE(m.project_id, c.project_id) AS effective_project_id
           FROM messages m
           INNER JOIN conversations c ON c.id = m.conversation_id
           WHERE m.id = ?`,
        )
        .bind(source.source_id)
        .first<{ id: string; effective_project_id: string | null }>();
      if (!msg) {
        throw new LessonDataError(
          "conflict",
          "source_not_found",
          `Source message '${source.source_id}' does not exist`,
          { lesson_id: lesson.id, source_kind: "message", source_id: source.source_id },
        );
      }
      if (msg.effective_project_id === null || msg.effective_project_id !== lesson.scope_id) {
        throw new LessonDataError(
          "conflict",
          "source_project_mismatch",
          `Source message '${source.source_id}' belongs to project '${msg.effective_project_id}', not '${lesson.scope_id ?? ""}'`,
          {
            lesson_id: lesson.id,
            source_kind: "message",
            source_id: source.source_id,
            source_project_id: msg.effective_project_id,
            lesson_project_id: lesson.scope_id,
          },
        );
      }
    }
  }
}

/**
 * 承認の確定書込み SQL に埋め込む、根拠集合の一致と全件実在・帰属・現行版・後継なしの検査条件。
 */
function buildApprovalSourcesCommitGuard(
  lessonTable: string,
  sources: readonly LessonSourceRow[],
): { sql: string; binds: unknown[] } {
  const clauses: string[] = [];
  const binds: unknown[] = [];

  clauses.push(
    `(SELECT COUNT(*) FROM lesson_sources ls WHERE ls.lesson_id = ${lessonTable}.id) = ?`,
  );
  binds.push(sources.length);

  for (const source of sources) {
    clauses.push(
      `EXISTS (
         SELECT 1 FROM lesson_sources ls
         WHERE ls.lesson_id = ${lessonTable}.id
           AND ls.source_kind = ?
           AND ls.source_id = ?
           AND ls.source_revision IS ?
       )`,
    );
    binds.push(source.source_kind, source.source_id, source.source_revision);
  }

  clauses.push(
    `NOT EXISTS (
       SELECT 1
       FROM lesson_sources ls
       WHERE ls.lesson_id = ${lessonTable}.id
         AND NOT (
           (
             ls.source_kind = 'document'
             AND ls.source_revision IS NOT NULL
             AND EXISTS (
               SELECT 1
               FROM documents d
               WHERE d.id = ls.source_id
                 AND d.revision = ls.source_revision
                 AND d.doc_status != 'archived'
                 AND (d.project_id IS NULL OR d.project_id = ${lessonTable}.scope_id)
                 AND NOT EXISTS (
                   SELECT 1 FROM documents succ
                   WHERE succ.base_document_id = d.id AND succ.doc_status = 'canonical'
                 )
             )
           )
           OR (
             ls.source_kind = 'job'
             AND EXISTS (
               SELECT 1
               FROM ai_jobs j
               WHERE j.id = ls.source_id
                 AND j.project_id = ${lessonTable}.scope_id
             )
           )
           OR (
             ls.source_kind = 'message'
             AND EXISTS (
               SELECT 1
               FROM messages msg
               INNER JOIN conversations conv ON conv.id = msg.conversation_id
               WHERE msg.id = ls.source_id
                 AND COALESCE(msg.project_id, conv.project_id) = ${lessonTable}.scope_id
             )
           )
         )
     )`,
  );

  return { sql: clauses.join("\n         AND "), binds };
}

/**
 * draft -> approved の承認遷移（is_active=1 へ導出）。
 * - 義務1: approved_by / approval_ref / expected_revision 必須、実在提案者必須、根拠0件拒否、全登録根拠の検証を確定書込みにも含める。
 * - 義務3: 明示 supersede_lesson_id は revised_from 祖先の approved 行と一致する場合のみ受理。
 *   承認＋同時置換の batch は「第1文が今回承認したこと」を識別し、片方のみ効く部分更新は巻き戻す。
 * - 義務8: 教訓識別条件（category in memory/rule, source_type 有効）を確定書込みにも含める。
 */
export async function approveLesson(
  db: D1Database,
  lessonId: string,
  input: ApproveLessonInput,
  options?: LessonClockOptions,
): Promise<{ lesson: LessonRow; superseded: LessonRow | null }> {
  const approvedBy = requireNonEmptyString(input.approved_by, "approved_by");
  const approvalRef = requireNonEmptyString(input.approval_ref, "approval_ref");
  const expectedRevision = requirePositiveInt(input.expected_revision, "expected_revision");
  const { nowIso } = resolveNow(options);
  const approvedAt =
    input.approved_at !== undefined
      ? requireNonEmptyString(input.approved_at, "approved_at")
      : nowIso;

  const current = await requireLesson(db, lessonId);
  if (!isLessonRecord(current)) {
    throw new LessonDataError(
      "validation_error",
      "not_a_lesson_record",
      `Record '${lessonId}' does not satisfy lesson identification criteria`,
      { lesson_id: lessonId },
    );
  }
  assertEstablishedProposer(current.proposed_by_type);
  assertAllowedLessonTransition(current.status, "approved");

  if (current.revision !== expectedRevision) {
    throw new LessonDataError(
      "conflict",
      "revision_mismatch",
      `Expected revision ${expectedRevision}, got ${current.revision}`,
      {
        lesson_id: lessonId,
        expected_revision: expectedRevision,
        actual_revision: current.revision,
      },
    );
  }

  validateSourceType(current.source_type);
  validateCategory(current.category);

  const proposer = resolveProposer({}, current);
  if (!proposer) {
    throw new LessonDataError(
      "validation_error",
      "proposer_required",
      "An identified proposer is required for approval",
      { lesson_id: lessonId },
    );
  }
  // 全登録根拠を種別ごとに検証する（義務1）
  const registeredSources = await listLessonSources(db, lessonId);
  await assertProposerExists(db, proposer);
  await verifyRegisteredSourcesForApproval(db, current, registeredSources, input.expected_sources);

  // 改稿祖先チェーンを辿り、置換対象の approved 祖先を確定する（義務3）
  let derivedApprovedAncestor: LessonRow | null = null;
  const intermediateHops: Array<{
    id: string;
    replaced_by_id: string;
    revised_from_id: string | null;
  }> = [];

  const visited = new Set<string>([current.id]);
  let cursor: LessonRow = current;
  let steps = 0;
  while (cursor.revised_from_id !== null) {
    steps += 1;
    if (steps > MAX_REPLACEMENT_WALK_DEPTH || visited.has(cursor.revised_from_id)) {
      throw new LessonDataError(
        "invalid_replacement",
        "cycle",
        `Revision ancestry for '${current.id}' contains a cycle`,
        { lesson_id: current.id, revised_from_id: cursor.revised_from_id },
      );
    }
    const parent = await getLessonRowInternal(db, cursor.revised_from_id);
    if (!parent) {
      throw new LessonDataError(
        "invalid_replacement",
        "target_missing",
        `Predecessor lesson '${cursor.revised_from_id}' does not exist`,
        { lesson_id: lessonId, predecessor_id: cursor.revised_from_id },
      );
    }
    visited.add(parent.id);

    if (parent.status === "approved") {
      derivedApprovedAncestor = parent;
      break;
    }
    if (parent.status === "superseded" && parent.replaced_by_id === cursor.id) {
      intermediateHops.push({
        id: parent.id,
        replaced_by_id: parent.replaced_by_id,
        revised_from_id: parent.revised_from_id,
      });
      cursor = parent;
      continue;
    }
    throw new LessonDataError(
      "conflict",
      "predecessor_state_changed",
      `Revised-from lesson '${parent.id}' is in unexpected status '${parent.status}'`,
      {
        lesson_id: lessonId,
        predecessor_id: parent.id,
        predecessor_status: parent.status,
        predecessor_replaced_by_id: parent.replaced_by_id,
      },
    );
  }

  // 明示 supersede_lesson_id は revised_from 祖先の approved 行と一致する場合だけ受理する（義務3）
  const explicitPredecessorId = optionalTrimmedString(input.supersede_lesson_id);
  if (explicitPredecessorId !== null) {
    if (derivedApprovedAncestor === null || derivedApprovedAncestor.id !== explicitPredecessorId) {
      throw new LessonDataError(
        "invalid_replacement",
        "supersede_target_not_revised_ancestor",
        `Explicit supersede_lesson_id '${explicitPredecessorId}' does not match the approved revised_from ancestor`,
        {
          lesson_id: lessonId,
          explicit_supersede_lesson_id: explicitPredecessorId,
          derived_approved_ancestor_id: derivedApprovedAncestor?.id ?? null,
        },
      );
    }
  }

  const predecessorToSupersede = derivedApprovedAncestor;
  if (predecessorToSupersede !== null) {
    await validateLessonReplacement(db, predecessorToSupersede, current.id, {
      targetPendingApproval: true,
    });
  }

  const sourcesGuard = buildApprovalSourcesCommitGuard("memories_and_rules", registeredSources);

  const ancestryClauses: string[] = ["memories_and_rules.revised_from_id IS ?"];
  const ancestryBinds: unknown[] = [current.revised_from_id];
  for (const hop of intermediateHops) {
    ancestryClauses.push(
      `EXISTS (
         SELECT 1 FROM memories_and_rules hop
         WHERE hop.id = ?
           AND hop.status = 'superseded'
           AND hop.replaced_by_id = ?
           AND hop.revised_from_id IS ?
       )`,
    );
    ancestryBinds.push(hop.id, hop.replaced_by_id, hop.revised_from_id);
  }

  const nextStatus: LessonStatus = "approved";
  const nextIsActive = deriveIsActive(nextStatus);

  if (predecessorToSupersede === null) {
    const approved = await db
      .prepare(
        `UPDATE memories_and_rules
         SET status = ?,
             is_active = ?,
             approved_by = ?,
             approved_at = ?,
             approval_ref = ?,
             updated_at = ${nextUpdatedAtSql}
         WHERE id = ?
           AND status = 'draft'
           AND revision = ?
           AND replaced_by_id IS NULL
           AND ${lessonRowSqlCondition("memories_and_rules")}
           AND ${proposerCommitSql}
           AND ${ancestryClauses.join("\n           AND ")}
           AND ${sourcesGuard.sql}
         RETURNING *`,
      )
      .bind(
        nextStatus,
        nextIsActive,
        approvedBy,
        approvedAt,
        approvalRef,
        nowIso,
        current.id,
        current.revision,
        proposer.type,
        proposer.id,
        ...ancestryBinds,
        ...sourcesGuard.binds,
      )
      .first<LessonRow>();

    if (!approved) {
      throw new LessonDataError(
        "conflict",
        "concurrent_state_change",
        `Lesson '${current.id}' or its sources changed concurrently during approval`,
        { lesson_id: current.id },
      );
    }
    return { lesson: approved, superseded: null };
  }

  const supersededStatus: LessonStatus = "superseded";
  const supersededIsActive = deriveIsActive(supersededStatus);

  let batchResults: D1Result<LessonRow>[];
  try {
    batchResults = await db.batch<LessonRow>([
      // 第1文：後継候補の承認確定（自身の状態・版・提案者・全根拠・祖先チェーン・置換対象の状態/版/スコープを同時に検査）
      db
        .prepare(
          `UPDATE memories_and_rules
           SET status = ?,
               is_active = ?,
               approved_by = ?,
               approved_at = ?,
               approval_ref = ?,
               updated_at = ${nextUpdatedAtSql}
           WHERE id = ?
             AND status = 'draft'
             AND revision = ?
             AND replaced_by_id IS NULL
             AND ${lessonRowSqlCondition("memories_and_rules")}
             AND ${proposerCommitSql}
             AND ${ancestryClauses.join("\n             AND ")}
             AND ${sourcesGuard.sql}
             AND EXISTS (
               SELECT 1 FROM memories_and_rules p
               WHERE p.id = ?
                 AND p.status = 'approved'
                 AND p.revision = ?
                 AND p.replaced_by_id IS NULL
                 AND p.scope_type = memories_and_rules.scope_type
                 AND p.scope_id = memories_and_rules.scope_id
                 AND ${lessonRowSqlCondition("p")}
             )
           RETURNING *`,
        )
        .bind(
          nextStatus,
          nextIsActive,
          approvedBy,
          approvedAt,
          approvalRef,
          nowIso,
          current.id,
          current.revision,
          proposer.type,
          proposer.id,
          ...ancestryBinds,
          ...sourcesGuard.binds,
          predecessorToSupersede.id,
          predecessorToSupersede.revision,
        ),
      // 第2文：第1文が今回1行承認したこと（changes() = 1 かつ今回の承認値一致）を条件に旧版を同時置換
      db
        .prepare(
          `UPDATE memories_and_rules
           SET status = ?,
               is_active = ?,
               replaced_by_id = ?,
               updated_at = ${nextUpdatedAtSql}
           WHERE id = ?
             AND status = 'approved'
             AND revision = ?
             AND replaced_by_id IS NULL
             AND changes() = 1
             AND EXISTS (
               SELECT 1 FROM memories_and_rules c
               WHERE c.id = ?
                 AND c.status = 'approved'
                 AND c.revision = ?
                 AND c.approved_by = ?
                 AND c.approved_at = ?
                 AND c.approval_ref = ?
                 AND c.scope_type = memories_and_rules.scope_type
                 AND c.scope_id = memories_and_rules.scope_id
             )
           RETURNING *`,
        )
        .bind(
          supersededStatus,
          supersededIsActive,
          current.id,
          nowIso,
          predecessorToSupersede.id,
          predecessorToSupersede.revision,
          current.id,
          current.revision,
          approvedBy,
          approvedAt,
          approvalRef,
        ),
      // 第3文：片方だけ効いた場合（第1文のみ成功・第2文未更新）に CHECK 違反で batch 全体をロールバックさせる安全弁
      db
        .prepare(
          `UPDATE memories_and_rules
           SET is_active = 2
           WHERE id = ?
             AND status = 'approved'
             AND approved_by = ?
             AND approved_at = ?
             AND approval_ref = ?
             AND EXISTS (
               SELECT 1 FROM memories_and_rules p
               WHERE p.id = ?
                 AND (p.status != 'superseded' OR p.replaced_by_id IS NOT ?)
             )`,
        )
        .bind(
          current.id,
          approvedBy,
          approvedAt,
          approvalRef,
          predecessorToSupersede.id,
          current.id,
        ),
      // 第4文：対称安全弁（第2文のみ成功・第1文未更新）
      db
        .prepare(
          `UPDATE memories_and_rules
           SET is_active = 2
           WHERE id = ?
             AND status = 'superseded'
             AND replaced_by_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM memories_and_rules c
               WHERE c.id = ?
                 AND c.status = 'approved'
                 AND c.approved_by = ?
                 AND c.approved_at = ?
                 AND c.approval_ref = ?
             )`,
        )
        .bind(
          predecessorToSupersede.id,
          current.id,
          current.id,
          approvedBy,
          approvedAt,
          approvalRef,
        ),
    ]);
  } catch (error) {
    if (error instanceof Error && error.message.includes("CHECK constraint failed")) {
      throw new LessonDataError(
        "conflict",
        "concurrent_state_change",
        `Atomic approval of '${current.id}' and superseding '${predecessorToSupersede.id}' was rolled back due to partial update guard`,
        { lesson_id: current.id, predecessor_id: predecessorToSupersede.id },
      );
    }
    throw error;
  }

  const approved = batchResults[0]?.results[0];
  const superseded = batchResults[1]?.results[0];
  if (!approved || !superseded) {
    throw new LessonDataError(
      "conflict",
      "concurrent_state_change",
      `Concurrent change prevented atomic approval of '${current.id}' and superseding '${predecessorToSupersede.id}'`,
      { lesson_id: current.id, predecessor_id: predecessorToSupersede.id },
    );
  }

  return { lesson: approved, superseded };
}

/**
 * draft -> rejected の却下遷移（is_active=0）。
 */
export async function rejectLesson(
  db: D1Database,
  lessonId: string,
  options?: LessonClockOptions & { expected_revision?: number },
): Promise<LessonRow> {
  const current = await requireLesson(db, lessonId);
  assertAllowedLessonTransition(current.status, "rejected");

  if (options?.expected_revision !== undefined && current.revision !== options.expected_revision) {
    throw new LessonDataError(
      "conflict",
      "revision_mismatch",
      `Expected revision ${options.expected_revision}, got ${current.revision}`,
      { lesson_id: lessonId },
    );
  }

  const { nowIso } = resolveNow(options);
  const nextStatus: LessonStatus = "rejected";
  const updated = await db
    .prepare(
      `UPDATE memories_and_rules
       SET status = ?,
           is_active = ?,
           updated_at = ${nextUpdatedAtSql}
       WHERE id = ? AND status = 'draft' AND revision = ?
         AND ${lessonRowSqlCondition("memories_and_rules")}
       RETURNING *`,
    )
    .bind(nextStatus, deriveIsActive(nextStatus), nowIso, current.id, current.revision)
    .first<LessonRow>();

  if (!updated) {
    throw new LessonDataError(
      "conflict",
      "concurrent_state_change",
      `Lesson '${current.id}' changed concurrently during rejection`,
      { lesson_id: current.id },
    );
  }
  return updated;
}

/**
 * approved -> inactive の無効化遷移（is_active=0）。承認記録は履歴として保持する。
 */
export async function deactivateLesson(
  db: D1Database,
  lessonId: string,
  options?: LessonClockOptions & { expected_revision?: number },
): Promise<LessonRow> {
  const current = await requireLesson(db, lessonId);
  assertAllowedLessonTransition(current.status, "inactive");

  if (options?.expected_revision !== undefined && current.revision !== options.expected_revision) {
    throw new LessonDataError(
      "conflict",
      "revision_mismatch",
      `Expected revision ${options.expected_revision}, got ${current.revision}`,
      { lesson_id: lessonId },
    );
  }

  const { nowIso } = resolveNow(options);
  const nextStatus: LessonStatus = "inactive";
  const updated = await db
    .prepare(
      `UPDATE memories_and_rules
       SET status = ?,
           is_active = ?,
           updated_at = ${nextUpdatedAtSql}
       WHERE id = ? AND status = 'approved' AND revision = ?
         AND ${lessonRowSqlCondition("memories_and_rules")}
       RETURNING *`,
    )
    .bind(nextStatus, deriveIsActive(nextStatus), nowIso, current.id, current.revision)
    .first<LessonRow>();

  if (!updated) {
    throw new LessonDataError(
      "conflict",
      "concurrent_state_change",
      `Lesson '${current.id}' changed concurrently during deactivation`,
      { lesson_id: current.id },
    );
  }
  return updated;
}

/**
 * 根拠（lesson_sources）を登録する（義務1：draft 候補にのみ許可。承認済み等への追加は拒否）。
 * 承認内容を変える根拠変更は新候補（reviseLesson）＋再承認の経路を使う。
 */
export async function addLessonSource(
  db: D1Database,
  lessonId: string,
  input: CreateLessonSourceInput,
  options?: LessonClockOptions,
): Promise<LessonSourceRow> {
  const lesson = await requireLesson(db, lessonId);
  if (lesson.status !== "draft") {
    throw new LessonDataError(
      "invalid_transition",
      "add_source_requires_draft",
      `Sources can only be added to 'draft' lessons (lesson '${lessonId}' is '${lesson.status}')`,
      { lesson_id: lessonId, status: lesson.status },
    );
  }
  const validated = validateSourceInput(input);
  const { nowIso } = resolveNow(options);

  try {
    const inserted = await db
      .prepare(
        `INSERT INTO lesson_sources (
           lesson_id, source_kind, source_id, source_revision,
           last_checked_revision, last_checked_at, created_at
         )
         SELECT ?, ?, ?, ?, ?, NULL, ?
         WHERE EXISTS (
           SELECT 1 FROM memories_and_rules m
           WHERE m.id = ? AND m.status = 'draft'
             AND ${lessonRowSqlCondition("m")}
         )
         RETURNING *`,
      )
      .bind(
        lessonId,
        validated.source_kind,
        validated.source_id,
        validated.source_revision,
        validated.last_checked_revision,
        nowIso,
        lessonId,
      )
      .first<LessonSourceRow>();

    if (!inserted) {
      throw new LessonDataError(
        "conflict",
        "add_source_requires_draft",
        `Lesson '${lessonId}' is no longer in 'draft' status`,
        { lesson_id: lessonId },
      );
    }
    return inserted;
  } catch (error) {
    if (error instanceof LessonDataError) {
      throw error;
    }
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
      throw new LessonDataError(
        "conflict",
        "source_already_registered",
        `Source (${validated.source_kind}, ${validated.source_id}) is already registered for lesson '${lessonId}'`,
        { lesson_id: lessonId, source_kind: validated.source_kind, source_id: validated.source_id },
      );
    }
    throw error;
  }
}

export async function listLessonSources(
  db: D1Database,
  lessonId: string,
): Promise<LessonSourceRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM lesson_sources
       WHERE lesson_id = ?
       ORDER BY created_at ASC, source_kind ASC, source_id ASC`,
    )
    .bind(lessonId)
    .all<LessonSourceRow>();
  return results;
}

/**
 * 管理・内部用：指定根拠に紐づく教訓行を逆引きする（義務2・義務8）。
 */
export async function findLessonsBySourceForAdmin(
  db: D1Database,
  input: AdminFindLessonsBySourceInput,
): Promise<LessonRow[]> {
  assertAdminAccess(input.access);
  if (!isLessonSourceKind(input.source_kind)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_source_kind",
      "source_kind must be one of 'document', 'job', or 'message'",
      { source_kind: input.source_kind },
    );
  }
  const trimmedSourceId = requireNonEmptyString(input.source_id, "source_id");
  const { results } = await db
    .prepare(
      `SELECT m.*
       FROM memories_and_rules m
       INNER JOIN lesson_sources s ON s.lesson_id = m.id
       WHERE s.source_kind = ?
         AND s.source_id = ?
         AND ${lessonRowSqlCondition("m")}
       ORDER BY m.created_at ASC, m.id ASC`,
    )
    .bind(input.source_kind, trimmedSourceId)
    .all<LessonRow>();
  return results;
}

/**
 * 再確認した根拠の版（last_checked_revision）だけを更新する。
 * 承認時点の版（source_revision）は変更しない（v0.9 §7）。
 */
export async function recordLessonSourceRecheck(
  db: D1Database,
  input: {
    lesson_id: string;
    source_kind: LessonSourceKind;
    source_id: string;
    checked_revision: number;
    checked_at?: string;
  },
  options?: LessonClockOptions,
): Promise<LessonSourceRow> {
  await requireLesson(db, input.lesson_id);
  if (!isLessonSourceKind(input.source_kind)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_source_kind",
      "source_kind must be one of 'document', 'job', or 'message'",
    );
  }
  const sourceId = requireNonEmptyString(input.source_id, "source_id");
  const checkedRevision = validateOptionalPositiveInt(input.checked_revision, "checked_revision");
  if (checkedRevision === null) {
    throw new LessonDataError(
      "validation_error",
      "checked_revision_required",
      "checked_revision must be a positive integer",
    );
  }
  const { nowIso } = resolveNow(options);
  const checkedAt =
    input.checked_at !== undefined ? requireNonEmptyString(input.checked_at, "checked_at") : nowIso;

  const updated = await db
    .prepare(
      `UPDATE lesson_sources
       SET last_checked_revision = ?,
           last_checked_at = ?
       WHERE lesson_id = ? AND source_kind = ? AND source_id = ?
       RETURNING *`,
    )
    .bind(checkedRevision, checkedAt, input.lesson_id, input.source_kind, sourceId)
    .first<LessonSourceRow>();

  if (!updated) {
    throw new LessonDataError(
      "not_found",
      "lesson_source_not_found",
      `Lesson source (${input.lesson_id}, ${input.source_kind}, ${sourceId}) not found`,
      { lesson_id: input.lesson_id, source_kind: input.source_kind, source_id: sourceId },
    );
  }
  return updated;
}

/**
 * 要確認の印を付与する。印は効力と独立であり、status / is_active は一切変更しない（v0.9 §7）。
 */
export async function markLessonNeedsCheck(
  db: D1Database,
  lessonId: string,
  reason: string,
  options?: LessonClockOptions,
): Promise<LessonRow> {
  await requireLesson(db, lessonId);
  const trimmedReason = requireNonEmptyString(reason, "reason");
  const { nowIso } = resolveNow(options);

  const updated = await db
    .prepare(
      `UPDATE memories_and_rules
       SET needs_check = 1,
           needs_check_reason = ?,
           updated_at = ${nextUpdatedAtSql}
       WHERE id = ?
         AND ${lessonRowSqlCondition("memories_and_rules")}
       RETURNING *`,
    )
    .bind(trimmedReason, nowIso, lessonId)
    .first<LessonRow>();

  if (!updated) {
    throw new LessonDataError("not_found", "lesson_not_found", `Lesson '${lessonId}' not found`, {
      lesson_id: lessonId,
    });
  }
  return updated;
}

/**
 * 要確認の未処理記録（lesson_check_pending）を登録する（v0.9 §7「要確認の付与の回復」）。
 * 義務4：対象の (source_kind, source_id) が当該教訓の lesson_sources に登録済みであることを確認する。
 */
export async function registerLessonCheckPending(
  db: D1Database,
  input: {
    lesson_id: string;
    source_kind: LessonSourceKind;
    source_id: string;
    drift_kind: LessonDriftKind;
    observed_revision?: number | null;
    successor_source_id?: string | null;
    detected_at?: string;
  },
  options?: LessonClockOptions,
): Promise<LessonCheckPendingRow> {
  await requireLesson(db, input.lesson_id);
  if (!isLessonSourceKind(input.source_kind)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_source_kind",
      "source_kind must be one of 'document', 'job', or 'message'",
    );
  }
  if (!isLessonDriftKind(input.drift_kind)) {
    throw new LessonDataError(
      "validation_error",
      "invalid_drift_kind",
      "drift_kind must be one of 'update', 'superseded', or 'unreachable'",
    );
  }
  const sourceId = requireNonEmptyString(input.source_id, "source_id");
  const observedRevision = validateOptionalPositiveInt(
    input.observed_revision,
    "observed_revision",
  );
  const successorSourceId = optionalTrimmedString(input.successor_source_id);

  const registeredSource = await db
    .prepare(
      `SELECT lesson_id FROM lesson_sources
       WHERE lesson_id = ? AND source_kind = ? AND source_id = ?`,
    )
    .bind(input.lesson_id, input.source_kind, sourceId)
    .first<{ lesson_id: string }>();
  if (!registeredSource) {
    throw new LessonDataError(
      "not_found",
      "lesson_source_not_found",
      `Source (${input.source_kind}, ${sourceId}) is not registered on lesson '${input.lesson_id}'`,
      { lesson_id: input.lesson_id, source_kind: input.source_kind, source_id: sourceId },
    );
  }

  const { timestampMs, nowIso } = resolveNow(options);
  const detectedAt =
    input.detected_at !== undefined
      ? requireNonEmptyString(input.detected_at, "detected_at")
      : nowIso;
  const id = newLessonId(timestampMs);

  const row = await db
    .prepare(
      `INSERT INTO lesson_check_pending (
         id, lesson_id, source_kind, source_id, drift_kind,
         observed_revision, successor_source_id, detected_at,
         resolved_at, resolved_checked_revision, resolution_note, created_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?
       WHERE EXISTS (
         SELECT 1 FROM lesson_sources ls
         WHERE ls.lesson_id = ? AND ls.source_kind = ? AND ls.source_id = ?
       )
       RETURNING *`,
    )
    .bind(
      id,
      input.lesson_id,
      input.source_kind,
      sourceId,
      input.drift_kind,
      observedRevision,
      successorSourceId,
      detectedAt,
      nowIso,
      input.lesson_id,
      input.source_kind,
      sourceId,
    )
    .first<LessonCheckPendingRow>();

  if (!row) {
    throw new LessonDataError(
      "not_found",
      "lesson_source_not_found",
      `Source (${input.source_kind}, ${sourceId}) is no longer registered on lesson '${input.lesson_id}'`,
      { lesson_id: input.lesson_id, source_kind: input.source_kind, source_id: sourceId },
    );
  }
  return row;
}

export async function listLessonCheckPending(
  db: D1Database,
  filter?: { lesson_id?: string; unresolved_only?: boolean },
): Promise<LessonCheckPendingRow[]> {
  const unresolvedOnly = filter?.unresolved_only ?? true;
  const clauses: string[] = [];
  const binds: unknown[] = [];

  if (filter?.lesson_id !== undefined) {
    clauses.push("lesson_id = ?");
    binds.push(filter.lesson_id);
  }
  if (unresolvedOnly) {
    clauses.push("resolved_at IS NULL");
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const { results } = await db
    .prepare(`SELECT * FROM lesson_check_pending ${where} ORDER BY detected_at ASC, id ASC`)
    .bind(...binds)
    .all<LessonCheckPendingRow>();
  return results;
}

/**
 * 要確認の未処理記録を処理済み化する（義務4）。
 * - 教訓へ needs_check の印が付与済み（needs_check = 1）であること
 * - 対象根拠について実際の再確認記録（last_checked_revision / last_checked_at）があり、現行版と一致すること
 * - 当該検知以降の再確認だけを使い、処分・確認時刻・解決版を保存。unclear は処分だけ記録して未処理のまま。
 */
export async function resolveLessonCheckPending(
  db: D1Database,
  pendingId: string,
  options: LessonClockOptions & {
    resolution: LessonResolution;
    resolved_at?: string;
    resolution_note?: string;
  },
): Promise<LessonCheckPendingRow> {
  const pending = await db
    .prepare("SELECT * FROM lesson_check_pending WHERE id = ?")
    .bind(pendingId)
    .first<LessonCheckPendingRow>();

  if (!pending) {
    throw new LessonDataError(
      "not_found",
      "pending_check_not_found",
      `Pending check '${pendingId}' not found`,
      { pending_id: pendingId },
    );
  }

  const resolution = options?.resolution;
  if (resolution !== "still_valid" && resolution !== "superseded" && resolution !== "unclear") {
    throw new LessonDataError(
      "validation_error",
      "resolution_required",
      "Explicit disposition is required",
    );
  }
  if (pending.resolved_at !== null) {
    if (pending.resolution !== resolution) {
      throw new LessonDataError(
        "conflict",
        "resolution_conflict",
        "Pending row has a different final disposition",
      );
    }
    return pending;
  }

  const lesson = await requireLesson(db, pending.lesson_id);
  if (lesson.needs_check !== 1) {
    throw new LessonDataError(
      "needs_check_not_clearable",
      "needs_check_flag_required",
      `Cannot resolve pending check '${pendingId}' before needs_check flag is applied to lesson '${pending.lesson_id}'`,
      { pending_id: pendingId, lesson_id: pending.lesson_id },
    );
  }

  const source = await db
    .prepare(
      `SELECT * FROM lesson_sources
       WHERE lesson_id = ? AND source_kind = ? AND source_id = ?`,
    )
    .bind(pending.lesson_id, pending.source_kind, pending.source_id)
    .first<LessonSourceRow>();

  if (!source) {
    throw new LessonDataError(
      "not_found",
      "lesson_source_not_found",
      `Source (${pending.source_kind}, ${pending.source_id}) is not registered on lesson '${pending.lesson_id}'`,
      { pending_id: pendingId, lesson_id: pending.lesson_id, source_id: pending.source_id },
    );
  }

  if (source.last_checked_revision === null || source.last_checked_at === null) {
    throw new LessonDataError(
      "needs_check_not_clearable",
      "recheck_required",
      `Cannot resolve pending check '${pendingId}': source (${pending.source_kind}, ${pending.source_id}) has no recheck record`,
      { pending_id: pendingId, lesson_id: pending.lesson_id, source_id: pending.source_id },
    );
  }

  if (!(Date.parse(source.last_checked_at) >= Date.parse(pending.detected_at))) {
    throw new LessonDataError(
      "needs_check_not_clearable",
      "recheck_predates_detection",
      "A fresh source recheck is required for this detection",
    );
  }
  if (
    resolution === "superseded" &&
    (pending.drift_kind !== "superseded" || pending.source_kind !== "document")
  ) {
    throw new LessonDataError(
      "needs_check_not_clearable",
      "invalid_superseded_disposition",
      "Only document supersession has a canonical successor relation",
    );
  }

  if (resolution !== "unclear") {
    if (pending.source_kind === "document") {
      const doc = await db
        .prepare("SELECT id, revision, doc_status FROM documents WHERE id = ?")
        .bind(pending.source_id)
        .first<{ id: string; revision: number; doc_status: string }>();

      if (!doc) {
        throw new LessonDataError(
          "needs_check_not_clearable",
          "source_unreachable",
          `Cannot resolve pending check '${pendingId}': source document '${pending.source_id}' is unreachable`,
          { pending_id: pendingId, source_id: pending.source_id },
        );
      }
      if (resolution === "still_valid" && doc.doc_status === "archived") {
        throw new LessonDataError(
          "needs_check_not_clearable",
          "source_archived",
          `Cannot resolve pending check '${pendingId}': source document '${pending.source_id}' is archived`,
          { pending_id: pendingId, source_id: pending.source_id },
        );
      }
      const successor = await db
        .prepare(
          `SELECT id FROM documents
           WHERE base_document_id = ? AND doc_status = 'canonical'
             AND (? IS NULL OR id = ?)
           ORDER BY id LIMIT 1`,
        )
        .bind(
          doc.id,
          resolution === "superseded" ? pending.successor_source_id : null,
          resolution === "superseded" ? pending.successor_source_id : null,
        )
        .first<{ id: string }>();
      if (resolution === "superseded" && !successor) {
        throw new LessonDataError(
          "needs_check_not_clearable",
          "successor_not_found",
          "Canonical successor of this document is not present",
        );
      }
      if (resolution === "still_valid" && successor) {
        throw new LessonDataError(
          "needs_check_not_clearable",
          "source_superseded",
          `Cannot resolve pending check '${pendingId}': source document '${pending.source_id}' has canonical successor '${successor.id}'`,
          {
            pending_id: pendingId,
            source_id: pending.source_id,
            successor_document_id: successor.id,
          },
        );
      }
      if (source.last_checked_revision !== doc.revision) {
        throw new LessonDataError(
          "needs_check_not_clearable",
          "source_revision_mismatch",
          `Cannot resolve pending check '${pendingId}': source document '${pending.source_id}' is at revision ${doc.revision}, but last_checked_revision is ${source.last_checked_revision}`,
          {
            pending_id: pendingId,
            source_id: pending.source_id,
            current_revision: doc.revision,
            last_checked_revision: source.last_checked_revision,
          },
        );
      }
    } else if (pending.source_kind === "job") {
      const job = await db
        .prepare("SELECT id FROM ai_jobs WHERE id = ?")
        .bind(pending.source_id)
        .first<{ id: string }>();
      if (!job) {
        throw new LessonDataError(
          "needs_check_not_clearable",
          "source_unreachable",
          `Cannot resolve pending check '${pendingId}': source job '${pending.source_id}' is unreachable`,
          { pending_id: pendingId, source_id: pending.source_id },
        );
      }
    } else if (pending.source_kind === "message") {
      const msg = await db
        .prepare("SELECT id FROM messages WHERE id = ?")
        .bind(pending.source_id)
        .first<{ id: string }>();
      if (!msg) {
        throw new LessonDataError(
          "needs_check_not_clearable",
          "source_unreachable",
          `Cannot resolve pending check '${pendingId}': source message '${pending.source_id}' is unreachable`,
          { pending_id: pendingId, source_id: pending.source_id },
        );
      }
    }
  }

  const { nowIso } = resolveNow(options);
  const resolvedAt =
    options?.resolved_at !== undefined
      ? requireNonEmptyString(options.resolved_at, "resolved_at")
      : nowIso;
  const resolutionNote =
    options.resolution_note === undefined
      ? null
      : requireNonEmptyString(options.resolution_note, "resolution_note");
  // 同じ再確認記録・検知時刻・帰属をUPDATE時に再確認する。
  const dispositionGuard =
    resolution === "unclear"
      ? "1"
      : pending.source_kind === "document"
        ? `EXISTS (
          SELECT 1 FROM documents d WHERE d.id = lesson_check_pending.source_id
            AND d.revision = ls.last_checked_revision
            AND ${
              resolution === "superseded"
                ? `lesson_check_pending.drift_kind = 'superseded'
                 AND EXISTS (SELECT 1 FROM documents succ WHERE succ.base_document_id = d.id
                   AND succ.doc_status = 'canonical'
                   AND (lesson_check_pending.successor_source_id IS NULL OR succ.id = lesson_check_pending.successor_source_id))`
                : `d.doc_status != 'archived'
                 AND NOT EXISTS (SELECT 1 FROM documents succ WHERE succ.base_document_id = d.id
                   AND succ.doc_status = 'canonical')`
            }
        )`
        : pending.source_kind === "job"
          ? "EXISTS (SELECT 1 FROM ai_jobs j WHERE j.id = ls.source_id)"
          : "EXISTS (SELECT 1 FROM messages msg WHERE msg.id = ls.source_id)";
  const final = resolution !== "unclear";
  const updated = await db
    .prepare(
      `UPDATE lesson_check_pending
     SET resolved_at = ?, resolved_checked_revision = ?, resolution = ?,
         disposition_checked_at = ?, resolution_note = ?
     WHERE id = ? AND resolved_at IS NULL
       AND source_kind = ? AND source_id = ? AND drift_kind = ?
       AND detected_at = ? AND successor_source_id IS ?
       AND EXISTS (SELECT 1 FROM memories_and_rules m
                   WHERE m.id = lesson_check_pending.lesson_id AND m.needs_check = 1
                     AND ${lessonRowSqlCondition("m")})
       AND EXISTS (SELECT 1 FROM lesson_sources ls
                   WHERE ls.lesson_id = lesson_check_pending.lesson_id
                     AND ls.source_kind = lesson_check_pending.source_kind
                     AND ls.source_id = lesson_check_pending.source_id
                     AND ls.last_checked_revision = ? AND ls.last_checked_at = ?
                     AND julianday(ls.last_checked_at) >= julianday(lesson_check_pending.detected_at)
                     AND ${dispositionGuard})
     RETURNING *`,
    )
    .bind(
      final ? resolvedAt : null,
      final ? source.last_checked_revision : null,
      resolution,
      source.last_checked_at,
      resolutionNote,
      pendingId,
      pending.source_kind,
      pending.source_id,
      pending.drift_kind,
      pending.detected_at,
      pending.successor_source_id,
      source.last_checked_revision,
      source.last_checked_at,
    )
    .first<LessonCheckPendingRow>();

  if (!updated) {
    throw new LessonDataError(
      "needs_check_not_clearable",
      "concurrent_drift_detected",
      `Pending check '${pendingId}' could not be resolved atomically due to concurrent state or source change`,
      { pending_id: pendingId, lesson_id: pending.lesson_id },
    );
  }
  if (!final) {
    throw new LessonDataError(
      "needs_check_not_clearable",
      "disposition_unclear",
      "Unclear disposition recorded; pending remains open",
    );
  }
  return updated;
}

/**
 * 要確認の印を解除する（needs_check=0）。
 * v0.9 §7・義務4 条件（事前検証＋確定 UPDATE の両方で検査）：
 * 1. 当該教訓に未処理のずれ記録（lesson_check_pending.resolved_at IS NULL）が0件であること
 * 2. 文書根拠（source_kind='document'）の全件について、実際の再確認版（last_checked_revision、source_revision への代用禁止）が存在し、
 *    現行文書が参照可能・非アーカイブ・後継正本なしであり、かつ last_checked_revision が現在も documents.revision と一致すること
 * 3. status / is_active は一切変更しない
 */
export async function clearLessonNeedsCheck(
  db: D1Database,
  lessonId: string,
  options?: LessonClockOptions,
): Promise<LessonRow> {
  await requireLesson(db, lessonId);

  const unresolved = await db
    .prepare(
      `SELECT id, drift_kind, source_kind, source_id
       FROM lesson_check_pending
       WHERE lesson_id = ? AND resolved_at IS NULL
       LIMIT 1`,
    )
    .bind(lessonId)
    .first<{ id: string; drift_kind: string; source_kind: string; source_id: string }>();

  if (unresolved) {
    throw new LessonDataError(
      "needs_check_not_clearable",
      "unresolved_pending_drift",
      `Cannot clear needs_check for lesson '${lessonId}' while pending drift '${unresolved.id}' is unresolved`,
      { lesson_id: lessonId, pending_id: unresolved.id, drift_kind: unresolved.drift_kind },
    );
  }

  const documentSources = await db
    .prepare(
      `SELECT * FROM lesson_sources
       WHERE lesson_id = ? AND source_kind = 'document'`,
    )
    .bind(lessonId)
    .all<LessonSourceRow>();

  for (const source of documentSources.results) {
    if (source.last_checked_revision === null || source.last_checked_at === null) {
      throw new LessonDataError(
        "needs_check_not_clearable",
        "recheck_required",
        `Cannot clear needs_check: source document '${source.source_id}' has no actual last_checked_revision`,
        {
          lesson_id: lessonId,
          source_id: source.source_id,
          source_revision: source.source_revision,
          last_checked_revision: source.last_checked_revision,
        },
      );
    }

    const doc = await db
      .prepare("SELECT id, revision, doc_status FROM documents WHERE id = ?")
      .bind(source.source_id)
      .first<{ id: string; revision: number; doc_status: string }>();

    if (!doc) {
      throw new LessonDataError(
        "needs_check_not_clearable",
        "source_unreachable",
        `Cannot clear needs_check: source document '${source.source_id}' is unreachable`,
        { lesson_id: lessonId, source_id: source.source_id },
      );
    }

    if (doc.doc_status === "archived") {
      throw new LessonDataError(
        "needs_check_not_clearable",
        "source_archived",
        `Cannot clear needs_check: source document '${source.source_id}' is archived`,
        { lesson_id: lessonId, source_id: source.source_id },
      );
    }

    const successor = await db
      .prepare(
        `SELECT id FROM documents
         WHERE base_document_id = ? AND doc_status = 'canonical'
         LIMIT 1`,
      )
      .bind(doc.id)
      .first<{ id: string }>();

    if (successor) {
      throw new LessonDataError(
        "needs_check_not_clearable",
        "source_superseded",
        `Cannot clear needs_check: source document '${source.source_id}' has canonical successor '${successor.id}'`,
        { lesson_id: lessonId, source_id: source.source_id, successor_document_id: successor.id },
      );
    }

    if (source.last_checked_revision !== doc.revision) {
      throw new LessonDataError(
        "needs_check_not_clearable",
        "source_revision_mismatch",
        `Cannot clear needs_check: source document '${source.source_id}' is at revision ${doc.revision}, but last_checked_revision is ${source.last_checked_revision}`,
        {
          lesson_id: lessonId,
          source_id: source.source_id,
          current_revision: doc.revision,
          source_revision: source.source_revision,
          last_checked_revision: source.last_checked_revision,
        },
      );
    }
  }

  const { nowIso } = resolveNow(options);
  const updated = await db
    .prepare(
      `UPDATE memories_and_rules
       SET needs_check = 0,
           needs_check_reason = NULL,
           updated_at = ${nextUpdatedAtSql}
       WHERE id = ?
         AND ${lessonRowSqlCondition("memories_and_rules")}
         AND NOT EXISTS (
           SELECT 1 FROM lesson_check_pending p
           WHERE p.lesson_id = memories_and_rules.id
             AND p.resolved_at IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM lesson_sources ls
           WHERE ls.lesson_id = memories_and_rules.id
             AND ls.source_kind = 'document'
             AND NOT (
               ls.last_checked_revision IS NOT NULL
               AND ls.last_checked_at IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM documents d
                 WHERE d.id = ls.source_id
                   AND d.doc_status != 'archived'
                   AND d.revision = ls.last_checked_revision
                   AND NOT EXISTS (
                     SELECT 1 FROM documents succ
                     WHERE succ.base_document_id = d.id AND succ.doc_status = 'canonical'
                   )
               )
             )
         )
       RETURNING *`,
    )
    .bind(nowIso, lessonId)
    .first<LessonRow>();

  if (!updated) {
    throw new LessonDataError(
      "needs_check_not_clearable",
      "concurrent_drift_detected",
      `Cannot clear needs_check for lesson '${lessonId}': unresolved pending drift or source revision mismatch at commit time`,
      { lesson_id: lessonId },
    );
  }
  return updated;
}
