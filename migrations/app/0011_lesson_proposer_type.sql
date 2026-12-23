-- 0008 / APP_DB. Reverse on an isolated copy first; user/system authorship has no
-- representation under G1 and must be exported before downgrade.
-- DROP TRIGGER lesson_proposer_live_insert;
-- DROP TRIGGER lesson_proposer_normalize_update;
-- DROP TRIGGER lesson_proposer_normalize_insert;
-- ALTER TABLE memories_and_rules DROP COLUMN proposed_by_id;
-- ALTER TABLE memories_and_rules DROP COLUMN proposed_by_type;
ALTER TABLE memories_and_rules ADD COLUMN proposed_by_type TEXT
  CHECK (proposed_by_type IS NULL OR proposed_by_type IN ('ai_member','user','system'));
ALTER TABLE memories_and_rules ADD COLUMN proposed_by_id TEXT
  CHECK ((proposed_by_type IS NULL) = (proposed_by_id IS NULL)
         AND (proposed_by_id IS NULL OR length(trim(proposed_by_id)) > 0));

UPDATE memories_and_rules SET proposed_by_type='ai_member', proposed_by_id=proposed_by_member_id
WHERE proposed_by_member_id IS NOT NULL;

-- Backward compatibility for a G1 INSERT that specifies only the legacy column.
CREATE TRIGGER lesson_proposer_normalize_insert AFTER INSERT ON memories_and_rules
BEGIN
  SELECT CASE WHEN
    (NEW.proposed_by_type='ai_member' AND NEW.proposed_by_id IS NOT NEW.proposed_by_member_id)
    OR (NEW.proposed_by_type IN ('user','system') AND NEW.proposed_by_member_id IS NOT NULL)
    THEN RAISE(ABORT,'lesson_proposer_mismatch') END;
  UPDATE memories_and_rules SET proposed_by_type='ai_member', proposed_by_id=NEW.proposed_by_member_id
    WHERE id=NEW.id AND NEW.proposed_by_type IS NULL AND NEW.proposed_by_member_id IS NOT NULL;
END;

-- A legacy-only member edit is mirrored, not interpreted as a typed-author change.
CREATE TRIGGER lesson_proposer_normalize_update AFTER UPDATE OF
  proposed_by_type, proposed_by_id, proposed_by_member_id ON memories_and_rules
BEGIN
  SELECT CASE WHEN NOT (
    (NEW.proposed_by_type IS NULL AND NEW.proposed_by_member_id IS NULL)
    OR (NEW.proposed_by_type IS 'ai_member' AND NEW.proposed_by_id IS NEW.proposed_by_member_id)
    OR ((NEW.proposed_by_type IS 'user' OR NEW.proposed_by_type IS 'system') AND NEW.proposed_by_member_id IS NULL)
    OR ((OLD.proposed_by_type IS NULL OR OLD.proposed_by_type IS 'ai_member')
        AND NEW.proposed_by_type IS OLD.proposed_by_type AND NEW.proposed_by_id IS OLD.proposed_by_id
        AND NEW.proposed_by_member_id IS NOT OLD.proposed_by_member_id)
  ) THEN RAISE(ABORT,'lesson_proposer_mismatch') END;
  UPDATE memories_and_rules SET
    proposed_by_type=CASE WHEN NEW.proposed_by_member_id IS NULL THEN NULL ELSE 'ai_member' END,
    proposed_by_id=NEW.proposed_by_member_id
    WHERE id=NEW.id AND (OLD.proposed_by_type IS NULL OR OLD.proposed_by_type IS 'ai_member')
      AND NEW.proposed_by_type IS OLD.proposed_by_type AND NEW.proposed_by_id IS OLD.proposed_by_id
      AND NEW.proposed_by_member_id IS NOT OLD.proposed_by_member_id;
END;

-- Avoid a delete between the caller's precheck and draft/successor INSERT.
CREATE TRIGGER lesson_proposer_live_insert BEFORE INSERT ON memories_and_rules
WHEN (NEW.proposed_by_type='user' AND NOT EXISTS(SELECT 1 FROM app_users WHERE id=NEW.proposed_by_id))
  OR (NEW.proposed_by_type='system' AND NOT EXISTS(
    SELECT 1 FROM ai_jobs j
    JOIN lesson_sources s ON s.source_kind='job' AND s.source_id=j.id
    WHERE j.id=NEW.proposed_by_id AND s.lesson_id=NEW.id
      AND j.project_id=NEW.scope_id AND j.status='completed' AND j.result_message_id IS NOT NULL
  ))
BEGIN
  SELECT RAISE(ABORT,'lesson_proposer_not_found');
END;
