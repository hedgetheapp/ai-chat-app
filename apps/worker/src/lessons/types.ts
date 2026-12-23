export type LessonFlag = 0 | 1;

export const LESSON_STATUSES = ["draft", "approved", "rejected", "inactive", "superseded"] as const;
export type LessonStatus = (typeof LESSON_STATUSES)[number];

export const LESSON_SOURCE_TYPES = ["user_correction", "verification", "review"] as const;
export type LessonSourceType = (typeof LESSON_SOURCE_TYPES)[number];

export const LESSON_SOURCE_KINDS = ["document", "job", "message"] as const;
export type LessonSourceKind = (typeof LESSON_SOURCE_KINDS)[number];

export const LESSON_CATEGORIES = ["memory", "rule"] as const;
export type LessonCategory = (typeof LESSON_CATEGORIES)[number];

export const LESSON_SCOPE_TYPES = ["project", "global", "member"] as const;
export type LessonScopeType = (typeof LESSON_SCOPE_TYPES)[number];

export const LESSON_DRIFT_KINDS = ["update", "superseded", "unreachable"] as const;
export type LessonDriftKind = (typeof LESSON_DRIFT_KINDS)[number];

export const LESSON_CLAIM_DECISIONS = ["selected", "excluded"] as const;
export type LessonClaimDecision = (typeof LESSON_CLAIM_DECISIONS)[number];

export const LESSON_REFERENCE_KINDS = [
  "auto_presented",
  "index_opened",
  "consultation_read",
] as const;
export type LessonReferenceKind = (typeof LESSON_REFERENCE_KINDS)[number];

export const LESSON_READER_TYPES = ["ai_member", "user", "system"] as const;
export type LessonReaderType = (typeof LESSON_READER_TYPES)[number];

export const LESSON_USAGE_STATUSES = ["used", "not_used", "misapplied", "unknown"] as const;
export type LessonUsageStatus = (typeof LESSON_USAGE_STATUSES)[number];

export const LESSON_OUTCOMES = ["success", "failed", "corrected"] as const;
export type LessonOutcome = (typeof LESSON_OUTCOMES)[number];

export type LessonProposerType = "ai_member" | "user" | "system";

export type LessonRow = {
  id: string;
  scope_type: LessonScopeType;
  scope_id: string | null;
  category: LessonCategory;
  title: string;
  content_md: string;
  status: LessonStatus;
  is_active: LessonFlag;
  revision: number;
  approved_by: string | null;
  approved_at: string | null;
  approval_ref: string | null;
  proposed_by_member_id: string | null;
  proposed_by_type: LessonProposerType | null;
  proposed_by_id: string | null;
  source_type: LessonSourceType | null;
  apply_target: string | null;
  apply_stage: string | null;
  auto_include: LessonFlag;
  index_topic: string | null;
  index_summary: string | null;
  needs_check: LessonFlag;
  needs_check_reason: string | null;
  revised_from_id: string | null;
  replaced_by_id: string | null;
  created_at: string;
  updated_at: string;
};

export type LessonSourceRow = {
  lesson_id: string;
  source_kind: LessonSourceKind;
  source_id: string;
  source_revision: number | null;
  last_checked_revision: number | null;
  last_checked_at: string | null;
  created_at: string;
};

export type LessonResolution = "still_valid" | "superseded" | "unclear";

export type DisplayedLessonSource =
  | { source_kind: "document"; source_id: string; source_revision: number }
  | { source_kind: "job" | "message"; source_id: string };

export type LessonCheckPendingRow = {
  id: string;
  lesson_id: string;
  source_kind: LessonSourceKind;
  source_id: string;
  drift_kind: LessonDriftKind;
  observed_revision: number | null;
  successor_source_id: string | null;
  detected_at: string;
  resolved_at: string | null;
  resolved_checked_revision: number | null;
  resolution: LessonResolution | null;
  disposition_checked_at: string | null;
  resolution_note: string | null;
  created_at: string;
};

export type LessonClaimSelectionRow = {
  id: string;
  lesson_id: string;
  lesson_revision: number;
  job_id: string;
  attempt_generation: number;
  decision: LessonClaimDecision;
  selection_reason: string;
  is_relevant: LessonFlag | null;
  created_at: string;
};

export type LessonReferenceRow = {
  id: string;
  lesson_id: string;
  lesson_revision: number;
  lesson_project_id: string | null;
  reference_kind: LessonReferenceKind;
  job_id: string | null;
  attempt_generation: number | null;
  conversation_id: string | null;
  read_event_id: string | null;
  reader_type: LessonReaderType;
  reader_id: string;
  referenced_at: string;
  created_at: string;
};

