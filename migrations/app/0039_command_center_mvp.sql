-- Command center contracts. Evidence deliveries have a stable retry key.
CREATE TABLE board_case_evidences (
  id TEXT PRIMARY KEY NOT NULL,
  case_id TEXT NOT NULL REFERENCES board_cases(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  pr_number INTEGER,
  head_sha TEXT NOT NULL,
  round INTEGER NOT NULL DEFAULT 1 CHECK (round >= 1),
  verdict TEXT NOT NULL CHECK (verdict IN ('PASS','DESIGN_NG','ESCALATED')),
  ci_status TEXT NOT NULL CHECK (ci_status IN ('green','red','pending')),
  summary_lines_json TEXT NOT NULL CHECK (
    json_valid(summary_lines_json) AND json_type(summary_lines_json) = 'array'
    AND json_array_length(summary_lines_json) <= 5
  ),
  decision_options_json TEXT CHECK (
    decision_options_json IS NULL OR (
      json_valid(decision_options_json) AND json_type(decision_options_json) = 'array'
      AND json_array_length(decision_options_json) = 2
    )
  ),
  evidence_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (task_id, head_sha, round)
);
CREATE INDEX board_case_evidences_case_id ON board_case_evidences(case_id);

CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('web_push','fcm')),
  endpoint TEXT NOT NULL UNIQUE CHECK (length(trim(endpoint)) > 0),
  p256dh TEXT,
  auth TEXT,
  device_label TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  CHECK (channel <> 'web_push' OR (
    p256dh IS NOT NULL AND length(trim(p256dh)) > 0
    AND auth IS NOT NULL AND length(trim(auth)) > 0
  ))
);

CREATE TABLE notification_preferences (
  user_id TEXT PRIMARY KEY NOT NULL,
  quiet_hours_enabled INTEGER NOT NULL DEFAULT 0 CHECK (quiet_hours_enabled IN (0,1)),
  quiet_start_hhmm TEXT NOT NULL DEFAULT '23:00',
  quiet_end_hhmm TEXT NOT NULL DEFAULT '07:00',
  timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
  notify_approval_waiting INTEGER NOT NULL DEFAULT 1 CHECK (notify_approval_waiting IN (0,1)),
  notify_critical_error INTEGER NOT NULL DEFAULT 1 CHECK (notify_critical_error IN (0,1)),
  updated_at TEXT NOT NULL
);

CREATE TABLE notification_queue (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('approval_waiting','critical_error')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  target_path TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  deliver_after TEXT NOT NULL,
  sent_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX notification_queue_due ON notification_queue(deliver_after) WHERE sent_at IS NULL;
