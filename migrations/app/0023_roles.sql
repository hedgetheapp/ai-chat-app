-- APP_DB 用の役割マスタ候補。既存メンバーの自由文字列 role_title は保持する。
-- prompt はユーザーが編集する任意の保存テキスト。本候補では実行時の指示に接続しない。

CREATE TABLE roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  sort_order REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE ai_members ADD COLUMN role_id TEXT NULL REFERENCES roles(id);