export type LessonOutcomeRow = {
  id: string;
  lesson_id: string;
  lesson_revision: number;
  job_id: string;
  attempt_generation: number;
  usage_status: LessonUsageStatus;
  relevance_confirmed: LessonFlag;
  followed: LessonFlag | null;
  outcome: LessonOutcome | null;
  recorded_at: string;
  created_at: string;
};

export type LessonErrorCode =
  | "validation_error"
  | "not_found"
  | "invalid_transition"
  | "conflict"
  | "invalid_replacement"
  | "needs_check_not_clearable";

export class LessonDataError extends Error {
  readonly code: LessonErrorCode;
  readonly reason: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: LessonErrorCode,
    reason: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LessonDataError";
    this.code = code;
    this.reason = reason;
    this.details = details;
  }
}

export type LessonClockOptions = {
  now?: () => number;
};

export type CreateLessonSourceInput = {
  source_kind: LessonSourceKind;
  source_id: string;
  source_revision?: number | null;
  last_checked_revision?: number | null;
};

export type CreateLessonDraftInput = {
  scope_type?: LessonScopeType;
  scope_id: string;
  category?: LessonCategory;
  title: string;
  content_md: string;
  source_type: LessonSourceType;
  proposed_by_member_id?: string | null;
  proposed_by_type?: LessonProposerType | null;
  proposed_by_id?: string | null;
  apply_target?: string | null;
  apply_stage?: string | null;
  auto_include?: boolean | LessonFlag;
  index_topic?: string | null;
  index_summary?: string | null;
  sources?: readonly CreateLessonSourceInput[];
};

export type ReviseLessonInput = {
  title?: string;
  content_md?: string;
  category?: LessonCategory;
  source_type?: LessonSourceType;
  proposed_by_member_id?: string | null;
  proposed_by_type?: LessonProposerType | null;
  proposed_by_id?: string | null;
  apply_target?: string | null;
  apply_stage?: string | null;
  auto_include?: boolean | LessonFlag;
  index_topic?: string | null;
  index_summary?: string | null;
  expected_revision?: number;
  sources?: readonly CreateLessonSourceInput[];
};

export type ApproveLessonInput = {
  approved_by: string;
  approved_at?: string;
  approval_ref: string;
  expected_revision: number;
  supersede_lesson_id?: string | null;
  expected_sources: readonly DisplayedLessonSource[];
};

export type AdminLessonReadAccess = "admin_internal";

export type AdminLessonLookupInput = {
  lesson_id: string;
  access: AdminLessonReadAccess;
};

export type AdminFindLessonsBySourceInput = {
  source_kind: LessonSourceKind;
  source_id: string;
  access: AdminLessonReadAccess;
};

export type RecordClaimSelectionInput = {
  lesson_id: string;
  lesson_revision: number;
  job_id: string;
  attempt_generation: number;
  decision: LessonClaimDecision;
  selection_reason: string;
  is_relevant?: boolean | LessonFlag | null;
};

type RecordLessonReferenceBaseInput = {
  lesson_id: string;
  lesson_revision: number;
  lesson_project_id?: string | null;
  reader_type: LessonReaderType;
  reader_id: string;
  referenced_at?: string;
};

export type RecordLessonReferenceInput =
  | (RecordLessonReferenceBaseInput & {
      reference_kind: "auto_presented" | "index_opened";
      job_id: string;
      attempt_generation: number;
      conversation_id?: string | null;
      read_event_id?: string | null;
    })
  | (RecordLessonReferenceBaseInput & {
      reference_kind: "consultation_read";
      conversation_id: string;
      read_event_id: string;
      job_id?: string | null;
      attempt_generation?: number | null;
    });

export type RecordLessonOutcomeInput = {
  lesson_id: string;
  lesson_revision: number;
  job_id: string;
  attempt_generation: number;
  usage_status?: LessonUsageStatus | null;
  relevance_confirmed?: boolean | LessonFlag;
  followed?: boolean | LessonFlag | null;
  outcome?: LessonOutcome | null;
  recorded_at?: string;
};

export type UsageWriteResult<TRow> =
  | { recorded: true; reason: "recorded"; row: TRow }
  | {
      recorded: false;
      reason: "duplicate" | "stale_generation" | "future_generation" | "job_not_found";
      row: null;
    };

