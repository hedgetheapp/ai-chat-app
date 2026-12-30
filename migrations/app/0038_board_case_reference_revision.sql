-- ON DELETE SET NULL changes case state without going through the PATCH CAS.
-- Only account for a reference loss not already versioned by its writer.
CREATE TRIGGER board_cases_reference_cleared
AFTER UPDATE OF member_id, project_id, conversation_id, job_id ON board_cases
WHEN NEW.revision = OLD.revision AND (
  (OLD.member_id IS NOT NULL AND NEW.member_id IS NULL) OR
  (OLD.project_id IS NOT NULL AND NEW.project_id IS NULL) OR
  (OLD.conversation_id IS NOT NULL AND NEW.conversation_id IS NULL) OR
  (OLD.job_id IS NOT NULL AND NEW.job_id IS NULL)
)
BEGIN
  UPDATE board_cases SET revision = revision + 1 WHERE id = NEW.id;
END;
