-- APP_DB 専用の Phase 1 後続マイグレーション（D-3）。
-- Runner の稼働報告を保持するテーブルを、報告と参照の有効化前に追加する。
-- アイドル時の定期報告と UI のオンライン判定までを Phase 1 の受入条件とする。

CREATE TABLE runner_heartbeats (
  runner_id TEXT PRIMARY KEY,
  host_label TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  ws_connected INTEGER NOT NULL DEFAULT 0,
  active_jobs_count INTEGER NOT NULL DEFAULT 0,
  provider_health_json TEXT,                -- 4接続の稼働・残量サマリ（値のみ、秘密なし）
  last_heartbeat_at TEXT NOT NULL
);
