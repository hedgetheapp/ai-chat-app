import { diffLines } from "../../../web/src/documents/diff";
import type { DocumentAuthorType, DocumentRow } from "./types";
import { documentCacheBinds } from "./write-batches";

type HistoryRow = {
  revision: number;
  title: string;
  added_lines: number;
  removed_lines: number;
  author_type: DocumentAuthorType;
  author_member_id: string | null;
  author_display_name: string | null;
  restored_from_revision: number | null;
  created_at: string;
};

function withAuthor<T extends HistoryRow>(row: T) {
  const {
    author_type: type,
    author_member_id: member_id,
    author_display_name: display_name,
    ...rest
  } = row;
  return { ...rest, author: { type, member_id, display_name } };
}

// No eager backfill or fabricated v1..vN for pre-migration documents. An
// untouched legacy current revision is visible in both list and detail.
// The update trigger materialises its OLD row before it can be lost.
function historyQuery(full: boolean, selector: string) {
  return `SELECT * FROM (
    SELECT r.revision, r.title, r.added_lines, r.removed_lines, r.author_type,
           r.author_member_id, r.author_display_name, r.restored_from_revision, r.created_at
           ${full ? ", r.content_md" : ""}
    FROM document_revisions r WHERE r.document_id = ?1
    UNION ALL
    SELECT d.revision, d.title, 0, 0, d.author_type, d.author_member_id,
           m.name, NULL, d.updated_at ${full ? ", d.content_md" : ""}
    FROM documents d LEFT JOIN ai_members m ON m.id = d.author_member_id
    WHERE d.id = ?1 AND NOT EXISTS (SELECT 1 FROM document_revisions h WHERE h.document_id = d.id)
  ) ${selector}`;
}

export async function listRevisions(
  db: D1Database,
  id: string,
  before: number | null,
  limit: number,
) {
  // Same read transaction: the pagination anchor and the reported current
  // revision cannot describe different instants of a concurrent edit.
  const [doc, page] = await db.batch([
    db.prepare("SELECT revision FROM documents WHERE id = ?").bind(id),
    db
      .prepare(
        historyQuery(false, "WHERE (?2 IS NULL OR revision < ?2) ORDER BY revision DESC LIMIT ?3"),
      )
      .bind(id, before, limit + 1),
  ]);
  const current = doc?.results[0] as { revision: number } | undefined;
  if (!current) return null;
  const rows = (page?.results ?? []) as HistoryRow[];
  return {
    document_id: id,
    current_revision: current.revision,
    revisions: rows.slice(0, limit).map(withAuthor),
    next_before_revision: rows.length > limit ? (rows[limit - 1]?.revision ?? null) : null,
  };
}

export async function readRevision(db: D1Database, id: string, revision: number) {
  const row = await db
    .prepare(historyQuery(true, "WHERE revision = ?2"))
    .bind(id, revision)
    .first<HistoryRow & { content_md: string }>();
  return row ? withAuthor(row) : null;
}

/** The guarded pre-insert and CAS update are one D1 batch. The table trigger
 * recognises the staged row; competing writers cannot steal its provenance.
 * We never UPDATE an existing snapshot, including to annotate a restore. */
export async function changeDocumentText(
  db: D1Database,
  current: DocumentRow,
  title: string,
  content: string,
  restoredFrom: number | null,
  now: string,
) {
  let added = 0;
  let removed = 0;
  if (current.content_md !== content) {
    for (const line of diffLines(current.content_md, content)) {
      if (line.kind === "add") added++;
      if (line.kind === "remove") removed++;
    }
  }
  // A title-only write must not invalidate or regenerate the content cache.
  const bodyChanged = current.content_md !== content;
  const bodySql = bodyChanged
    ? "content_md = ?, content_sha256 = ?, summary_cache = ?, summary_source_sha256 = ?, summary_algo_version = ?,"
    : "";
  const bodyValues = bodyChanged ? [content, ...(await documentCacheBinds(content))] : [];
  const guard = "id = ? AND revision = ? AND doc_status != 'archived'";
  const [, update] = await db.batch([
    db
      .prepare(`INSERT INTO document_revisions (
      id, document_id, revision, title, content_md, added_lines, removed_lines,
      author_type, restored_from_revision, created_at
    ) SELECT lower(hex(randomblob(16))), id, revision + 1, ?, ?, ?, ?, 'user', ?, ?
      FROM documents WHERE ${guard}`)
      .bind(title, content, added, removed, restoredFrom, now, current.id, current.revision),
    db
      .prepare(`UPDATE documents SET title = ?, ${bodySql}
      revision = revision + 1, updated_at = ? WHERE ${guard} RETURNING *`)
      .bind(title, ...bodyValues, now, current.id, current.revision),
  ]);
  return update?.results[0] as DocumentRow | undefined;
}
