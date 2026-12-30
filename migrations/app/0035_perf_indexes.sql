-- 0035: 読み取り経路の欠落インデックス追加（Gemini相談リスト②-1）
-- CREATE INDEX のみ。挙動変更なし。
CREATE INDEX idx_audit_logs_target_event_time ON audit_logs(target_type, target_id, event_type, created_at DESC);
CREATE INDEX idx_messages_job_sender ON messages(job_id, sender_type) WHERE job_id IS NOT NULL;
CREATE INDEX idx_ai_jobs_baton_source ON ai_jobs(baton_source_job_id) WHERE baton_source_job_id IS NOT NULL;
CREATE INDEX idx_ai_jobs_execution_session ON ai_jobs(execution_session_id) WHERE execution_session_id IS NOT NULL;
CREATE INDEX idx_tasks_linked_job ON tasks(linked_job_id) WHERE linked_job_id IS NOT NULL;
CREATE INDEX idx_documents_base_document ON documents(base_document_id) WHERE base_document_id IS NOT NULL;
