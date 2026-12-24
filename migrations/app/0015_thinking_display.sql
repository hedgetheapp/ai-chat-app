-- 0015 / APP_DB. Thinking display: saved public steps per message and the
-- latest live progress per job (one row each, no history).
-- Rollback: DROP TABLE job_live_progress; DROP TABLE message_public_steps;
CREATE TABLE message_public_steps (
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  steps_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE job_live_progress (
  job_id TEXT PRIMARY KEY,
  attempt_generation INTEGER NOT NULL,
  accepted_seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  phase TEXT,
  live_text TEXT,
  updated_at TEXT NOT NULL
);
