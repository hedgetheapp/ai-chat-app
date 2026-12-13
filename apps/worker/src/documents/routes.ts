import {
  type DocumentKind,
  type DocumentStatus,
  defaultWebCryptoSha256Hex,
  generateUuidV7,
  isUuidV7,
  toUtcIsoString,
} from "@ai-chat-app/shared";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../env";
import { AUDIT_EVENT_TYPES, auditInsertStatementGuarded } from "../observability/audit";
import {
  incrementTaskListVersionStatement,
  type SqlGuard,
  selectTaskListVersionStatement,
} from "../tasks/list-versions";
import type { TaskRow } from "../tasks/routes";
import {
  attachAuthor,
  type BaseDocumentInfo,
  type DocumentDetail,
  type DocumentRow,
  type DocumentRowWithMemberName,
  type DocumentWithAuthor,
  type LinkedDocumentItem,
  type LinkedTaskItem,
  type TaskDocumentLinkRow,
} from "./types";

export type DocumentRouteOptions = {
  now?: () => number;
};

type Input = Record<string, unknown>;
type Detail = { field: string; reason: string };
type SavedOperation = {
  request_fingerprint: string;
  response_json: string;
};
type VersionRow = { version: number };
type TaskWithListVersionRow = TaskRow & { current_list_version: number | null };

const USER_CREATABLE_KINDS = new Set<DocumentKind>([
  "standalone",
  "project_note",
  "project_primary",
]);
const USER_CREATABLE_STATUSES = new Set<DocumentStatus>(["draft", "canonical"]);
const MAX_SUCCESSOR_DEPTH = 64;

const SELECT_DOCUMENT_WITH_AUTHOR = `
  SELECT d.*, m.name AS author_member_name
  FROM documents d
  LEFT JOIN ai_members m ON m.id = d.author_member_id
`;

function validationError(details: Detail[]): never {
  throw new HTTPException(400, {
    res: Response.json({ error: "validation_error", details }, { status: 400 }),
  });
}

function invalid(field: string, reason: string): never {
  return validationError([{ field, reason }]);
}

async function readInput(request: Request): Promise<Input> {
  const value: unknown = await request.json().catch(() => null);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid("body", "expected_object");
  }
  return value as Input;
}

function requiredString(input: Input, field: string): string {
  const value = input[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    return invalid(field, "expected_nonempty_string");
  }
  return value.trim();
}

function optionalString(input: Input, field: string): string | undefined {
  const value = input[field];
  if (value === undefined || typeof value === "string") {
    return value;
  }
  return invalid(field, "expected_string");
}

function optionalNullableId(input: Input, field: string): string | null | undefined {
  const value = input[field];
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return invalid(field, "expected_nonempty_string_or_null");
  }
  return value.trim();
}

function requiredPositiveInt(input: Input, field: string): number {
  const value = input[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return invalid(field, "expected_positive_integer");
  }
  return value;
}

function requiredBoolean(input: Input, field: string): boolean {
  const value = input[field];
  if (typeof value !== "boolean") {
    return invalid(field, "expected_boolean");
  }
  return value;
}

function optionalBoolean(input: Input, field: string): boolean | undefined {
  const value = input[field];
  if (value === undefined || typeof value === "boolean") {
    return value;
  }
  return invalid(field, "expected_boolean");
}

function newId(timestampMs: number): string {
  return generateUuidV7({
    timestampMs,
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /UNIQUE constraint failed|SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)/i.test(error.message)
  );
}

function jsonResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getOperation(
  db: D1Database,
  appUserId: string,
  operationId: string,
): Promise<SavedOperation | null> {
  return db
    .prepare(
      `SELECT request_fingerprint, response_json FROM operations
       WHERE app_user_id = ? AND operation_id = ?`,
    )
    .bind(appUserId, operationId)
    .first<SavedOperation>();
}

function replayOperation(operation: SavedOperation, fingerprint: string): Response {
  if (operation.request_fingerprint !== fingerprint) {
    return Response.json({ error: "fingerprint_mismatch" }, { status: 409 });
  }
  return jsonResponse(operation.response_json, 200);
}

async function projectExists(db: D1Database, projectId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM projects WHERE id = ?")
    .bind(projectId)
    .first<{ id: string }>();
  return row !== null;
}

function getDocumentWithAuthor(
  db: D1Database,
  id: string,
): Promise<DocumentRowWithMemberName | null> {
  return db
    .prepare(`${SELECT_DOCUMENT_WITH_AUTHOR} WHERE d.id = ?`)
    .bind(id)
    .first<DocumentRowWithMemberName>();
}

async function getTaskWithListVersion(
  db: D1Database,
  id: string,
): Promise<{ task: TaskRow; listVersion: number | null } | null> {
  const row = await db
    .prepare(
      `SELECT
         t.*,
         CASE
           WHEN t.scheduled_date IS NULL THEN NULL
           ELSE COALESCE(v.version, 0)
         END AS current_list_version
       FROM tasks t
       LEFT JOIN task_list_versions v
         ON v.owner_type = t.owner_type
        AND v.scheduled_date = t.scheduled_date
       WHERE t.id = ?`,
    )
    .bind(id)
    .first<TaskWithListVersionRow>();
  if (!row) {
    return null;
  }
  const { current_list_version: listVersion, ...task } = row;
  return { task, listVersion };
}

function getTaskDocumentLink(
  db: D1Database,
  taskId: string,
  documentId: string,
): Promise<TaskDocumentLinkRow | null> {
  return db
    .prepare(
      `SELECT task_id, document_id, link_type, created_by_type, created_at
       FROM task_document_links
       WHERE task_id = ? AND document_id = ?`,
    )
    .bind(taskId, documentId)
    .first<TaskDocumentLinkRow>();
}

async function resolveAuthorFromRow(db: D1Database, row: DocumentRow): Promise<DocumentWithAuthor> {
  if (row.author_type === "user" || row.author_member_id === null) {
    return attachAuthor({ ...row, author_member_name: null });
  }
  const member = await db
    .prepare("SELECT name FROM ai_members WHERE id = ?")
    .bind(row.author_member_id)
    .first<{ name: string }>();
  return attachAuthor({ ...row, author_member_name: member?.name ?? null });
}

