-- APP_DB 専用のループエンジニアリング初版マイグレーション（フェーズG / G1）。
-- 設計書 v0.9 §3・§5・§6・§7・§23 および B8b 確定事項に基づき、以下の新規6テーブルを作成する。
-- 1. memories_and_rules: 教訓本体（基本設計 §3.4 の列 + B8b 確定列 + 改稿元・提案者・承認証跡の参照列）
-- 2. lesson_sources: 教訓の根拠参照（承認時点の版と再確認版を分離保持）
-- 3. lesson_claim_selections: 利用記録①（claim 時の選定・選外記録）
-- 4. lesson_references: 利用記録②（提示・参照時の記録）
-- 5. lesson_outcomes: 利用記録③（終了・検証時の利用・遵守・結果記録）
-- 6. lesson_check_pending: 根拠文書更新時の要確認未処理記録（付与の回復用）
--
-- 戻し手順（既存テーブル・既存データへの影響なし）：
--   DROP TABLE IF EXISTS lesson_check_pending;
--   DROP TABLE IF EXISTS lesson_outcomes;
--   DROP TABLE IF EXISTS lesson_references;
--   DROP TABLE IF EXISTS lesson_claim_selections;
--   DROP TABLE IF EXISTS lesson_sources;
--   DROP TABLE IF EXISTS memories_and_rules;

