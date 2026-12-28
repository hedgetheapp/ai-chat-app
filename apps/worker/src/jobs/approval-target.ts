export type RevisionTarget = { kind: "document_revision"; document_id: string; revision: number };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// A path segment as well as an opaque DB key. Never accept URL syntax here.
export function revisionTarget(raw: unknown): RevisionTarget | null {
  if (
    !object(raw) ||
    Object.keys(raw).length !== 3 ||
    raw.kind !== "document_revision" ||
    typeof raw.document_id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(raw.document_id) ||
    typeof raw.revision !== "number" ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 1
  )
    return null;
  return { kind: "document_revision", document_id: raw.document_id, revision: raw.revision };
}

export function requestedTarget(payload: unknown): RevisionTarget | null | false {
  if (!object(payload) || !Object.hasOwn(payload, "approval_target")) return null;
  return revisionTarget(payload.approval_target) ?? false;
}

// Keep the predicate identical in the preflight, every batched write, and public read.
// Only a proposal whose current canonical base is still the one it was made from.
export const revisionExists = `EXISTS (SELECT 1 FROM documents p
  JOIN documents b ON b.id = p.base_document_id AND b.project_id = p.project_id
  WHERE p.id = ? AND p.revision = ? AND p.project_id = ? AND p.doc_status = 'proposal'
    AND b.doc_status = 'canonical' AND b.revision = p.base_document_revision)`;

export async function currentTarget(
  db: D1Database,
  target: RevisionTarget,
  project: string | null,
) {
  if (!project) return false;
  return (
    (
      await db
        .prepare(`SELECT 1 AS ok WHERE ${revisionExists}`)
        .bind(target.document_id, target.revision, project)
        .first<{ ok: number }>()
    )?.ok === 1
  );
}
