-- 0010 / APP_DB. No user-facing operations table or general mutation API writes these receipts.
-- Rollback: DROP TABLE lesson_revision_receipts;
CREATE TABLE lesson_revision_receipts (
  original_id TEXT NOT NULL REFERENCES memories_and_rules(id),
  input_fingerprint TEXT NOT NULL,
  successor_id TEXT NOT NULL UNIQUE REFERENCES memories_and_rules(id),
  PRIMARY KEY (original_id, input_fingerprint)
);
