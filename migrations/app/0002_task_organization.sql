-- APP_DB 専用の Phase 1 後続マイグレーション（D-1）。
-- タスク一覧の版と整理案の項目別反映結果を保持するテーブルを追加する。
-- B2 の対象機能を有効化する前に適用する。

CREATE TABLE task_list_versions (
  owner_type TEXT,
  scheduled_date TEXT,
  version INTEGER,
  PRIMARY KEY (owner_type, scheduled_date)
);

CREATE TABLE task_organization_applied_items (
  proposal_message_id TEXT,
  item_key TEXT,
  operation_id TEXT,
  result_json TEXT,
  applied_at TEXT,
  PRIMARY KEY (proposal_message_id, item_key)
);
