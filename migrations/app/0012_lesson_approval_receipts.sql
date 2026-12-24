-- 0009 / APP_DB. Per-lesson receipt proving the lesson-approval EXP credit was
-- committed. The receipt used to live in `operations` under
-- operation_id = 'lesson_approved:<lesson_id>', but `operations` is user-writable
-- (task-creation routes accept any client-supplied operation_id), so a foreign row
-- with the same id blocked the receipt insert and made approval follow-up retries
-- fail forever. This table is not reachable from any user-facing route.
--
-- Rollback (no impact on other tables or data):
--   DROP TABLE lesson_approval_receipts;
CREATE TABLE lesson_approval_receipts (
  lesson_id TEXT PRIMARY KEY REFERENCES memories_and_rules(id),
  app_user_id TEXT NOT NULL REFERENCES app_users(id),
  member_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
