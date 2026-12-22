import {
  isLessonCategory,
  isLessonSourceType,
  isLessonStatus,
  LessonDataError,
  type LessonFlag,
  type LessonStatus,
} from "./types";

/**
 * v0.9 §3-4 暫定共通識別条件（S-2 最終形決定前の G1 識別契約）。
 * 教訓行＝status 5値・教訓分類（memory/rule）・根拠種別（user_correction/verification/review）を持つ行。
 */
export function lessonRowSqlCondition(alias?: string): string {
  const prefix = alias ? `${alias}.` : "";
  return `(${prefix}status IN ('draft', 'approved', 'rejected', 'inactive', 'superseded') AND ${prefix}category IN ('memory', 'rule') AND ${prefix}source_type IN ('user_correction', 'verification', 'review'))`;
}

export function isLessonRecord(row: {
  status: unknown;
  category: unknown;
  source_type: unknown;
}): boolean {
  return (
    isLessonStatus(row.status) &&
    isLessonCategory(row.category) &&
    isLessonSourceType(row.source_type)
  );
}

/**
 * v0.9 §7②: is_active は status から一元的に導出する互換出力。
 * approved の時だけ 1、それ以外（draft / rejected / inactive / superseded）は 0。
 */
export function deriveIsActive(status: LessonStatus): LessonFlag {
  return status === "approved" ? 1 : 0;
}

/**
 * v0.9 §7 状態遷移表。
 * - draft -> approved / rejected / superseded
 * - approved -> inactive / superseded
 * - rejected / inactive / superseded からの遷移は不可（再採用は新しい下書き＋再承認で行う）
 */
export const ALLOWED_LESSON_TRANSITIONS: Readonly<Record<LessonStatus, readonly LessonStatus[]>> = {
  draft: ["approved", "rejected", "superseded"],
  approved: ["inactive", "superseded"],
  rejected: [],
  inactive: [],
  superseded: [],
};

export function isAllowedLessonTransition(from: LessonStatus, to: LessonStatus): boolean {
  return ALLOWED_LESSON_TRANSITIONS[from].includes(to);
}

export function assertAllowedLessonTransition(from: LessonStatus, to: LessonStatus): void {
  if (!isAllowedLessonTransition(from, to)) {
    throw new LessonDataError(
      "invalid_transition",
      `${from}_to_${to}_not_allowed`,
      `Lesson status transition from '${from}' to '${to}' is not allowed`,
      { from, to },
    );
  }
}
