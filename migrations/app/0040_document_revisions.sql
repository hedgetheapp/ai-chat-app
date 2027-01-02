CREATE TABLE document_revisions (
  id TEXT NOT NULL PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  title TEXT NOT NULL,
  content_md TEXT NOT NULL,
  added_lines INTEGER NOT NULL DEFAULT 0,
  removed_lines INTEGER NOT NULL DEFAULT 0,
  author_type TEXT NOT NULL CHECK (author_type IN ('user', 'ai_member')),
  author_member_id TEXT,
  author_display_name TEXT,
  restored_from_revision INTEGER,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX document_revisions_doc_rev_uq ON document_revisions(document_id, revision);
CREATE INDEX document_revisions_doc_created_idx ON document_revisions(document_id, revision DESC);

-- Cover every creator in the same transaction (including artifact/job and create-and-link).
CREATE TRIGGER document_revisions_created AFTER INSERT ON documents
BEGIN
  INSERT INTO document_revisions (id, document_id, revision, title, content_md, added_lines, removed_lines,
    author_type, author_member_id, author_display_name, created_at)
  VALUES (lower(hex(randomblob(16))), NEW.id, NEW.revision, NEW.title, NEW.content_md,
    CASE WHEN NEW.content_md = '' THEN 0 ELSE
      1 + length(CAST(NEW.content_md AS BLOB)) - length(CAST(replace(NEW.content_md, char(10), '') AS BLOB)) END, 0,
    NEW.author_type, NEW.author_member_id,
    (SELECT name FROM ai_members WHERE id = NEW.author_member_id), NEW.updated_at);
END;

-- Capture a legacy current version just before its first mutation, then the new
-- revision. PATCH/restore pre-stage their exact delta and provenance in the
-- same guarded batch. Status/pin/favorite/approve transitions have no text diff.
CREATE TRIGGER document_revisions_advanced AFTER UPDATE OF revision ON documents
WHEN NEW.revision > OLD.revision
BEGIN
  INSERT INTO document_revisions (id, document_id, revision, title, content_md, added_lines, removed_lines,
    author_type, author_member_id, author_display_name, created_at)
  SELECT lower(hex(randomblob(16))), OLD.id, OLD.revision, OLD.title, OLD.content_md,
    0, 0,
    OLD.author_type, OLD.author_member_id,
    (SELECT name FROM ai_members WHERE id = OLD.author_member_id), OLD.updated_at
  WHERE NOT EXISTS (SELECT 1 FROM document_revisions WHERE document_id = OLD.id AND revision = OLD.revision);

  INSERT INTO document_revisions (id, document_id, revision, title, content_md, added_lines, removed_lines,
    author_type, author_member_id, author_display_name, created_at)
  SELECT lower(hex(randomblob(16))), NEW.id, NEW.revision, NEW.title, NEW.content_md,
    0, 0, 'user', NULL, NULL, NEW.updated_at
  WHERE NOT EXISTS (SELECT 1 FROM document_revisions WHERE document_id = NEW.id AND revision = NEW.revision);
END;
