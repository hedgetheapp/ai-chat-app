-- MCP 書き口（第1段）マイグレーション 3/4。
-- started_at を記録した時の attempt_generation を残す列。
-- 終了時に「開始を記録した世代」と「提示された世代」が一致する時だけ actual_sec を算出する。
-- ランナー経路では NULL のまま（その場合の actual_sec は従来の算出のまま変えない）。

ALTER TABLE ai_jobs ADD COLUMN started_attempt_generation INTEGER;
