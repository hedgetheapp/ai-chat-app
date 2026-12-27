-- APP_DB：文書の要約キャッシュと claim 時の文書スナップショットを追加する。
-- 本文だけを更新した場合はトリガーで要約元ハッシュを無効にし、再計算対象とする。

ALTER TABLE documents ADD COLUMN summary_cache TEXT;
ALTER TABLE documents ADD COLUMN summary_source_sha256 TEXT;
ALTER TABLE documents ADD COLUMN summary_algo_version INTEGER;
ALTER TABLE documents ADD COLUMN content_sha256 TEXT;
ALTER TABLE ai_jobs ADD COLUMN auxiliary_document_snapshot TEXT;

CREATE TRIGGER documents_summary_stale_on_content_update
AFTER UPDATE OF content_md ON documents
WHEN NEW.content_md IS NOT OLD.content_md AND NEW.summary_source_sha256 IS OLD.summary_source_sha256
BEGIN
  UPDATE documents SET summary_source_sha256 = NULL WHERE id = NEW.id;
END;
