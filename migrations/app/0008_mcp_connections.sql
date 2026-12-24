-- APP_DB 専用の MCP 読み口（第1段）マイグレーション。
-- 設計案 `target-architecture-phase1-readmouth-design-2026-12-22.md` §3.3 に基づき、
-- 認証方式に依存しない接続レコードと、接続×プロジェクトの付与表を作成する。
-- 1. mcp_connections: 接続レコード（主体メンバー・資格・状態・main 会話許可・検証用ハッシュ）
-- 2. mcp_connection_project_grants: 接続に付与したプロジェクト範囲（有効／取消を管理する）
--
-- 秘密そのものは保持しない。Bearer の検証用ハッシュ（SHA-256 小文字64桁 hex）だけを置く。
-- `last_used_at` は意図的に持たない（読み取りリクエストでは D1 へ一切書き込まない。§3.4）。
--
-- 戻し手順（既存テーブル・既存データへの影響なし）：
--   DROP TABLE IF EXISTS mcp_connection_project_grants;
--   DROP TABLE IF EXISTS mcp_connections;

CREATE TABLE mcp_connections (
  id TEXT PRIMARY KEY,                      -- 公開 ID（UUIDv7）
  display_name TEXT NOT NULL,               -- 管理表示名
  member_id TEXT NOT NULL REFERENCES ai_members(id), -- 束縛する AI メンバー（1接続1メンバー）
  qualification TEXT NOT NULL DEFAULT 'viewer'
    CHECK (qualification IN ('viewer')),    -- 第1段は viewer のみ
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'revoked')),
  include_main INTEGER NOT NULL DEFAULT 0   -- main 会話の読み取り許可
    CHECK (include_main IN (0, 1)),
  secret_hash_current TEXT NOT NULL,        -- 現在用の検証ハッシュ（SHA-256 hex）
  secret_hash_next TEXT,                    -- ローテーション用の次期ハッシュ（NULL 可）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,                          -- 任意の失効期限（NULL は無期限）
  CHECK (length(trim(display_name)) > 0),
  CHECK (secret_hash_next IS NULL OR secret_hash_next != secret_hash_current),
  CHECK (expires_at IS NULL OR expires_at > created_at)
);

CREATE INDEX idx_mcp_connections_secret_current
  ON mcp_connections(secret_hash_current);

CREATE INDEX idx_mcp_connections_secret_next
  ON mcp_connections(secret_hash_next)
  WHERE secret_hash_next IS NOT NULL;

CREATE INDEX idx_mcp_connections_member
  ON mcp_connections(member_id);

CREATE TABLE mcp_connection_project_grants (
  id TEXT PRIMARY KEY,                      -- UUIDv7
  connection_id TEXT NOT NULL REFERENCES mcp_connections(id),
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

CREATE INDEX idx_mcp_connection_project_grants_connection
  ON mcp_connection_project_grants(connection_id, is_active, project_id);

CREATE INDEX idx_mcp_connection_project_grants_project
  ON mcp_connection_project_grants(project_id, is_active);
