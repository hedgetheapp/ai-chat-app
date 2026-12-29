-- §4.7: claim transfer audit only. Existing/unclaimed jobs have no observation.
ALTER TABLE ai_jobs ADD COLUMN history_transfer_mode TEXT;
ALTER TABLE ai_jobs ADD COLUMN history_delta_entry_count INTEGER;
ALTER TABLE ai_jobs ADD COLUMN history_full_entry_count INTEGER;
