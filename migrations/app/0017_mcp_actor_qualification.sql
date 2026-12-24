-- MCP 書き口（第1段）マイグレーション 1/4。
-- 接続レコードの qualification に actor（書き込み資格）を足す。
--
-- SQLite は CHECK 制約を直接変更できないため、0008 と同じ列・制約・既定値を持つ新テーブルを
-- 作り、既存行を全列そのまま移し、旧テーブルを捨てて改名し、0008 の索引3件を作り直す。
--
-- 付与表 mcp_connection_project_grants も同時に作り直す（列・制約・行は 0008 のまま）。
-- これは、接続表の DROP が付与表からの生きた外部キー参照に触れないようにするため。
-- この実行環境の D1（workerd）では PRAGMA defer_foreign_keys が効かず（読み戻すと 0、
-- 各文が実質的に個別コミットされる）、付与行が1行でもあると旧接続表を捨てられない。
-- 付与表を先に新しい接続表を指す形で作り直してから旧付与表・旧接続表を捨てるので、
-- どの DROP も生きた外部キー参照に直面しない。両表の行は1列も1値も変えずに保存される。
-- （SQLite 3.25 以降は改名時に他テーブルの外部キー参照も追随するため、接続表の改名後は
-- 付与表の外部キーが mcp_connections を指す。）
--
-- 戻し手順（actor 接続が1行も無い場合に限る）：
--   0008 と同じ形で mcp_connections と mcp_connection_project_grants の両方を作り直し、
--   行を全列そのまま移し、索引（接続表3件・付与表2件）を作り直す。
--   接続表だけを作り直すと、付与行が残っているとき DROP が外部キー参照で失敗する。

CREATE TABLE mcp_connections_new (
  id TEXT PRIMARY KEY,                      -- 公開 ID（UUIDv7）
  display_name TEXT NOT NULL,               -- 管理表示名
  member_id TEXT NOT NULL REFERENCES ai_members(id), -- 束縛する AI メンバー（1接続1メンバー）
  qualification TEXT NOT NULL DEFAULT 'viewer'
    CHECK (qualification IN ('viewer', 'actor')),   -- viewer=読み取り専用、actor=書き込み可
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'revoked')),
  include_main INTEGER NOT NULL DEFAULT 0   -- main 会話の読み取り許可
    CHECK (include_main IN (0, 1)),
  secret_hash_current TEXT NOT NULL,        -- 現在用の検証ハッシュ（SHA-256 hex）
  secret_hash_next TEXT,                    -- ローテーション用の次期ハッシュ（NULL 可）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,                          -- 任意の失効期限（NULL は無期限。actor は必須）
  CHECK (length(trim(display_name)) > 0),
  CHECK (secret_hash_next IS NULL OR secret_hash_next != secret_hash_current),
  CHECK (expires_at IS NULL OR expires_at > created_at)
);

INSERT INTO mcp_connections_new (
  id,
  display_name,
  member_id,
  qualification,
  status,
  include_main,
  secret_hash_current,
  secret_hash_next,
  created_at,
  updated_at,
  expires_at
)
SELECT
  id,
  display_name,
  member_id,
  qualification,
  status,
  include_main,
  secret_hash_current,
  secret_hash_next,
  created_at,
  updated_at,
  expires_at
FROM mcp_connections;

-- 付与表も同時に作り直す。0008 と同じ列・制約・既定値だが、
-- connection_id の外部キーだけは新しい接続表（改名後に mcp_connections を指す）に向ける。
CREATE TABLE mcp_connection_project_grants_new (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  connection_id TEXT NOT NULL REFERENCES mcp_connections_new(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  is_active INTEGER NOT NULL DEFAULT 1      -- 1=有効、0=取消済み
    CHECK (is_active IN (0, 1)),
  revoked_at TEXT,                          -- 取消時刻（is_active=0 のとき必須）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connection_id, project_id),
  CHECK (
    (is_active = 1 AND revoked_at IS NULL)
    OR (is_active = 0 AND revoked_at IS NOT NULL)
  )
);

INSERT INTO mcp_connection_project_grants_new (
  id,
  connection_id,
  project_id,
  is_active,
  revoked_at,
  created_at,
  updated_at
)
SELECT
  id,
  connection_id,
  project_id,
  is_active,
  revoked_at,
  created_at,
  updated_at
FROM mcp_connection_project_grants;

DROP TABLE mcp_connection_project_grants;

DROP TABLE mcp_connections;

ALTER TABLE mcp_connections_new RENAME TO mcp_connections;

ALTER TABLE mcp_connection_project_grants_new RENAME TO mcp_connection_project_grants;

CREATE INDEX idx_mcp_connections_secret_current
  ON mcp_connections(secret_hash_current);

CREATE INDEX idx_mcp_connections_secret_next
  ON mcp_connections(secret_hash_next)
  WHERE secret_hash_next IS NOT NULL;

CREATE INDEX idx_mcp_connections_member
  ON mcp_connections(member_id);

CREATE INDEX idx_mcp_connection_project_grants_connection
  ON mcp_connection_project_grants(connection_id, is_active, project_id);

CREATE INDEX idx_mcp_connection_project_grants_project
  ON mcp_connection_project_grants(project_id, is_active);
