-- APP_DB 専用の B9（web-sync 収束）後続マイグレーション。
-- 会話行に再配信リビジョンを追加する。既配信メッセージ行の書き換えは
-- server_seq を変えないため、書き換えの確定と同時にこのカウンタを +1 し、
-- sync 応答で返すことでクライアントが再取得すべきことを検知できるようにする。
-- 既存行は初期値 0 で読み書きできる。

ALTER TABLE conversations ADD COLUMN b9_revision INTEGER NOT NULL DEFAULT 0;
