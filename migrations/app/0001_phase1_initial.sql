-- APP_DB 専用の Phase 1 初回マイグレーション。
-- docs/architecture.md §3.4 のうち、初回対象の16テーブルと16明示インデックスを作成する。
-- 0002 のタスク整理テーブル、0003 の documents.base_document_revision、
-- 0004 の runner_heartbeats、0005 の ai_members.icon_preset_id は後続で追加する。
-- Phase 2 以降のテーブル、導入時期未確定の memories_and_rules、シードは対象外。

-- 0. 単一利用者マッピング & RPG プロフィール
CREATE TABLE app_users (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  auth_subject_id TEXT NOT NULL UNIQUE,     -- AUTH_DB 側の user.id と紐づけ
  display_name TEXT NOT NULL,
  ui_mode TEXT NOT NULL DEFAULT 'home_rpg', -- 'home_rpg' | 'company_business'
  commander_level INTEGER NOT NULL DEFAULT 1,
  commander_exp INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 1. AI 接続先・能力定義・モデル一覧
CREATE TABLE ai_providers (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  provider_key TEXT NOT NULL UNIQUE,        -- 'gemini_agy' | 'chatgpt_plan' | 'muse_gadget' | 'codex_exec' | custom
  display_name TEXT NOT NULL,
  adapter_type TEXT NOT NULL,               -- 実行役アダプタ識別子
  is_enabled INTEGER NOT NULL DEFAULT 1,    -- 0=無効化（履歴・戦歴は保護）
  -- 接続別能力フラグ（引き継ぎ §2 / 出口判断 B）
  supports_model_selection INTEGER NOT NULL DEFAULT 0,
  supports_effort_selection INTEGER NOT NULL DEFAULT 0,
  supports_custom_prompt INTEGER NOT NULL DEFAULT 0,
  supports_usage_reporting INTEGER NOT NULL DEFAULT 0,
  supports_server_session INTEGER NOT NULL DEFAULT 0,
  supports_file_injection INTEGER NOT NULL DEFAULT 0,
  supports_streaming INTEGER NOT NULL DEFAULT 0,
  observed_model_only INTEGER NOT NULL DEFAULT 0, -- Muse のように選択不可・観測のみ
  capabilities_meta_json TEXT,              -- 許容 effort 一覧・履歴再構成上限等の拡張メタ
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE ai_provider_models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES ai_providers(id),
  model_slug TEXT NOT NULL,                 -- CLI に渡す値
  display_name TEXT NOT NULL,
  allowed_efforts_json TEXT,                -- 例: ["low","medium","high","xhigh"]
  is_default INTEGER NOT NULL DEFAULT 0,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(provider_id, model_slug)
);

-- 2. AI メンバー名鑑 & プロジェクト配属
CREATE TABLE ai_members (
  id TEXT PRIMARY KEY,                      -- UUIDv7（モデル入替しても不変）
  name TEXT NOT NULL,                       -- 呼び名（例: ネオン、カーボン、たわし）
  role_title TEXT NOT NULL DEFAULT '',      -- 肩書きメモ（例: オーケストレーター）
  provider_id TEXT NOT NULL REFERENCES ai_providers(id),
  default_model TEXT,                       -- 接続非対応時は NULL
  default_effort TEXT,                      -- 接続非対応時は NULL
  default_custom_prompt TEXT,               -- 接続非対応時は NULL
  -- RPG 育成ステータス（Phase 1 から裏で自動蓄積、会社モード中も継続）
  rpg_level INTEGER NOT NULL DEFAULT 1,
  rpg_exp INTEGER NOT NULL DEFAULT 0,
  rpg_title TEXT NOT NULL DEFAULT '',       -- 獲得称号
  rpg_frame_tier TEXT NOT NULL DEFAULT 'bronze', -- bronze/silver/gold/epic
  total_active_sec INTEGER NOT NULL DEFAULT 0,
  completed_tasks_count INTEGER NOT NULL DEFAULT 0,
  created_docs_count INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',    -- active | archived
  sort_order REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE project_members (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  member_id TEXT NOT NULL REFERENCES ai_members(id),
  override_model TEXT,                      -- NULL なら member.default_model
  override_effort TEXT,                     -- NULL なら member.default_effort
  override_custom_prompt TEXT,              -- NULL なら member.default_custom_prompt
  project_prompt_append TEXT,               -- プロジェクト固有の追加指示
  is_chair INTEGER NOT NULL DEFAULT 0,      -- 全員相談時の既定議長フラグ
  is_active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, member_id)
);

-- 3. 会話 & メッセージ
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,                      -- UUIDv7（①会話セッション ID）
  scope_type TEXT NOT NULL,                 -- 'main' | 'project_stream' | 'thread'
  project_id TEXT REFERENCES projects(id),  -- scope_type='main' のとき NULL
  parent_conversation_id TEXT REFERENCES conversations(id), -- スレッド親会話
  root_message_id TEXT,                     -- スレッド分岐元の message.id
  title TEXT NOT NULL DEFAULT '',
  reply_count INTEGER NOT NULL DEFAULT 0,
  -- 重要2対応: 会話内の厳密順序採番カウンタ（D1 採番が正本）
  last_server_seq INTEGER NOT NULL DEFAULT 0, -- メッセージ確定順の単調連番（一覧・差分同期カーソル）
  last_turn_seq INTEGER NOT NULL DEFAULT 0,   -- ユーザー投稿ターン順の単調連番（claim順序・履歴境界）
  last_message_at TEXT,
  is_archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_conversations_project ON conversations(project_id, scope_type, last_message_at DESC);
CREATE INDEX idx_conversations_root_msg ON conversations(root_message_id);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,                      -- クライアント採番 message_id (UUIDv7) = 冪等キー
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  project_id TEXT REFERENCES projects(id),  -- プロジェクト内全返信一覧の高速検索用
  -- 重要2対応: サーバー採番順序
  server_seq INTEGER NOT NULL,              -- 会話内確定連番（UNIQUE(conversation_id, server_seq)）
  turn_seq INTEGER NOT NULL,                -- 所属する投稿ターン番号（ユーザー投稿とその応答群で同一）
  sender_type TEXT NOT NULL,                -- 'user' | 'ai_member' | 'system'
  sender_member_id TEXT REFERENCES ai_members(id),
  content_md TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'accepted', -- accepted | completed | cancelled | failed
  job_id TEXT,                              -- 応答元または起動トリガとなった ai_jobs.id
  structured_actions_json TEXT,             -- タスク整理提案・ドキュメント生成参照等
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(conversation_id, server_seq)
);
CREATE INDEX idx_messages_conv_seq ON messages(conversation_id, server_seq ASC);
CREATE INDEX idx_messages_conv_turn ON messages(conversation_id, turn_seq ASC, server_seq ASC);
CREATE INDEX idx_messages_proj_time ON messages(project_id, created_at DESC);

