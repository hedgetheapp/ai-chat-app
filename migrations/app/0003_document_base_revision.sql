-- APP_DB 専用の Phase 1 後続マイグレーション（D-2）。
-- AI 改訂案の起案時に読んだ元正本の revision を保持する NULL 許容列を追加する。
-- B6 の AI 起案・承認経路を有効化する前に適用する。

ALTER TABLE documents ADD COLUMN base_document_revision INTEGER;
