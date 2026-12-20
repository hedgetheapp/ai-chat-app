-- APP_DB: Q-01 会話 sync の2本の読み取り用索引（Issue #84）。
CREATE INDEX idx_conversations_sync_thread_counts
  ON conversations(parent_conversation_id, scope_type, created_at, id);

CREATE INDEX idx_ai_jobs_sync_active
  ON ai_jobs(conversation_id, status, turn_seq, created_at, id);
