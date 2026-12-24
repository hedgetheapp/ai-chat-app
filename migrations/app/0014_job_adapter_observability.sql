-- APP_DB: optional job-level observations; existing jobs stay NULL.
ALTER TABLE ai_jobs ADD COLUMN adapter_start_form TEXT;
ALTER TABLE ai_jobs ADD COLUMN adapter_start_reason TEXT;
ALTER TABLE ai_jobs ADD COLUMN usage_cached_tokens INTEGER;
