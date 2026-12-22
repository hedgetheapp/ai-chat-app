import { lessonRowSqlCondition } from "./state";
import {
  LessonDataError,
  type LessonIndexEntry,
  type LessonRow,
  type RecallCandidatesInput,
  type RecallCandidatesResult,
  type RecallIneligibleReason,
  type RecallLessonByIdInput,
  type RecallLessonByIdResult,
} from "./types";

const MAX_AUTO_LESSONS = 3;

type EligibilityCheckRow = {
  project_status: string;
  member_eligible: number;
};

function optionalTrimmedString(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function isKnownOperationKind(value: string | null | undefined): boolean {
  const normalized = optionalTrimmedString(value);
  if (normalized === null) return false;
  return normalized.toLowerCase() !== "unknown";
}

function resolveEligibilityReason(
  row: EligibilityCheckRow | undefined,
): RecallIneligibleReason | null {
  if (!row) {
    return "project_not_found";
  }
  if (row.project_status !== "active") {
    return "project_archived";
  }
  if (row.member_eligible !== 1) {
    return "member_not_eligible";
  }
  return null;
}

function buildEligibilityCheckStatement(
  db: D1Database,
  projectId: string,
  memberId: string,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT
         p.status AS project_status,
         EXISTS (
           SELECT 1
           FROM project_members pm
           INNER JOIN ai_members m ON m.id = pm.member_id
           WHERE pm.project_id = p.id
             AND pm.member_id = ?
             AND pm.is_active = 1
             AND m.is_archived = 0
         ) AS member_eligible
       FROM projects p
       WHERE p.id = ?`,
    )
    .bind(memberId, projectId);
}

const MEMBER_ELIGIBILITY_EXISTS_SQL = `EXISTS (
  SELECT 1
  FROM project_members pm
  INNER JOIN ai_members m ON m.id = pm.member_id
  WHERE pm.project_id = p.id
    AND pm.member_id = ?
    AND pm.is_active = 1
    AND m.is_archived = 0
)`;

/**
 * メンバー向け想起候補の読み出し口（G3 向け。v0.9 §5・§13 共通の参照条件を強制）。
 * - 義務2: member_id 必須（欠落時はデータなし＋理由）。活動中プロジェクト・所属有効・本人非アーカイブを最終 SELECT 自体に組み込む。
 * - 義務5: 本文上限 3 件を読み出し口で強制（max_auto > 3 でも 3 件まで）。operation_kind 未指定・unknown なら自動選定しない。
 *   優先順位は prioritized_lesson_ids（教訓 ID の順序つき集合）で受け、指定順に先頭へ並べる。
 * - 義務8: 教訓識別条件（status / category in memory,rule / source_type 有効）を目次・本文取得の両方に適用。
 * - 任意改善: 目次は必要列のみ SELECT し、選定された最大 3 件の ID だけ本文（content_md）を取得する。
 */
export async function listRecallCandidates(
  db: D1Database,
  input: RecallCandidatesInput,
): Promise<RecallCandidatesResult> {
  const projectId = typeof input.project_id === "string" ? input.project_id.trim() : "";
  if (projectId.length === 0) {
    throw new LessonDataError(
      "validation_error",
      "project_id_required",
      "project_id must be a non-empty string",
    );
  }

  const rawMaxAuto = input.max_auto ?? MAX_AUTO_LESSONS;
  if (!Number.isSafeInteger(rawMaxAuto) || rawMaxAuto < 0) {
    throw new LessonDataError(
      "validation_error",
      "invalid_max_auto",
      "max_auto must be a non-negative safe integer",
      { max_auto: rawMaxAuto },
    );
  }
  const effectiveMaxAuto = Math.min(rawMaxAuto, MAX_AUTO_LESSONS);

  const memberId = optionalTrimmedString(input.member_id);
  if (memberId === null) {
    return {
      eligible: false,
      ineligible_reason: "member_id_required",
      auto: [],
      auto_overflow: [],
      index: [],
    };
  }

  // 単一 batch 内で資格判定と目次列限定 SELECT（資格条件込み）を同時実行する。
  const [eligRes, indexRes] = await db.batch([
    buildEligibilityCheckStatement(db, projectId, memberId),
    db
      .prepare(
        `SELECT
           mr.id,
           mr.revision,
           mr.title,
           mr.category,
           mr.index_topic,
           mr.index_summary,
           mr.apply_target,
           mr.apply_stage,
           mr.auto_include,
           mr.needs_check,
           mr.approved_at
         FROM memories_and_rules mr
         INNER JOIN projects p
           ON p.id = mr.scope_id
          AND p.status = 'active'
         WHERE mr.scope_type = 'project'
           AND mr.scope_id = ?
           AND mr.status = 'approved'
           AND mr.is_active = 1
           AND ${lessonRowSqlCondition("mr")}
           AND ${MEMBER_ELIGIBILITY_EXISTS_SQL}
         ORDER BY mr.approved_at ASC, mr.id ASC`,
      )
      .bind(projectId, memberId),
  ]);

  const ineligibleReason = resolveEligibilityReason(
    (eligRes?.results as EligibilityCheckRow[] | undefined)?.[0],
  );
  if (ineligibleReason !== null) {
    return {
      eligible: false,
      ineligible_reason: ineligibleReason,
      auto: [],
      auto_overflow: [],
      index: [],
    };
  }

  const index = (indexRes?.results as LessonIndexEntry[] | undefined) ?? [];

  const applyTarget = optionalTrimmedString(input.apply_target);
  const applyStage = optionalTrimmedString(input.apply_stage);

  // 対象・段階・操作種別のいずれかが未指定／不明なら自動選定しない（v0.9 §5、義務5）。
  if (applyTarget === null || applyStage === null || !isKnownOperationKind(input.operation_kind)) {
    return {
      eligible: true,
      ineligible_reason: null,
      auto: [],
      auto_overflow: [],
      index,
    };
  }

  const excludedSet = new Set(input.excluded_lesson_ids ?? []);
  const matched = index.filter(
    (entry) =>
      entry.auto_include === 1 &&
      entry.apply_target === applyTarget &&
      entry.apply_stage === applyStage &&
      !excludedSet.has(entry.id),
  );

  // 優先する教訓 ID の順序つき集合が渡されていれば指定順に先頭へ並べ、残りは SQL の承認古い順・ID 昇順を保持する。
  const priorityRank = new Map<string, number>();
  for (const rawId of input.prioritized_lesson_ids ?? []) {
    const trimmed = rawId.trim();
    if (trimmed.length > 0 && !priorityRank.has(trimmed)) {
      priorityRank.set(trimmed, priorityRank.size);
    }
  }

  const ordered =
    priorityRank.size > 0
      ? matched
          .map((entry, idx) => ({ entry, idx, rank: priorityRank.get(entry.id) }))
          .sort((a, b) => {
            if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
            if (a.rank !== undefined) return -1;
            if (b.rank !== undefined) return 1;
            return a.idx - b.idx;
          })
          .map((item) => item.entry)
      : matched;

  const selectedEntries = ordered.slice(0, effectiveMaxAuto);
  const overflowEntries = ordered.slice(effectiveMaxAuto);

  if (selectedEntries.length === 0) {
    return {
      eligible: true,
      ineligible_reason: null,
      auto: [],
      auto_overflow: overflowEntries,
      index,
    };
  }

  // 選定された最大 3 件の ID だけ本文（content_md）を取得する（最終 SELECT にも資格条件・教訓識別条件を適用）。
  const selectedIds = selectedEntries.map((entry) => entry.id);
  const placeholders = selectedIds.map(() => "?").join(", ");
  const [bodyEligRes, bodyRes] = await db.batch([
    buildEligibilityCheckStatement(db, projectId, memberId),
    db
      .prepare(
        `SELECT mr.*
         FROM memories_and_rules mr
         INNER JOIN projects p
           ON p.id = mr.scope_id
          AND p.status = 'active'
         WHERE mr.id IN (${placeholders})
           AND mr.scope_type = 'project'
           AND mr.scope_id = ?
           AND mr.status = 'approved'
           AND mr.is_active = 1
           AND ${lessonRowSqlCondition("mr")}
           AND ${MEMBER_ELIGIBILITY_EXISTS_SQL}`,
      )
      .bind(...selectedIds, projectId, memberId),
  ]);

  const bodyIneligibleReason = resolveEligibilityReason(
    (bodyEligRes?.results as EligibilityCheckRow[] | undefined)?.[0],
  );
  if (bodyIneligibleReason !== null) {
    return {
      eligible: false,
      ineligible_reason: bodyIneligibleReason,
      auto: [],
      auto_overflow: [],
      index: [],
    };
  }

  const rowsById = new Map<string, LessonRow>();
  for (const row of (bodyRes?.results as LessonRow[] | undefined) ?? []) {
    rowsById.set(row.id, row);
  }
  const autoRows: LessonRow[] = [];
  for (const id of selectedIds) {
    const row = rowsById.get(id);
    if (row) {
      autoRows.push(row);
    }
  }

  return {
    eligible: true,
    ineligible_reason: null,
    auto: autoRows,
    auto_overflow: overflowEntries,
    index,
  };
}

/**
 * メンバー向けの個別本文取得（G3 目次からの本文取得用）。
 * - 義務2: member_id 必須（欠落時は eligible=false, ineligible_reason='member_id_required', lesson=null）。
 *   活動中プロジェクト・所属有効・本人非アーカイブ・承認済み有効版を最終 SELECT 自体に適用する。
 * - 義務8: 教訓識別条件を最終 SELECT に適用する。
 */
export async function getRecallLessonById(
  db: D1Database,
  input: RecallLessonByIdInput,
): Promise<RecallLessonByIdResult> {
  const projectId = optionalTrimmedString(input.project_id);
  const memberId = optionalTrimmedString(input.member_id);
  const lessonId = optionalTrimmedString(input.lesson_id);

  if (memberId === null) {
    return {
      eligible: false,
      ineligible_reason: "member_id_required",
      lesson: null,
    };
  }
  if (projectId === null) {
    return {
      eligible: false,
      ineligible_reason: "project_not_found",
      lesson: null,
    };
  }
  if (lessonId === null) {
    const elig = await buildEligibilityCheckStatement(
      db,
      projectId,
      memberId,
    ).first<EligibilityCheckRow>();
    const reason = resolveEligibilityReason(elig ?? undefined);
    if (reason !== null) {
      return { eligible: false, ineligible_reason: reason, lesson: null };
    }
    return { eligible: true, ineligible_reason: null, lesson: null };
  }

  const [eligRes, rowRes] = await db.batch([
    buildEligibilityCheckStatement(db, projectId, memberId),
    db
      .prepare(
        `SELECT mr.*
         FROM memories_and_rules mr
         INNER JOIN projects p
           ON p.id = mr.scope_id
          AND p.status = 'active'
         WHERE mr.id = ?
           AND mr.scope_type = 'project'
           AND mr.scope_id = ?
           AND mr.status = 'approved'
           AND mr.is_active = 1
           AND ${lessonRowSqlCondition("mr")}
           AND ${MEMBER_ELIGIBILITY_EXISTS_SQL}`,
      )
      .bind(lessonId, projectId, memberId),
  ]);

  const ineligibleReason = resolveEligibilityReason(
    (eligRes?.results as EligibilityCheckRow[] | undefined)?.[0],
  );
  if (ineligibleReason !== null) {
    return {
      eligible: false,
      ineligible_reason: ineligibleReason,
      lesson: null,
    };
  }

  const lesson = ((rowRes?.results as LessonRow[] | undefined) ?? [])[0] ?? null;
  return {
    eligible: true,
    ineligible_reason: null,
    lesson,
  };
}
