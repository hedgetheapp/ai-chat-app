-- U-32: app D1 is authoritative. 0036 is reserved for U-33.
CREATE TABLE board_cases (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 240),
  state TEXT NOT NULL CHECK (state IN ('awaiting_action','failed','stopped','review','working','completed','cancelled')),
  member_id TEXT REFERENCES ai_members(id) ON DELETE SET NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  waiting_on TEXT NOT NULL CHECK (waiting_on IN ('self','member','external')),
  condition_kind TEXT NOT NULL CHECK (condition_kind IN ('deadline','event','wait')),
  condition_text TEXT NOT NULL CHECK (length(trim(condition_text)) BETWEEN 1 AND 300 AND instr(condition_text,char(10))=0 AND instr(condition_text,char(13))=0),
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  job_id TEXT REFERENCES ai_jobs(id) ON DELETE SET NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX board_cases_project_member_state ON board_cases(project_id,member_id,state,updated_at,id);
