-- MCP 書き口（第1段）マイグレーション 2/4。
-- claim_job の再提示を判定するための鍵の指紋を置く列。
-- 値そのもの（claim_request_id）は秘密なので保持しない。SHA-256 小文字64桁 hex だけを置く。
-- ランナー経路では NULL のまま（ランナーの claim はこの列を使わない）。

ALTER TABLE ai_jobs ADD COLUMN claim_request_hash TEXT;