export type LessonUsageSummary = {
  lesson_id: string;
  /** 実利用（used + misapplied、正規世代のみ）の最終利用時刻 */
  last_used_at: string | null;
  /** 実利用回数（used + misapplied、正規世代のみ） */
  used_count: number;
  /** 正しく利用した回数（used のみ、正規世代のみ） */
  correctly_used_count: number;
  /** 関連確認済み不使用回数（not_used、正規世代のみ） */
  not_used_count: number;
  /** 誤適用回数（misapplied、正規世代のみ） */
  misapplied_count: number;
  /** 未観測回数（unknown、正規世代のみ） */
  unknown_count: number;
  /** 従ったのに失敗・訂正された回数（正規世代のみ） */
  followed_failed_or_corrected_count: number;
  /** 採用世代分の参照回数（job 紐づきは ai_jobs.attempt_generation 一致分のみ） */
  adopted_auto_presented_count: number;
  adopted_index_opened_count: number;
  adopted_consultation_read_count: number;
  /** 生履歴の参照回数（全世代の実アクセス合算） */
  raw_auto_presented_count: number;
  raw_index_opened_count: number;
  raw_consultation_read_count: number;
};

export type LessonIndexEntry = {
  id: string;
  revision: number;
  title: string;
  category: LessonCategory;
  index_topic: string | null;
  index_summary: string | null;
  apply_target: string | null;
  apply_stage: string | null;
  auto_include: LessonFlag;
  needs_check: LessonFlag;
  approved_at: string | null;
};

export type RecallCandidatesInput = {
  project_id: string;
  member_id: string;
  apply_target?: string | null;
  apply_stage?: string | null;
  operation_kind?: string | null;
  max_auto?: number;
  prioritized_lesson_ids?: readonly string[];
  excluded_lesson_ids?: readonly string[];
};

export type RecallIneligibleReason =
  | "project_not_found"
  | "project_archived"
  | "member_id_required"
  | "member_not_eligible";

export type RecallCandidatesResult = {
  eligible: boolean;
  ineligible_reason: RecallIneligibleReason | null;
  auto: LessonRow[];
  auto_overflow: LessonIndexEntry[];
  index: LessonIndexEntry[];
};

export type RecallLessonByIdInput = {
  project_id: string;
  lesson_id: string;
  member_id: string;
};

export type RecallLessonByIdResult = {
  eligible: boolean;
  ineligible_reason: RecallIneligibleReason | null;
  lesson: LessonRow | null;
};

export function isLessonStatus(value: unknown): value is LessonStatus {
  return typeof value === "string" && (LESSON_STATUSES as readonly string[]).includes(value);
}

export function isLessonSourceType(value: unknown): value is LessonSourceType {
  return typeof value === "string" && (LESSON_SOURCE_TYPES as readonly string[]).includes(value);
}

export function isLessonSourceKind(value: unknown): value is LessonSourceKind {
  return typeof value === "string" && (LESSON_SOURCE_KINDS as readonly string[]).includes(value);
}

export function isLessonCategory(value: unknown): value is LessonCategory {
  return typeof value === "string" && (LESSON_CATEGORIES as readonly string[]).includes(value);
}

export function isLessonScopeType(value: unknown): value is LessonScopeType {
  return typeof value === "string" && (LESSON_SCOPE_TYPES as readonly string[]).includes(value);
}

export function isLessonDriftKind(value: unknown): value is LessonDriftKind {
  return typeof value === "string" && (LESSON_DRIFT_KINDS as readonly string[]).includes(value);
}

export function isLessonClaimDecision(value: unknown): value is LessonClaimDecision {
  return typeof value === "string" && (LESSON_CLAIM_DECISIONS as readonly string[]).includes(value);
}

export function isLessonReferenceKind(value: unknown): value is LessonReferenceKind {
  return typeof value === "string" && (LESSON_REFERENCE_KINDS as readonly string[]).includes(value);
}

export function isLessonReaderType(value: unknown): value is LessonReaderType {
  return typeof value === "string" && (LESSON_READER_TYPES as readonly string[]).includes(value);
}

export function isLessonUsageStatus(value: unknown): value is LessonUsageStatus {
  return typeof value === "string" && (LESSON_USAGE_STATUSES as readonly string[]).includes(value);
}

export function isLessonOutcome(value: unknown): value is LessonOutcome {
  return typeof value === "string" && (LESSON_OUTCOMES as readonly string[]).includes(value);
}
