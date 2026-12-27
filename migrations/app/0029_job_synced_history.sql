-- APP_DB：complete 確定時の同期済み指紋と到達点をジョブ単位に保存する。
-- 再送時にセッションの現在の先頭に依存せず、当該ジョブの確定情報を再現するための列。

ALTER TABLE ai_jobs ADD COLUMN synced_history_fingerprint TEXT;
ALTER TABLE ai_jobs ADD COLUMN synced_through_turn_seq INTEGER;
ALTER TABLE ai_jobs ADD COLUMN synced_through_server_seq INTEGER;