type ChildSuccessorRow = {
  id: string;
  doc_status: DocumentStatus;
};

/**
 * 対象文書を元にする後継正本を解決する。
 * 直接の後継が現正本なら両方同じ ID を返す。
 * 直接の後継がさらに別正本へ差し替えられてアーカイブ済みなら、
 * 連鎖を辿って末端の現正本を見つけ、直接の後継 ID と末端の現正本 ID の両方を返す。
 */
async function resolveSuccessors(
  db: D1Database,
  documentId: string,
): Promise<{
  successor_document_id: string | null;
  latest_canonical_document_id: string | null;
}> {
  const directCanonical = await db
    .prepare(
      `SELECT id FROM documents
       WHERE base_document_id = ? AND doc_status = 'canonical'
       ORDER BY updated_at DESC, id ASC
       LIMIT 1`,
    )
    .bind(documentId)
    .first<{ id: string }>();

  if (directCanonical) {
    return {
      successor_document_id: directCanonical.id,
      latest_canonical_document_id: directCanonical.id,
    };
  }

  // 直接の現正本がない場合、アーカイブされた後継経由で現正本へ至る連鎖を辿る。
  const visited = new Set<string>([documentId]);
  type QueueEntry = { id: string; firstHopId: string; depth: number };
  const firstLevel = await db
    .prepare(
      `SELECT id, doc_status FROM documents
       WHERE base_document_id = ? AND doc_status = 'archived'
       ORDER BY updated_at DESC, id ASC`,
    )
    .bind(documentId)
    .all<ChildSuccessorRow>();

  const queue: QueueEntry[] = [];
  for (const child of firstLevel.results ?? []) {
    if (!visited.has(child.id)) {
      visited.add(child.id);
      queue.push({ id: child.id, firstHopId: child.id, depth: 1 });
    }
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.depth >= MAX_SUCCESSOR_DEPTH) {
      continue;
    }
    const children = await db
      .prepare(
        `SELECT id, doc_status FROM documents
         WHERE base_document_id = ? AND doc_status IN ('canonical', 'archived')
         ORDER BY CASE WHEN doc_status = 'canonical' THEN 0 ELSE 1 END ASC,
                  updated_at DESC, id ASC`,
      )
      .bind(current.id)
      .all<ChildSuccessorRow>();

    for (const child of children.results ?? []) {
      if (visited.has(child.id)) {
        continue;
      }
      visited.add(child.id);
      if (child.doc_status === "canonical") {
        return {
          successor_document_id: current.firstHopId,
          latest_canonical_document_id: child.id,
        };
      }
      queue.push({ id: child.id, firstHopId: current.firstHopId, depth: current.depth + 1 });
    }
  }

  return {
    successor_document_id: null,
    latest_canonical_document_id: null,
  };
}

