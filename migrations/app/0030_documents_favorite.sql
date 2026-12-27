-- 一覧で利用者が固定するノートの印。AI が参照する is_pinned_context とは別に保持する。
-- 新規・既存の文書は未固定（0）から始まる。
ALTER TABLE documents ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0;