CREATE TABLE memories_and_rules (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT,
  category TEXT NOT NULL DEFAULT 'memory',
  title TEXT NOT NULL,
  content_md TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'approved', 'rejected', 'inactive', 'superseded')),
  is_active INTEGER NOT NULL DEFAULT 0
    CHECK (is_active IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1
    CHECK (revision >= 1),
  approved_by TEXT,
  approved_at TEXT,
  approval_ref TEXT,
  proposed_by_member_id TEXT REFERENCES ai_members(id),
  source_type TEXT
    CHECK (source_type IS NULL OR source_type IN ('user_correction', 'verification', 'review')),
  apply_target TEXT,
  apply_stage TEXT,
  auto_include INTEGER NOT NULL DEFAULT 0
    CHECK (auto_include IN (0, 1)),
  index_topic TEXT,
  index_summary TEXT,
  needs_check INTEGER NOT NULL DEFAULT 0
    CHECK (needs_check IN (0, 1)),
  needs_check_reason TEXT,
  revised_from_id TEXT REFERENCES memories_and_rules(id),
  replaced_by_id TEXT REFERENCES memories_and_rules(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (is_active = CASE WHEN status = 'approved' THEN 1 ELSE 0 END),
  CHECK (
    status != 'approved'
    OR (
      approved_by IS NOT NULL
      AND approved_at IS NOT NULL
      AND approval_ref IS NOT NULL
      AND source_type IS NOT NULL
    )
  ),
  CHECK (revised_from_id IS NULL OR revised_from_id != id),
  CHECK (replaced_by_id IS NULL OR replaced_by_id != id),
  CHECK (
    (status = 'superseded' AND replaced_by_id IS NOT NULL)
    OR (status != 'superseded' AND replaced_by_id IS NULL)
  )
);

CREATE INDEX idx_memories_and_rules_scope_status
  ON memories_and_rules(scope_type, scope_id, status, approved_at, id);

CREATE INDEX idx_memories_and_rules_replaced_by
  ON memories_and_rules(replaced_by_id)
  WHERE replaced_by_id IS NOT NULL;

CREATE TABLE lesson_sources (
  lesson_id TEXT NOT NULL REFERENCES memories_and_rules(id),
  source_kind TEXT NOT NULL
    CHECK (source_kind IN ('document', 'job', 'message')),
  source_id TEXT NOT NULL,
  source_revision INTEGER,
  last_checked_revision INTEGER,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (lesson_id, source_kind, source_id)
);

CREATE INDEX idx_lesson_sources_target
  ON lesson_sources(source_kind, source_id);

CREATE TABLE lesson_claim_selections (
  id TEXT PRIMARY KEY,
  lesson_id TEXT NOT NULL REFERENCES memories_and_rules(id),
  lesson_revision INTEGER NOT NULL CHECK (lesson_revision >= 1),
  job_id TEXT NOT NULL,
  attempt_generation INTEGER NOT NULL CHECK (attempt_generation >= 0),
  decision TEXT NOT NULL CHECK (decision IN ('selected', 'excluded')),
  selection_reason TEXT NOT NULL CHECK (length(trim(selection_reason)) > 0),
  is_relevant INTEGER CHECK (is_relevant IS NULL OR is_relevant IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (lesson_id, job_id, attempt_generation)
);

CREATE INDEX idx_lesson_claim_selections_job
  ON lesson_claim_selections(job_id, attempt_generation);

CREATE TABLE lesson_references (
  id TEXT PRIMARY KEY,
  lesson_id TEXT NOT NULL REFERENCES memories_and_rules(id),
  lesson_revision INTEGER NOT NULL CHECK (lesson_revision >= 1),
  lesson_project_id TEXT,
  reference_kind TEXT NOT NULL
    CHECK (reference_kind IN ('auto_presented', 'index_opened', 'consultation_read')),
  job_id TEXT,
  attempt_generation INTEGER CHECK (attempt_generation IS NULL OR attempt_generation >= 0),
  conversation_id TEXT,
  read_event_id TEXT,
  reader_type TEXT NOT NULL CHECK (reader_type IN ('ai_member', 'user', 'system')),
  reader_id TEXT NOT NULL CHECK (length(trim(reader_id)) > 0),
  referenced_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (
    (job_id IS NULL AND attempt_generation IS NULL)
    OR (job_id IS NOT NULL AND attempt_generation IS NOT NULL)
  ),
  CHECK (reference_kind = 'consultation_read' OR job_id IS NOT NULL),
  CHECK (
    reference_kind != 'consultation_read'
    OR (
      conversation_id IS NOT NULL AND length(trim(conversation_id)) > 0
      AND read_event_id IS NOT NULL AND length(trim(read_event_id)) > 0
    )
  )
);

CREATE UNIQUE INDEX idx_lesson_references_job_unique
  ON lesson_references(lesson_id, job_id, attempt_generation, reference_kind)
  WHERE job_id IS NOT NULL AND reference_kind != 'consultation_read';

CREATE UNIQUE INDEX idx_lesson_references_consultation_unique
  ON lesson_references(lesson_id, conversation_id, read_event_id)
  WHERE reference_kind = 'consultation_read';

CREATE INDEX idx_lesson_references_lesson
  ON lesson_references(lesson_id, referenced_at DESC);

CREATE INDEX idx_lesson_references_job
  ON lesson_references(job_id, attempt_generation)
  WHERE job_id IS NOT NULL;

CREATE TABLE lesson_outcomes (
  id TEXT PRIMARY KEY,
  lesson_id TEXT NOT NULL REFERENCES memories_and_rules(id),
  lesson_revision INTEGER NOT NULL CHECK (lesson_revision >= 1),
  job_id TEXT NOT NULL,
  attempt_generation INTEGER NOT NULL CHECK (attempt_generation >= 0),
  usage_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (usage_status IN ('used', 'not_used', 'misapplied', 'unknown')),
  relevance_confirmed INTEGER NOT NULL DEFAULT 0
    CHECK (relevance_confirmed IN (0, 1)),
  followed INTEGER CHECK (followed IS NULL OR followed IN (0, 1)),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('success', 'failed', 'corrected')),
  recorded_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (usage_status != 'not_used' OR relevance_confirmed = 1),
  UNIQUE (lesson_id, job_id, attempt_generation)
);

CREATE INDEX idx_lesson_outcomes_job
  ON lesson_outcomes(job_id, attempt_generation);

CREATE INDEX idx_lesson_outcomes_lesson_recorded
  ON lesson_outcomes(lesson_id, recorded_at DESC);

CREATE TABLE lesson_check_pending (
  id TEXT PRIMARY KEY,
  lesson_id TEXT NOT NULL REFERENCES memories_and_rules(id),
  source_kind TEXT NOT NULL
    CHECK (source_kind IN ('document', 'job', 'message')),
  source_id TEXT NOT NULL,
  drift_kind TEXT NOT NULL
    CHECK (drift_kind IN ('update', 'superseded', 'unreachable')),
  observed_revision INTEGER,
  successor_source_id TEXT,
  detected_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_checked_revision INTEGER CHECK (resolved_checked_revision IS NULL OR resolved_checked_revision >= 1),
  resolution TEXT CHECK (resolution IN ('still_valid', 'superseded', 'unclear')),
  disposition_checked_at TEXT,
  resolution_note TEXT,
  created_at TEXT NOT NULL,
  CHECK (
    (resolved_at IS NULL AND resolved_checked_revision IS NULL AND (resolution IS NULL OR resolution = 'unclear'))
    OR (resolved_at IS NOT NULL AND resolved_checked_revision IS NOT NULL AND resolution IS NOT NULL
        AND resolution IN ('still_valid', 'superseded'))
  ),
  CHECK ((resolution IS NULL) = (disposition_checked_at IS NULL)),
  CHECK (resolution IS NOT 'superseded' OR drift_kind = 'superseded')
);

CREATE INDEX idx_lesson_check_pending_lesson
  ON lesson_check_pending(lesson_id, resolved_at, detected_at DESC);
