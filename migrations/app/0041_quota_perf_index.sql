-- Completed-job time range for quota aggregation.
CREATE INDEX IF NOT EXISTS idx_ai_jobs_completed_ended
  ON ai_jobs(ended_at, provider_id, target_member_id)
  WHERE status = 'completed';
