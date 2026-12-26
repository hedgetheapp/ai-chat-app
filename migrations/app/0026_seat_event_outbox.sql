-- EV-1a 議席イベント outbox マイグレーション。
-- 議席（dots 接続）へ配るイベントを、配信を試みる前に D1 へ1行として固定するための表。
-- 受付時に1行だけ積み、配信は後段が pending を拾って行う（at-least-once 配送の土台）。
--
-- 鍵は (job_id, generation)。同じジョブの同じ世代に対して行は1つしか作らないので、
-- 積む操作は何度呼ばれても同じ event_id を返す冪等な操作になる。
-- event_id は配信先へ渡す公開識別子（'evt_' + UUID）、id は行の主キー。
-- request_sha256 は受付リクエストの指紋。本文そのものは置かず、信号だけを運ぶ。
-- kind はイベント種別（'job_assigned' など）、member_id は配属先のメンバー。
-- status は 'pending' | 'delivered' | 'unknown' の3値だけを使う。配信を試みて結果が
-- 分からない場合は 'unknown' に落とし、二重配信の可能性を残したまま自動では進めない。
-- issued_at は積んだ時刻、delivered_at は配信を確定した時刻（未確定は NULL）。
-- idx_seat_event_outbox_status は pending を古い順に拾うための索引。
--
-- 戻し手順（既存テーブル・既存データへの影響なし）：
--   DROP INDEX IF EXISTS idx_seat_event_outbox_status;
--   DROP TABLE IF EXISTS seat_event_outbox;

CREATE TABLE seat_event_outbox (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  job_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  request_sha256 TEXT NOT NULL,
  kind TEXT NOT NULL,
  member_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  issued_at TEXT NOT NULL,
  delivered_at TEXT,
  UNIQUE (job_id, generation)
);
CREATE INDEX idx_seat_event_outbox_status ON seat_event_outbox (status, issued_at);