export function registerDocumentRoutes(
  app: Hono<AppEnv>,
  { now = Date.now }: DocumentRouteOptions = {},
): void {
  // 1. GET /api/v1/projects/:projectId/documents
  app.get("/api/v1/projects/:projectId/documents", async (c) => {
    const projectId = c.req.param("projectId");
    const includeArchived = c.req.query("include_archived") === "true";
    const db = c.env.APP_DB;

    if (!(await projectExists(db, projectId))) {
      return c.json({ error: "project_not_found" }, 404);
    }

    const statusFilter = includeArchived ? "" : "AND d.doc_status != 'archived'";
    const result = await db
      .prepare(
        `${SELECT_DOCUMENT_WITH_AUTHOR}
         WHERE d.project_id = ? ${statusFilter}
         ORDER BY d.is_pinned_context DESC, d.updated_at DESC, d.id ASC`,
      )
      .bind(projectId)
      .all<DocumentRowWithMemberName>();

    return c.json({
      documents: (result.results ?? []).map(attachAuthor),
    });
  });

  // 2. GET /api/v1/documents/unaffiliated（:id より先に登録する）
  app.get("/api/v1/documents/unaffiliated", async (c) => {
    const includeArchived = c.req.query("include_archived") === "true";
    const db = c.env.APP_DB;

    const statusFilter = includeArchived ? "" : "AND d.doc_status != 'archived'";
    const result = await db
      .prepare(
        `${SELECT_DOCUMENT_WITH_AUTHOR}
         WHERE d.project_id IS NULL ${statusFilter}
         ORDER BY d.is_pinned_context DESC, d.updated_at DESC, d.id ASC`,
      )
      .all<DocumentRowWithMemberName>();

    return c.json({
      documents: (result.results ?? []).map(attachAuthor),
    });
  });

  // 3. POST /api/v1/documents
  app.post("/api/v1/documents", async (c) => {
    const input = await readInput(c.req.raw);
    const operationId = requiredString(input, "operation_id");
    const title = requiredString(input, "title");
    const contentMd = optionalString(input, "content_md") ?? "";
    const projectId = optionalNullableId(input, "project_id") ?? null;

    const rawKind = input.doc_kind;
    let docKind: DocumentKind;
    if (rawKind === undefined) {
      docKind = projectId !== null ? "project_note" : "standalone";
    } else if (typeof rawKind === "string" && USER_CREATABLE_KINDS.has(rawKind as DocumentKind)) {
      docKind = rawKind as DocumentKind;
    } else {
      return invalid("doc_kind", "invalid_doc_kind");
    }

    if (docKind === "standalone" && projectId !== null) {
      return invalid("doc_kind", "standalone_forbids_project_id");
    }
    if ((docKind === "project_note" || docKind === "project_primary") && projectId === null) {
      return invalid("doc_kind", "project_doc_requires_project_id");
    }

    const rawStatus = input.doc_status;
    let docStatus: DocumentStatus;
    if (rawStatus === undefined) {
      docStatus = "draft";
    } else if (
      typeof rawStatus === "string" &&
      USER_CREATABLE_STATUSES.has(rawStatus as DocumentStatus)
    ) {
      docStatus = rawStatus as DocumentStatus;
    } else {
      return invalid("doc_status", "invalid_doc_status");
    }

    const rawId = input.id;
    let requestedId: string | null = null;
    if (rawId !== undefined) {
      if (typeof rawId !== "string" || !isUuidV7(rawId)) {
        return invalid("id", "invalid_uuidv7");
      }
      requestedId = rawId;
    }

    const db = c.env.APP_DB;
    const appUserId = c.get("appUserId");
    const fingerprint = await defaultWebCryptoSha256Hex(
      JSON.stringify({
        id: requestedId,
        title,
        content_md: contentMd,
        project_id: projectId,
        doc_kind: docKind,
        doc_status: docStatus,
      }),
    );

    const existingOp = await getOperation(db, appUserId, operationId);
    if (existingOp) {
      return replayOperation(existingOp, fingerprint);
    }

    if (projectId !== null && !(await projectExists(db, projectId))) {
      return c.json({ error: "project_not_found" }, 404);
    }

    if (requestedId !== null) {
      const existingDoc = await db
        .prepare("SELECT id FROM documents WHERE id = ?")
        .bind(requestedId)
        .first<{ id: string }>();
      if (existingDoc) {
        return c.json({ error: "document_id_conflict" }, 409);
      }
    }

    const timestampMs = now();
    const nowIso = toUtcIsoString(timestampMs);
    const docId = requestedId ?? newId(timestampMs);
    const createdDoc: DocumentWithAuthor = attachAuthor({
      id: docId,
      project_id: projectId,
      doc_kind: docKind,
      title,
      content_md: contentMd,
      author_type: "user",
      author_member_id: null,
      author_model_snapshot: null,
      author_effort_snapshot: null,
      doc_status: docStatus,
      base_document_id: null,
      base_document_revision: null,
      is_pinned_context: 0,
      revision: 1,
      created_at: nowIso,
      updated_at: nowIso,
      author_member_name: null,
    });
    const responseJson = JSON.stringify({ document: createdDoc });

    try {
      await db.batch([
        db
          .prepare(
            `INSERT INTO documents (
               id, project_id, doc_kind, title, content_md,
               author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
               doc_status, base_document_id, base_document_revision,
               is_pinned_context, revision, created_at, updated_at
             )
             VALUES (?, ?, ?, ?, ?, 'user', NULL, NULL, NULL, ?, NULL, NULL, 0, 1, ?, ?)`,
          )
          .bind(docId, projectId, docKind, title, contentMd, docStatus, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO operations (
               app_user_id, operation_id, command_type, request_fingerprint, response_json, created_at
             )
             VALUES (?, ?, 'create_document', ?, ?, ?)`,
          )
          .bind(appUserId, operationId, fingerprint, responseJson, nowIso),
      ]);
      return jsonResponse(responseJson, 201);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const racedOp = await getOperation(db, appUserId, operationId);
        if (racedOp) {
          return replayOperation(racedOp, fingerprint);
        }
        if (requestedId !== null) {
          return c.json({ error: "document_id_conflict" }, 409);
        }
      }
      throw error;
    }
  });

  // 4. GET /api/v1/documents/:id
  app.get("/api/v1/documents/:id", async (c) => {
    const id = c.req.param("id");
    const db = c.env.APP_DB;

    const row = await getDocumentWithAuthor(db, id);
    if (!row) {
      return c.json({ error: "document_not_found" }, 404);
    }
    const doc = attachAuthor(row);

    let baseDocument: BaseDocumentInfo | null = null;
    if (doc.base_document_id !== null) {
      const baseRow = await db
        .prepare("SELECT id, revision, doc_status FROM documents WHERE id = ?")
        .bind(doc.base_document_id)
        .first<{ id: string; revision: number; doc_status: DocumentStatus }>();
      if (baseRow) {
        baseDocument = {
          id: baseRow.id,
          revision: baseRow.revision,
          base_document_revision: doc.base_document_revision,
          doc_status: baseRow.doc_status,
        };
      }
    }

    const successors = await resolveSuccessors(db, id);
    const detail: DocumentDetail = {
      ...doc,
      base_document: baseDocument,
      ...successors,
    };

    return c.json({ document: detail });
  });

  // 5. PATCH /api/v1/documents/:id
  app.patch("/api/v1/documents/:id", async (c) => {
    const id = c.req.param("id");
    const input = await readInput(c.req.raw);
    const expectedRevision = requiredPositiveInt(input, "expected_revision");

    const hasTitle = "title" in input && input.title !== undefined;
    const hasContent = "content_md" in input && input.content_md !== undefined;
    if (!hasTitle && !hasContent) {
      return invalid("body", "at_least_one_field_required");
    }

    const updates: Array<readonly ["title" | "content_md", string]> = [];
    if (hasTitle) {
      updates.push(["title", requiredString(input, "title")]);
    }
    if (hasContent) {
      const contentMd = optionalString(input, "content_md");
      if (contentMd === undefined) {
        return invalid("content_md", "expected_string");
      }
      updates.push(["content_md", contentMd]);
    }

    const db = c.env.APP_DB;
    const current = await getDocumentWithAuthor(db, id);
    if (!current) {
      return c.json({ error: "document_not_found" }, 404);
    }
    if (current.doc_status === "archived") {
      return c.json({ error: "document_archived" }, 409);
    }
    if (current.revision !== expectedRevision) {
      return c.json({ error: "revision_conflict", current_revision: current.revision }, 409);
    }

    const nowIso = toUtcIsoString(now());
    const setSql = [
      ...updates.map(([col]) => `${col} = ?`),
      "revision = revision + 1",
      "updated_at = ?",
    ].join(", ");
    const setBinds = [...updates.map(([, val]) => val), nowIso];

    const updated = await db
      .prepare(
        `UPDATE documents
         SET ${setSql}
         WHERE id = ? AND doc_status != 'archived' AND revision = ?
         RETURNING *`,
      )
      .bind(...setBinds, id, expectedRevision)
      .first<DocumentRow>();

    if (!updated) {
      const latest = await getDocumentWithAuthor(db, id);
      if (!latest) {
        return c.json({ error: "document_not_found" }, 404);
      }
      if (latest.doc_status === "archived") {
        return c.json({ error: "document_archived" }, 409);
      }
      return c.json({ error: "revision_conflict", current_revision: latest.revision }, 409);
    }

    const document = await resolveAuthorFromRow(db, updated);
    return c.json({ document });
  });

  // 6. POST /api/v1/documents/:id/promote
  app.post("/api/v1/documents/:id/promote", async (c) => {
    const id = c.req.param("id");
    const input = await readInput(c.req.raw);
    const expectedRevision = requiredPositiveInt(input, "expected_revision");
    const db = c.env.APP_DB;

    const current = await getDocumentWithAuthor(db, id);
    if (!current) {
      return c.json({ error: "document_not_found" }, 404);
    }
    if (current.doc_status === "archived") {
      return c.json({ error: "document_archived" }, 409);
    }
    if (current.base_document_id !== null) {
      return c.json({ error: "use_approve_revision" }, 409);
    }
    if (current.doc_status === "canonical") {
      return c.json({ error: "invalid_document_state" }, 409);
    }
    if (current.revision !== expectedRevision) {
      return c.json({ error: "revision_conflict", current_revision: current.revision }, 409);
    }

    const nowIso = toUtcIsoString(now());
    const updated = await db
      .prepare(
        `UPDATE documents
         SET doc_status = 'canonical', revision = revision + 1, updated_at = ?
         WHERE id = ?
           AND doc_status IN ('draft', 'proposal', 'minutes')
           AND base_document_id IS NULL
           AND revision = ?
         RETURNING *`,
      )
      .bind(nowIso, id, expectedRevision)
      .first<DocumentRow>();

    if (!updated) {
      const latest = await getDocumentWithAuthor(db, id);
      if (!latest) {
        return c.json({ error: "document_not_found" }, 404);
      }
      if (latest.doc_status === "archived") {
        return c.json({ error: "document_archived" }, 409);
      }
      if (latest.base_document_id !== null) {
        return c.json({ error: "use_approve_revision" }, 409);
      }
      if (latest.doc_status === "canonical") {
        return c.json({ error: "invalid_document_state" }, 409);
      }
      return c.json({ error: "revision_conflict", current_revision: latest.revision }, 409);
    }

    const document = await resolveAuthorFromRow(db, updated);
    return c.json({ document });
  });

  // 7. POST /api/v1/documents/:id/pinned
  app.post("/api/v1/documents/:id/pinned", async (c) => {
    const id = c.req.param("id");
    const input = await readInput(c.req.raw);
    const expectedRevision = requiredPositiveInt(input, "expected_revision");
    const isPinnedContext = requiredBoolean(input, "is_pinned_context");
    const targetFlag: 0 | 1 = isPinnedContext ? 1 : 0;
    const db = c.env.APP_DB;

    const current = await getDocumentWithAuthor(db, id);
    if (!current) {
      return c.json({ error: "document_not_found" }, 404);
    }
    if (current.doc_status !== "canonical" || current.project_id === null) {
      return c.json({ error: "pin_not_allowed" }, 409);
    }
    if (current.revision !== expectedRevision) {
      return c.json({ error: "revision_conflict", current_revision: current.revision }, 409);
    }

    // 現在値と同じ場合は revision を進めず現行を返す。
    if (current.is_pinned_context === targetFlag) {
      return c.json({ document: attachAuthor(current) });
    }

    const nowIso = toUtcIsoString(now());
    const updated = await db
      .prepare(
        `UPDATE documents
         SET is_pinned_context = ?, revision = revision + 1, updated_at = ?
         WHERE id = ?
           AND doc_status = 'canonical'
           AND project_id IS NOT NULL
           AND revision = ?
         RETURNING *`,
      )
      .bind(targetFlag, nowIso, id, expectedRevision)
      .first<DocumentRow>();

    if (!updated) {
      const latest = await getDocumentWithAuthor(db, id);
      if (!latest) {
        return c.json({ error: "document_not_found" }, 404);
      }
      if (latest.doc_status !== "canonical" || latest.project_id === null) {
        return c.json({ error: "pin_not_allowed" }, 409);
      }
      return c.json({ error: "revision_conflict", current_revision: latest.revision }, 409);
    }

    const document = await resolveAuthorFromRow(db, updated);
    return c.json({ document });
  });

  // 8. POST /api/v1/documents/:id/archive
  app.post("/api/v1/documents/:id/archive", async (c) => {
    const id = c.req.param("id");
    const input = await readInput(c.req.raw);
    const expectedRevision = requiredPositiveInt(input, "expected_revision");
    const db = c.env.APP_DB;

    const current = await getDocumentWithAuthor(db, id);
    if (!current) {
      return c.json({ error: "document_not_found" }, 404);
    }
    if (current.doc_status === "archived") {
      return c.json({ error: "invalid_document_state" }, 409);
    }
    if (current.revision !== expectedRevision) {
      return c.json({ error: "revision_conflict", current_revision: current.revision }, 409);
    }

    const nowIso = toUtcIsoString(now());
    const updated = await db
      .prepare(
        `UPDATE documents
         SET doc_status = 'archived', is_pinned_context = 0, revision = revision + 1, updated_at = ?
         WHERE id = ? AND doc_status != 'archived' AND revision = ?
         RETURNING *`,
      )
      .bind(nowIso, id, expectedRevision)
      .first<DocumentRow>();

    if (!updated) {
      const latest = await getDocumentWithAuthor(db, id);
      if (!latest) {
        return c.json({ error: "document_not_found" }, 404);
      }
      if (latest.doc_status === "archived") {
        return c.json({ error: "invalid_document_state" }, 409);
      }
      return c.json({ error: "revision_conflict", current_revision: latest.revision }, 409);
    }

    const document = await resolveAuthorFromRow(db, updated);
    return c.json({ document });
  });

  // 9. GET /api/v1/documents/:id/revision-comparison
  app.get("/api/v1/documents/:id/revision-comparison", async (c) => {
    const id = c.req.param("id");
    const db = c.env.APP_DB;

    const proposalRow = await getDocumentWithAuthor(db, id);
    if (!proposalRow) {
      return c.json({ error: "document_not_found" }, 404);
    }
    if (proposalRow.base_document_id === null) {
      return c.json({ error: "not_a_revision_proposal" }, 400);
    }

    const baseRow = await getDocumentWithAuthor(db, proposalRow.base_document_id);
    if (!baseRow) {
      return c.json({ error: "base_document_not_found" }, 404);
    }

    return c.json({
      proposal: attachAuthor(proposalRow),
      base: attachAuthor(baseRow),
    });
  });

  // 10. POST /api/v1/documents/:id/approve-revision
  app.post("/api/v1/documents/:id/approve-revision", async (c) => {
    const id = c.req.param("id");
    const input = await readInput(c.req.raw);
    const expectedProposalRevision = requiredPositiveInt(input, "expected_proposal_revision");
    const expectedBaseRevision = requiredPositiveInt(input, "expected_base_revision");
    const inheritPinnedContext = optionalBoolean(input, "inherit_pinned_context") ?? true;
    const approvalMessageId = requiredString(input, "approval_message_id");

    const db = c.env.APP_DB;
    const appUserId = c.get("appUserId");

    // 1. 対象文書の存在と改訂案チェック
    const proposal = await getDocumentWithAuthor(db, id);
    if (!proposal) {
      return c.json({ error: "document_not_found" }, 404);
    }
    if (proposal.doc_status !== "proposal" || proposal.base_document_id === null) {
      return c.json({ error: "not_a_revision_proposal" }, 409);
    }

    // 2. base_document_revision の有無
    if (proposal.base_document_revision === null) {
      return c.json({ error: "base_revision_missing" }, 409);
    }

    // 3. 元文書の存在・正本状態・プロジェクト一致
    const base = await db
      .prepare("SELECT * FROM documents WHERE id = ?")
      .bind(proposal.base_document_id)
      .first<DocumentRow>();
    if (base?.doc_status !== "canonical") {
      return c.json({ error: "base_not_canonical" }, 409);
    }
    if (base.project_id !== proposal.project_id) {
      return c.json({ error: "base_project_mismatch" }, 409);
    }

    // 4. 元文書の現行 revision と起案時基準版の照合（D-2）
    if (base.revision !== proposal.base_document_revision) {
      return c.json(
        {
          error: "base_revision_mismatch",
          base_document_revision: proposal.base_document_revision,
          current_base_revision: base.revision,
        },
        409,
      );
    }

    // 5. 両行の期待 revision 照合
    if (proposal.revision !== expectedProposalRevision || base.revision !== expectedBaseRevision) {
      return c.json(
        {
          error: "revision_conflict",
          current_proposal_revision: proposal.revision,
          current_base_revision: base.revision,
        },
        409,
      );
    }

    const nowIso = toUtcIsoString(now());
    const inheritFlag = inheritPinnedContext ? 1 : 0;

    // 監査挿入と両行更新を同一バッチに収める。
    // 先頭の監査挿入と改訂案更新は両行の事前状態を完全検証し、
    // 末尾の元文書更新は元文書の状態と改訂案が canonical になったことを検証する。
    const preGuard = {
      sql: `EXISTS (
              SELECT 1 FROM documents
              WHERE id = ?
                AND doc_status = 'proposal'
                AND base_document_id = ?
                AND base_document_revision = ?
                AND revision = ?
            ) AND EXISTS (
              SELECT 1 FROM documents
              WHERE id = ?
                AND doc_status = 'canonical'
                AND project_id IS ?
                AND revision = ?
            )`,
      binds: [
        proposal.id,
        base.id,
        proposal.base_document_revision,
        expectedProposalRevision,
        base.id,
        proposal.project_id,
        expectedBaseRevision,
      ],
    };

    const [auditResult, proposalResult, baseResult] = await db.batch([
      auditInsertStatementGuarded(
        db,
        {
          actorType: "user",
          actorId: appUserId,
          eventType: AUDIT_EVENT_TYPES.documentRevisionApproved,
          targetType: "document",
          targetId: proposal.id,
          traceId: approvalMessageId,
          summary: {
            base_document_id: base.id,
            approval_message_id: approvalMessageId,
            approved_at: nowIso,
            inherit_pinned_context: inheritPinnedContext,
          },
        },
        nowIso,
        preGuard,
      ),
      db
        .prepare(
          `UPDATE documents
           SET doc_status = 'canonical',
               is_pinned_context = CASE
                 WHEN ? = 1 THEN (SELECT is_pinned_context FROM documents WHERE id = ?)
                 ELSE 0
               END,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?
             AND doc_status = 'proposal'
             AND base_document_id = ?
             AND base_document_revision = ?
             AND revision = ?
             AND EXISTS (
               SELECT 1 FROM documents
               WHERE id = ?
                 AND doc_status = 'canonical'
                 AND project_id IS ?
                 AND revision = ?
             )
           RETURNING *`,
        )
        .bind(
          inheritFlag,
          base.id,
          nowIso,
          proposal.id,
          base.id,
          proposal.base_document_revision,
          expectedProposalRevision,
          base.id,
          proposal.project_id,
          expectedBaseRevision,
        ),
      db
        .prepare(
          `UPDATE documents
           SET doc_status = 'archived',
               is_pinned_context = 0,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?
             AND doc_status = 'canonical'
             AND project_id IS ?
             AND revision = ?
             AND EXISTS (
               SELECT 1 FROM documents
               WHERE id = ?
                 AND doc_status = 'canonical'
                 AND base_document_id = ?
                 AND revision = ?
             )
           RETURNING id, revision`,
        )
        .bind(
          nowIso,
          base.id,
          proposal.project_id,
          expectedBaseRevision,
          proposal.id,
          base.id,
          expectedProposalRevision + 1,
        ),
    ]);

    const updatedProposal = proposalResult?.results[0] as DocumentRow | undefined;
    const updatedBase = baseResult?.results[0] as { id: string; revision: number } | undefined;

    if (
      auditResult?.meta.changes !== 1 ||
      proposalResult?.meta.changes !== 1 ||
      baseResult?.meta.changes !== 1 ||
      !updatedProposal ||
      !updatedBase
    ) {
      return c.json({ error: "revision_conflict" }, 409);
    }

    const document = await resolveAuthorFromRow(db, updatedProposal);
    return c.json({
      document,
      base_document: {
        id: updatedBase.id,
        revision: updatedBase.revision,
        doc_status: "archived" as const,
      },
    });
  });

  // 11. GET /api/v1/tasks/:taskId/document-links
  app.get("/api/v1/tasks/:taskId/document-links", async (c) => {
    const taskId = c.req.param("taskId");
    const db = c.env.APP_DB;

    const task = await db
      .prepare("SELECT id FROM tasks WHERE id = ?")
      .bind(taskId)
      .first<{ id: string }>();
    if (!task) {
      return c.json({ error: "task_not_found" }, 404);
    }

    const result = await db
      .prepare(
        `SELECT d.id, d.title, d.doc_status, d.doc_kind, d.project_id,
                l.link_type, l.created_by_type, l.created_at AS linked_at
         FROM task_document_links l
         JOIN documents d ON d.id = l.document_id
         WHERE l.task_id = ?
         ORDER BY l.created_at DESC, d.id ASC`,
      )
      .bind(taskId)
      .all<LinkedDocumentItem>();

    return c.json({
      task_id: taskId,
      documents: result.results ?? [],
    });
  });

  // 12. GET /api/v1/documents/:id/task-links
  app.get("/api/v1/documents/:id/task-links", async (c) => {
    const id = c.req.param("id");
    const db = c.env.APP_DB;

    const doc = await db
      .prepare("SELECT id FROM documents WHERE id = ?")
      .bind(id)
      .first<{ id: string }>();
    if (!doc) {
      return c.json({ error: "document_not_found" }, 404);
    }

    const result = await db
      .prepare(
        `SELECT t.id, t.title, t.scheduled_date, t.status AS task_status, t.owner_type,
                l.link_type, l.created_by_type, l.created_at AS linked_at
         FROM task_document_links l
         JOIN tasks t ON t.id = l.task_id
         WHERE l.document_id = ?
         ORDER BY l.created_at DESC, t.id ASC`,
      )
      .bind(id)
      .all<LinkedTaskItem>();

    return c.json({
      document_id: id,
      tasks: result.results ?? [],
    });
  });

  // 13. POST /api/v1/tasks/:taskId/document-links
  app.post("/api/v1/tasks/:taskId/document-links", async (c) => {
    const taskId = c.req.param("taskId");
    const input = await readInput(c.req.raw);
    const documentId = requiredString(input, "document_id");
    const expectedRevision = requiredPositiveInt(input, "expected_revision");
    const db = c.env.APP_DB;

    const [taskWithVersion, doc, existingLink] = await Promise.all([
      getTaskWithListVersion(db, taskId),
      db
        .prepare("SELECT id, doc_status FROM documents WHERE id = ?")
        .bind(documentId)
        .first<{ id: string; doc_status: DocumentStatus }>(),
      getTaskDocumentLink(db, taskId, documentId),
    ]);

    if (!taskWithVersion) {
      return c.json({ error: "task_not_found" }, 404);
    }
    if (!doc) {
      return c.json({ error: "document_not_found" }, 404);
    }

    // (1) 既存リンクの確認を revision 照合より先に行う（B6 §7）
    if (existingLink) {
      return c.json({
        task: taskWithVersion.task,
        link: existingLink,
        list_version: taskWithVersion.listVersion,
      });
    }

    const { task } = taskWithVersion;

    // (3) revision 照合
    if (task.revision !== expectedRevision) {
      return c.json({ error: "revision_conflict", current_revision: task.revision }, 409);
    }

    // (4) アーカイブ済み文書への新規リンクは拒否
    if (doc.doc_status === "archived") {
      return c.json({ error: "document_archived" }, 409);
    }

    // (5) 実変更を1バッチで確定する
    const nowIso = toUtcIsoString(now());
    const preGuard: SqlGuard = {
      sql: `EXISTS (
              SELECT 1 FROM tasks
              WHERE id = ? AND revision = ? AND scheduled_date IS ? AND owner_type = ?
            ) AND EXISTS (
              SELECT 1 FROM documents
              WHERE id = ? AND doc_status != 'archived'
            ) AND NOT EXISTS (
              SELECT 1 FROM task_document_links
              WHERE task_id = ? AND document_id = ?
            )`,
      binds: [
        taskId,
        expectedRevision,
        task.scheduled_date,
        task.owner_type,
        documentId,
        taskId,
        documentId,
      ],
    };

    const statements: D1PreparedStatement[] = [];
    if (task.scheduled_date !== null) {
      statements.push(
        incrementTaskListVersionStatement(db, task.owner_type, task.scheduled_date, preGuard),
      );
    }
    const linkInsertIndex = statements.length;
    statements.push(
      db
        .prepare(
          `INSERT INTO task_document_links (
             task_id, document_id, link_type, created_by_type, created_at
           )
           SELECT ?, ?, 'manual', 'user', ?
           WHERE ${preGuard.sql}`,
        )
        .bind(taskId, documentId, nowIso, ...preGuard.binds),
    );
    const taskUpdateIndex = statements.length;
    statements.push(
      db
        .prepare(
          `UPDATE tasks
           SET revision = revision + 1, updated_at = ?
           WHERE id = ?
             AND revision = ?
             AND scheduled_date IS ?
             AND owner_type = ?
             AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND doc_status != 'archived')
             AND EXISTS (SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?)
           RETURNING *`,
        )
        .bind(
          nowIso,
          taskId,
          expectedRevision,
          task.scheduled_date,
          task.owner_type,
          documentId,
          taskId,
          documentId,
        ),
    );
    let versionSelectIndex: number | null = null;
    if (task.scheduled_date !== null) {
      versionSelectIndex = statements.length;
      statements.push(selectTaskListVersionStatement(db, task.owner_type, task.scheduled_date));
    }

    const results = await db.batch(statements);
    const updatedTask = results[taskUpdateIndex]?.results[0] as TaskRow | undefined;
    if (results[linkInsertIndex]?.meta.changes !== 1 || !updatedTask) {
      const [latestTask, latestDoc, latestLink] = await Promise.all([
        getTaskWithListVersion(db, taskId),
        db
          .prepare("SELECT id, doc_status FROM documents WHERE id = ?")
          .bind(documentId)
          .first<{ id: string; doc_status: DocumentStatus }>(),
        getTaskDocumentLink(db, taskId, documentId),
      ]);
      if (latestTask && latestLink) {
        return c.json({
          task: latestTask.task,
          link: latestLink,
          list_version: latestTask.listVersion,
        });
      }
      if (latestDoc?.doc_status === "archived") {
        return c.json({ error: "document_archived" }, 409);
      }
      return c.json(
        { error: "revision_conflict", current_revision: latestTask?.task.revision },
        409,
      );
    }

    const listVersion =
      versionSelectIndex !== null
        ? ((results[versionSelectIndex]?.results[0] as VersionRow | undefined)?.version ?? 0)
        : null;

    const link: TaskDocumentLinkRow = {
      task_id: taskId,
      document_id: documentId,
      link_type: "manual",
      created_by_type: "user",
      created_at: nowIso,
    };

    return c.json({ task: updatedTask, link, list_version: listVersion }, 201);
  });

  // 14. DELETE /api/v1/tasks/:taskId/document-links/:documentId
  app.delete("/api/v1/tasks/:taskId/document-links/:documentId", async (c) => {
    const taskId = c.req.param("taskId");
    const documentId = c.req.param("documentId");
    const input = await readInput(c.req.raw);
    const expectedRevision = requiredPositiveInt(input, "expected_revision");
    const db = c.env.APP_DB;

    const [taskWithVersion, doc, existingLink] = await Promise.all([
      getTaskWithListVersion(db, taskId),
      db.prepare("SELECT id FROM documents WHERE id = ?").bind(documentId).first<{ id: string }>(),
      getTaskDocumentLink(db, taskId, documentId),
    ]);

    if (!taskWithVersion) {
      return c.json({ error: "task_not_found" }, 404);
    }
    if (!doc) {
      return c.json({ error: "document_not_found" }, 404);
    }

    // リンクが無い場合は成功として現行を返し、版を進めない。
    if (!existingLink) {
      return c.json({
        task: taskWithVersion.task,
        removed: false,
        list_version: taskWithVersion.listVersion,
      });
    }

    const { task } = taskWithVersion;
    if (task.revision !== expectedRevision) {
      return c.json({ error: "revision_conflict", current_revision: task.revision }, 409);
    }

    const nowIso = toUtcIsoString(now());
    const preGuard: SqlGuard = {
      sql: `EXISTS (
              SELECT 1 FROM tasks
              WHERE id = ? AND revision = ? AND scheduled_date IS ? AND owner_type = ?
            ) AND EXISTS (
              SELECT 1 FROM task_document_links
              WHERE task_id = ? AND document_id = ?
            )`,
      binds: [taskId, expectedRevision, task.scheduled_date, task.owner_type, taskId, documentId],
    };

    const statements: D1PreparedStatement[] = [];
    if (task.scheduled_date !== null) {
      statements.push(
        incrementTaskListVersionStatement(db, task.owner_type, task.scheduled_date, preGuard),
      );
    }
    const deleteIndex = statements.length;
    statements.push(
      db
        .prepare(
          `DELETE FROM task_document_links
           WHERE task_id = ?
             AND document_id = ?
             AND EXISTS (
               SELECT 1 FROM tasks
               WHERE id = ? AND revision = ? AND scheduled_date IS ? AND owner_type = ?
             )`,
        )
        .bind(taskId, documentId, taskId, expectedRevision, task.scheduled_date, task.owner_type),
    );
    const taskUpdateIndex = statements.length;
    statements.push(
      db
        .prepare(
          `UPDATE tasks
           SET revision = revision + 1, updated_at = ?
           WHERE id = ?
             AND revision = ?
             AND scheduled_date IS ?
             AND owner_type = ?
             AND NOT EXISTS (
               SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
             )
           RETURNING *`,
        )
        .bind(
          nowIso,
          taskId,
          expectedRevision,
          task.scheduled_date,
          task.owner_type,
          taskId,
          documentId,
        ),
    );
    let versionSelectIndex: number | null = null;
    if (task.scheduled_date !== null) {
      versionSelectIndex = statements.length;
      statements.push(selectTaskListVersionStatement(db, task.owner_type, task.scheduled_date));
    }

    const results = await db.batch(statements);
    const updatedTask = results[taskUpdateIndex]?.results[0] as TaskRow | undefined;
    if (results[deleteIndex]?.meta.changes !== 1 || !updatedTask) {
      const [latestTask, latestLink] = await Promise.all([
        getTaskWithListVersion(db, taskId),
        getTaskDocumentLink(db, taskId, documentId),
      ]);
      if (latestTask && !latestLink) {
        return c.json({
          task: latestTask.task,
          removed: false,
          list_version: latestTask.listVersion,
        });
      }
      return c.json(
        { error: "revision_conflict", current_revision: latestTask?.task.revision },
        409,
      );
    }

    const listVersion =
      versionSelectIndex !== null
        ? ((results[versionSelectIndex]?.results[0] as VersionRow | undefined)?.version ?? 0)
        : null;

    return c.json({ task: updatedTask, removed: true, list_version: listVersion });
  });

  // 15. POST /api/v1/tasks/:taskId/document-links/create-and-link
  app.post("/api/v1/tasks/:taskId/document-links/create-and-link", async (c) => {
    const taskId = c.req.param("taskId");
    const input = await readInput(c.req.raw);

    const rawDocId = input.document_id;
    if (typeof rawDocId !== "string" || !isUuidV7(rawDocId)) {
      return invalid("document_id", "invalid_uuidv7");
    }
    const documentId = rawDocId;
    const title = requiredString(input, "title");
    const contentMd = optionalString(input, "content_md") ?? "";
    const expectedRevision = requiredPositiveInt(input, "expected_revision");
    const db = c.env.APP_DB;

    const [taskWithVersion, existingDoc, existingLink] = await Promise.all([
      getTaskWithListVersion(db, taskId),
      getDocumentWithAuthor(db, documentId),
      getTaskDocumentLink(db, taskId, documentId),
    ]);

    if (!taskWithVersion) {
      return c.json({ error: "task_not_found" }, 404);
    }

    if (existingDoc) {
      if (existingDoc.title !== title || existingDoc.content_md !== contentMd) {
        return c.json({ error: "document_content_mismatch" }, 409);
      }
      if (!existingLink) {
        return c.json({ error: "document_link_missing" }, 409);
      }
      return c.json({
        document: attachAuthor(existingDoc),
        task: taskWithVersion.task,
        link: existingLink,
        list_version: taskWithVersion.listVersion,
      });
    }

    const { task } = taskWithVersion;
    if (task.revision !== expectedRevision) {
      return c.json({ error: "revision_conflict", current_revision: task.revision }, 409);
    }

    const projectId = task.project_id;
    const docKind: DocumentKind = projectId !== null ? "project_note" : "standalone";
    const nowIso = toUtcIsoString(now());

    const preGuard: SqlGuard = {
      sql: `EXISTS (
              SELECT 1 FROM tasks
              WHERE id = ? AND revision = ? AND scheduled_date IS ? AND owner_type = ?
            ) AND NOT EXISTS (
              SELECT 1 FROM documents WHERE id = ?
            )`,
      binds: [taskId, expectedRevision, task.scheduled_date, task.owner_type, documentId],
    };

    const statements: D1PreparedStatement[] = [];
    if (task.scheduled_date !== null) {
      statements.push(
        incrementTaskListVersionStatement(db, task.owner_type, task.scheduled_date, preGuard),
      );
    }
    const docInsertIndex = statements.length;
    statements.push(
      db
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
             doc_status, base_document_id, base_document_revision,
             is_pinned_context, revision, created_at, updated_at
           )
           SELECT ?, ?, ?, ?, ?,
                  'user', NULL, NULL, NULL,
                  'draft', NULL, NULL,
                  0, 1, ?, ?
           WHERE ${preGuard.sql}`,
        )
        .bind(documentId, projectId, docKind, title, contentMd, nowIso, nowIso, ...preGuard.binds),
    );
    const linkInsertIndex = statements.length;
    statements.push(
      db
        .prepare(
          `INSERT INTO task_document_links (
             task_id, document_id, link_type, created_by_type, created_at
           )
           SELECT ?, ?, 'manual', 'user', ?
           WHERE EXISTS (
                   SELECT 1 FROM tasks
                   WHERE id = ? AND revision = ? AND scheduled_date IS ? AND owner_type = ?
                 )
             AND EXISTS (SELECT 1 FROM documents WHERE id = ?)
             AND NOT EXISTS (
                   SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
                 )`,
        )
        .bind(
          taskId,
          documentId,
          nowIso,
          taskId,
          expectedRevision,
          task.scheduled_date,
          task.owner_type,
          documentId,
          taskId,
          documentId,
        ),
    );
    const taskUpdateIndex = statements.length;
    statements.push(
      db
        .prepare(
          `UPDATE tasks
           SET revision = revision + 1, updated_at = ?
           WHERE id = ?
             AND revision = ?
             AND scheduled_date IS ?
             AND owner_type = ?
             AND EXISTS (SELECT 1 FROM documents WHERE id = ?)
             AND EXISTS (
                   SELECT 1 FROM task_document_links WHERE task_id = ? AND document_id = ?
                 )
           RETURNING *`,
        )
        .bind(
          nowIso,
          taskId,
          expectedRevision,
          task.scheduled_date,
          task.owner_type,
          documentId,
          taskId,
          documentId,
        ),
    );
    let versionSelectIndex: number | null = null;
    if (task.scheduled_date !== null) {
      versionSelectIndex = statements.length;
      statements.push(selectTaskListVersionStatement(db, task.owner_type, task.scheduled_date));
    }

    const results = await db.batch(statements);
    const updatedTask = results[taskUpdateIndex]?.results[0] as TaskRow | undefined;

    if (
      results[docInsertIndex]?.meta.changes !== 1 ||
      results[linkInsertIndex]?.meta.changes !== 1 ||
      !updatedTask
    ) {
      const [latestTask, latestDoc, latestLink] = await Promise.all([
        getTaskWithListVersion(db, taskId),
        getDocumentWithAuthor(db, documentId),
        getTaskDocumentLink(db, taskId, documentId),
      ]);
      if (latestDoc) {
        if (latestDoc.title !== title || latestDoc.content_md !== contentMd) {
          return c.json({ error: "document_content_mismatch" }, 409);
        }
        if (!latestLink) {
          return c.json({ error: "document_link_missing" }, 409);
        }
        if (latestTask) {
          return c.json({
            document: attachAuthor(latestDoc),
            task: latestTask.task,
            link: latestLink,
            list_version: latestTask.listVersion,
          });
        }
      }
      return c.json(
        { error: "revision_conflict", current_revision: latestTask?.task.revision },
        409,
      );
    }

    const listVersion =
      versionSelectIndex !== null
        ? ((results[versionSelectIndex]?.results[0] as VersionRow | undefined)?.version ?? 0)
        : null;

    const document: DocumentWithAuthor = attachAuthor({
      id: documentId,
      project_id: projectId,
      doc_kind: docKind,
      title,
      content_md: contentMd,
      author_type: "user",
      author_member_id: null,
      author_model_snapshot: null,
      author_effort_snapshot: null,
      doc_status: "draft",
      base_document_id: null,
      base_document_revision: null,
      is_pinned_context: 0,
      revision: 1,
      created_at: nowIso,
      updated_at: nowIso,
      author_member_name: null,
    });

    const link: TaskDocumentLinkRow = {
      task_id: taskId,
      document_id: documentId,
      link_type: "manual",
      created_by_type: "user",
      created_at: nowIso,
    };

    return c.json({ document, task: updatedTask, link, list_version: listVersion }, 201);
  });
}