-- 4. 冪等操作・AI 実行セッション・ジョブ管理
CREATE TABLE operations (
  app_user_id TEXT NOT NULL REFERENCES app_users(id),
  operation_id TEXT NOT NULL,               -- クライアント採番の冪等キー（message_id 等）
  command_type TEXT NOT NULL,               -- TEXT NOT NULL（CHECK 制約なし）
  request_fingerprint TEXT NOT NULL,        -- 入力ハッシュ（同ID異内容 → 409 検知）
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (app_user_id, operation_id)
);

-- 差し止め級対応: 接続側の継続 ID は「再利用可能な補助状態」として管理する
CREATE TABLE ai_execution_sessions (
  id TEXT PRIMARY KEY,                      -- UUIDv7（②AI 実行セッション行 ID）
  provider_id TEXT NOT NULL REFERENCES ai_providers(id),
  member_id TEXT NOT NULL REFERENCES ai_members(id),
  project_id TEXT REFERENCES projects(id),
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  provider_session_id TEXT,                 -- agy: conversation_id / codex: thread_id / muse: uuid / chatgpt: NULL
  session_mode TEXT NOT NULL,               -- 'server_managed_aux' | 'client_history_replay'
  -- 継続可能性と汚染管理（D1 バッチでジョブ確定と原子的に更新）
  continuity_state TEXT NOT NULL DEFAULT 'clean', -- 'clean' | 'dirty_uncommitted' | 'expired' | 'unresumable' | 'closed'
  invalidated_reason TEXT,                  -- 'lease_expired_before_commit' | 'cancelled' | 'local_state_missing' | 'config_changed' 等
  synced_history_fingerprint TEXT,          -- 実際に渡した履歴・入力・確定応答の順序付き履歴指紋（SHA-256、再利用照合キー；未対応接続は NULL）
  synced_through_turn_seq INTEGER NOT NULL DEFAULT 0,   -- 参考・診断用：最後に確定したターン番号（再利用判定には単独使用しない）
  synced_through_server_seq INTEGER NOT NULL DEFAULT 0, -- 参考・診断用：最後に確定したメッセージ server_seq（再利用判定には単独使用しない）
  last_committed_job_id TEXT,               -- 最後にこの継続先を確定させた ai_jobs.id
  in_flight_job_id TEXT,                    -- 現在この継続先を仮押さえ中の ai_jobs.id（NULL なら未使用）
  in_flight_generation INTEGER,             -- 仮押さえ中の attempt_generation
  effective_config_hash TEXT NOT NULL,      -- モデル・推論・カスタムプロンプト・資料前提のハッシュ
  runtime_env_id TEXT,                      -- ローカル状態依存接続の実行環境識別子（VM 移設検知用）
  -- 実行メタデータ（非対応項目はすべて NULL）
  requested_model TEXT,
  requested_effort TEXT,
  actual_model TEXT,                        -- サーバー報告の実使用モデル（取得不可時は NULL）
  actual_effort TEXT,                       -- サーバー報告の実使用 effort（取得不可時は NULL）
  observed_model TEXT,                      -- Muse 等の読み取り専用観測モデル
  committed_turn_count INTEGER NOT NULL DEFAULT 0, -- アプリ側で確定したターン数
  provider_reported_turns INTEGER,          -- 接続側が報告したターン数（取得不可時は NULL）
  usage_input_tokens INTEGER,
  usage_output_tokens INTEGER,
  usage_thinking_tokens INTEGER,
  usage_cache_read_tokens INTEGER,
  usage_total_tokens INTEGER,
  last_used_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_exec_sessions_reuse ON ai_execution_sessions(
  conversation_id, member_id, continuity_state, synced_history_fingerprint, last_used_at DESC
);
CREATE INDEX idx_exec_sessions_inflight ON ai_execution_sessions(in_flight_job_id);

CREATE TABLE ai_jobs (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  message_id TEXT NOT NULL REFERENCES messages(id),
  project_id TEXT REFERENCES projects(id),
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  -- 重要2対応: 会話順序・同時指名グループ・履歴境界および先行履歴指紋の固定
  turn_group_id TEXT NOT NULL,              -- 同一ユーザー投稿から生じたジョブ群の識別子（= message_id）
  turn_seq INTEGER NOT NULL,                -- 投稿の turn_seq（先行ターン未終端の間は claim 不可）
  history_cutoff_turn_seq INTEGER,          -- 初回 claim 時に固定する参照履歴の turn_seq 境界
  history_cutoff_server_seq INTEGER,        -- 初回 claim 時に固定する参照履歴の統一採録条件（history_eligible）を満たす最大 server_seq
  base_history_fingerprint TEXT,            -- 初回 claim 時に固定する、今回投稿を除いた D1 採録履歴の順序付き履歴指紋（SHA-256）
  -- 受付時に固定する実行対象・実効設定スナップショット
  target_member_id TEXT NOT NULL REFERENCES ai_members(id),
  provider_id TEXT NOT NULL REFERENCES ai_providers(id),
  effective_model TEXT,                     -- 受付時解決済み（接続非対応時は NULL）
  effective_effort TEXT,                    -- 受付時解決済み（接続非対応時は NULL）
  effective_custom_prompt TEXT,             -- 受付時解決済み（接続非対応時は NULL）
  effective_config_hash TEXT NOT NULL,      -- 継続セッション整合チェック用ハッシュ
  -- 継続セッション計画・実績
  execution_session_id TEXT REFERENCES ai_execution_sessions(id),
  session_recovery_mode TEXT NOT NULL DEFAULT 'pending', -- pending | reuse_provider_session | fresh_initial | fresh_with_history | client_history_replay | unresumable
  job_type TEXT NOT NULL,                   -- 'chat_reply' | 'task_organize' | 'doc_draft' | 'council_turn' | 'external_action'
  status TEXT NOT NULL DEFAULT 'queued',    -- queued | running | handoff | waiting_approval | manual_review | unresumable | completed | failed | cancelled
  retry_policy TEXT NOT NULL DEFAULT 'at_least_once', -- 'at_least_once' | 'manual_review_on_unknown'
  -- V-2 原子的 Claim & 世代管理
  lease_token TEXT,
  attempt_generation INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  lease_expires_at TEXT,
  claimed_by_runner_id TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  -- バトンパス & 時間管理（議場ボード／タイムライン用）
  baton_source_type TEXT NOT NULL DEFAULT 'user_instruction', -- user_instruction | user_approval | ai_handoff | routine
  baton_source_member_id TEXT REFERENCES ai_members(id),
  baton_source_job_id TEXT REFERENCES ai_jobs(id),
  baton_hop_count INTEGER NOT NULL DEFAULT 0,
  baton_max_hops INTEGER NOT NULL DEFAULT 5,
  estimated_sec INTEGER,
  started_at TEXT,
  ended_at TEXT,
  actual_sec INTEGER,
  -- 結果保存の冪等性（V-2 + 重要1）
  result_id TEXT UNIQUE,
  result_payload_hash TEXT,
  result_message_id TEXT REFERENCES messages(id),
  -- 当該実行の実測使用量（非対応項目は NULL）
  usage_input_tokens INTEGER,
  usage_output_tokens INTEGER,
  usage_thinking_tokens INTEGER,
  usage_total_tokens INTEGER,
  error_code TEXT,                          -- 'SESSION_UNRESUMABLE' 等
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_ai_jobs_claim ON ai_jobs(status, lease_expires_at, turn_seq ASC, created_at ASC);
CREATE INDEX idx_ai_jobs_conv_order ON ai_jobs(conversation_id, turn_seq ASC, status);
CREATE INDEX idx_ai_jobs_project_board ON ai_jobs(project_id, target_member_id, status, updated_at DESC);
CREATE INDEX idx_ai_jobs_message ON ai_jobs(message_id);

-- 5. タスク
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  owner_type TEXT NOT NULL,                 -- 'user'（清志のタスクシュート） | 'ai_member'（AI担当タスク）
  owner_member_id TEXT REFERENCES ai_members(id), -- owner_type='ai_member' のとき必須
  project_id TEXT REFERENCES projects(id),  -- NULL 可（プロジェクト未所属の日常タスク）
  title TEXT NOT NULL,
  description_md TEXT NOT NULL DEFAULT '',
  scheduled_date TEXT,                      -- 'YYYY-MM-DD'（日付別タスク一覧のキー）
  sort_order REAL NOT NULL DEFAULT 0,       -- 並び替え用（分数インデックス／整数再採番）
  status TEXT NOT NULL DEFAULT 'todo',      -- todo | in_progress | done | deferred | cancelled
  source_type TEXT NOT NULL DEFAULT 'user_manual', -- user_manual | ai_organized_approved | ai_delegated
  estimated_sec INTEGER,
  started_at TEXT,
  ended_at TEXT,
  actual_sec INTEGER,
  linked_conversation_id TEXT REFERENCES conversations(id),
  linked_job_id TEXT REFERENCES ai_jobs(id),
  revision INTEGER NOT NULL DEFAULT 1,      -- 楽観ロック（taskchute-platform 同型）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_tasks_user_date ON tasks(owner_type, scheduled_date, sort_order ASC);
CREATE INDEX idx_tasks_project ON tasks(project_id, status, updated_at DESC);

-- 6. ドキュメント／ノート & タスク双方向リンク
CREATE TABLE documents (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  project_id TEXT REFERENCES projects(id),  -- NULL 可（standalone、taskchute-platform 互換）
  doc_kind TEXT NOT NULL DEFAULT 'project_note', -- standalone | project_primary | project_note | ai_artifact
  title TEXT NOT NULL,
  content_md TEXT NOT NULL DEFAULT '',
  -- 作成者・正本種別の明示（必須要件 §2.3-5）
  author_type TEXT NOT NULL,                -- 'user' | 'ai_member'
  author_member_id TEXT REFERENCES ai_members(id),
  author_model_snapshot TEXT,               -- 作成当時の実使用モデル（取得不可時は NULL）
  author_effort_snapshot TEXT,
  doc_status TEXT NOT NULL DEFAULT 'draft', -- canonical（清志承認済み正本）| draft | proposal | minutes | archived
  base_document_id TEXT REFERENCES documents(id), -- AI による正本への改訂案の元ドキュメント
  -- 初回マイグレーションから DEFAULT 0 とし、既存行の初期化規則は置かない。新規作成時はアプリからも 0 を明示する。
  is_pinned_context INTEGER NOT NULL DEFAULT 0, -- プロジェクトメンバー AI の自動参照対象
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_documents_project ON documents(project_id, doc_status, updated_at DESC);

CREATE TABLE task_document_links (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  link_type TEXT NOT NULL DEFAULT 'manual', -- manual | ai_generated | inline_wikilink
  created_by_type TEXT NOT NULL DEFAULT 'user', -- user | ai_member
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, document_id)
);
CREATE INDEX idx_task_doc_links_doc ON task_document_links(document_id, created_at DESC);

-- 7. EXP 記録・監査ログ
CREATE TABLE exp_events (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL,                -- 'ai_member' | 'user'
  target_id TEXT NOT NULL,                  -- ai_members.id または app_users.id
  event_type TEXT NOT NULL,                 -- job_completed | task_completed | doc_created | handoff | approval_granted
  exp_delta INTEGER NOT NULL,
  source_ref_type TEXT NOT NULL,            -- ai_job | task | document | approval
  source_ref_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(target_type, target_id, event_type, source_ref_id) -- 二重加算防止
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL,                 -- 'user' | 'runner' | 'worker' | 'watchdog'
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  trace_id TEXT,                            -- message_id / job_id 等
  summary_json TEXT NOT NULL,               -- マスク済みメタデータのみ（秘密禁止）
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_logs_time ON audit_logs(created_at DESC);
