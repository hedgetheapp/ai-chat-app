-- MCP 書き口（第1段）マイグレーション（0020 に続く追加分）。
-- 失効した claim_request_id の再利用を防ぐための履歴表。
--
-- claim_job は、確保の CAS と同じバッチでこの表へ1行入れる。
-- 鍵は (job_id, connection_id, claim_request_hash)＝接続ごとの claim 依頼の単位で、
-- claim_request_id そのものは秘密なので置かず、指紋（SHA-256 小文字64桁 hex）だけを置く。
-- claim_request_id の名前空間は接続に属するため、実行者（executor_instance_id）は鍵に含めない
-- （再起動した受け手が同じ論理依頼に新しい executor_instance_id を付けても同じ鍵になる）。
-- executor_instance_id は監査のために残す。
-- 一度配った依頼の指紋が残ることで、lease が失効した後に同じ依頼で新しい世代を取り直せなくなる
-- （生きている lease の再提示だけが、同じ token を返す再生として通る）。
-- attempt_generation はその回に配った世代、created_at は記録時刻。
--
-- 戻し手順（既存テーブル・既存データへの影響なし）：
--   DROP TABLE IF EXISTS mcp_claim_requests;

CREATE TABLE mcp_claim_requests (
  job_id TEXT NOT NULL REFERENCES ai_jobs(id),
  connection_id TEXT NOT NULL,
  executor_instance_id TEXT NOT NULL,
  claim_request_hash TEXT NOT NULL,
  attempt_generation INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (job_id, connection_id, claim_request_hash)
);
