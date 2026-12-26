import { extractDocumentSummary, TASK_STATUSES } from "@ai-chat-app/shared";
import type { JobRow } from "../jobs/shared";
import { listRecallCandidates } from "../lessons/recall";
import type {
  AuxiliaryContext,
  AuxiliaryCrossReferenceProject,
  AuxiliaryPinnedDocument,
  AuxiliaryRootMessage,
  ConversationRow,
} from "./types";

export type LessonClaimAudit = {
  project_id: string;
  auto: Array<{ id: string; revision: number }>;
  auto_overflow: Array<{ id: string; revision: number }>;
};

export type AuxiliaryContextResult =
  | { kind: "ok"; context: AuxiliaryContext | null; lessonClaimAudit?: LessonClaimAudit }
  | { kind: "missing_required"; reason: string };

type ActiveProjectRow = {
  id: string;
  name: string;
  description: string;
};

type PackTaskRow = {
  id: string;
  project_id: string;
  title: string;
  status: string;
  owner_type: string;
};

type PackDocRow = {
  id: string;
  project_id: string;
  title: string;
  content_md: string;
  updated_at: string;
};

/**
 * 起源メッセージの structured_actions_json から cross_reference_project_id を取り出す。
 */
export function parseCrossReferenceProjectId(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const value = (parsed as Record<string, unknown>).cross_reference_project_id;
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  } catch {
    return null;
  }
}

function buildCrossReferencePack(
  projects: readonly ActiveProjectRow[],
  tasks: readonly PackTaskRow[],
  docs: readonly PackDocRow[],
): AuxiliaryCrossReferenceProject[] {
  const tasksByProject = new Map<string, PackTaskRow[]>();
  for (const task of tasks) {
    const list = tasksByProject.get(task.project_id);
    if (list) list.push(task);
    else tasksByProject.set(task.project_id, [task]);
  }

  const docsByProject = new Map<string, PackDocRow[]>();
  for (const doc of docs) {
    const list = docsByProject.get(doc.project_id);
    if (list) list.push(doc);
    else docsByProject.set(doc.project_id, [doc]);
  }

  return projects.map((project) => {
    const projTasks = tasksByProject.get(project.id) ?? [];
    const countsByStatus: Record<string, number> = {};
    for (const status of TASK_STATUSES) {
      countsByStatus[status] = 0;
    }
    for (const task of projTasks) {
      countsByStatus[task.status] = (countsByStatus[task.status] ?? 0) + 1;
    }

    const projDocs = docsByProject.get(project.id) ?? [];
    return {
      project: {
        id: project.id,
        name: project.name,
        description: project.description,
      },
      tasks: {
        counts_by_status: countsByStatus,
        items: projTasks.map(({ id, title, status, owner_type }) => ({
          id,
          title,
          status,
          owner_type,
        })),
      },
      documents: projDocs.map((doc) => {
        const summary = extractDocumentSummary(doc.content_md);
        return {
          id: doc.id,
          title: doc.title,
          updated_at: doc.updated_at,
          ...(summary !== null ? { summary } : {}),
        };
      }),
    };
  });
}

function buildCrossRefStatements(
  db: D1Database,
  filterProjectId: string | null,
): [D1PreparedStatement, D1PreparedStatement, D1PreparedStatement] {
  if (filterProjectId !== null) {
    return [
      db
        .prepare(
          `SELECT id, name, description FROM projects
           WHERE status = 'active' AND id = ?
           ORDER BY sort_order ASC, id ASC`,
        )
        .bind(filterProjectId),
      db
        .prepare(
          `SELECT id, project_id, title, status, owner_type FROM tasks
           WHERE project_id IN (SELECT id FROM projects WHERE status = 'active' AND id = ?)
           ORDER BY updated_at DESC, id ASC`,
        )
        .bind(filterProjectId),
      db
        .prepare(
          `SELECT id, project_id, title, content_md, updated_at FROM documents
           WHERE doc_status = 'canonical'
             AND project_id IN (SELECT id FROM projects WHERE status = 'active' AND id = ?)
           ORDER BY updated_at DESC, id ASC`,
        )
        .bind(filterProjectId),
    ];
  }

  return [
    db.prepare(
      `SELECT id, name, description FROM projects
       WHERE status = 'active'
       ORDER BY sort_order ASC, id ASC`,
    ),
    db.prepare(
      `SELECT id, project_id, title, status, owner_type FROM tasks
       WHERE project_id IN (SELECT id FROM projects WHERE status = 'active')
       ORDER BY updated_at DESC, id ASC`,
    ),
    db.prepare(
      `SELECT id, project_id, title, content_md, updated_at FROM documents
       WHERE doc_status = 'canonical'
         AND project_id IN (SELECT id FROM projects WHERE status = 'active')
       ORDER BY updated_at DESC, id ASC`,
    ),
  ];
}

function buildProjectAutoRefStatements(
  db: D1Database,
  projectId: string,
  memberId: string,
): [D1PreparedStatement, D1PreparedStatement] {
  return [
    db
      .prepare(
        `SELECT 1 AS assigned FROM project_members
         WHERE project_id = ? AND member_id = ? AND is_active = 1
         LIMIT 1`,
      )
      .bind(projectId, memberId),
    db
      .prepare(
        `SELECT id, title, content_md, updated_at FROM documents
         WHERE project_id = ? AND doc_status = 'canonical' AND is_pinned_context = 1
         ORDER BY updated_at DESC, id ASC`,
      )
      .bind(projectId),
  ];
}

const LESSONS_CONTEXT_MAX_BYTES = 32768;

function recallConditions(raw: string | null): {
  apply_target: string | null;
  apply_stage: string | null;
  operation_kind: string | null;
} {
  let fields: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        fields = parsed as Record<string, unknown>;
      }
    } catch {
      // Invalid origin actions can never supply auto-selection conditions.
    }
  }
  const read = (key: string): string | null => {
    const value = fields[key];
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.toLowerCase() !== "unknown" ? trimmed : null;
  };
  return {
    apply_target: read("recall_apply_target"),
    apply_stage: read("recall_apply_stage"),
    operation_kind: read("recall_operation_kind"),
  };
}

/**
 * Add only the authorized project lesson block. The audit metadata is not
 * part of AuxiliaryContext (the wire response); it carries only IDs/versions.
 */
async function withProjectLessons(
  db: D1Database,
  job: JobRow,
  projectId: string,
  rawOriginActions: string | null,
  context: AuxiliaryContext | null,
): Promise<AuxiliaryContextResult> {
  const candidates = await listRecallCandidates(db, {
    project_id: projectId,
    member_id: job.target_member_id,
    ...recallConditions(rawOriginActions),
  });
  if (!candidates.eligible) return { kind: "ok", context };

  if (
    candidates.index.length === 0 &&
    candidates.auto.length === 0 &&
    candidates.auto_overflow.length === 0
  ) {
    return { kind: "ok", context };
  }

  // Do not serve a body/record a selection against a different index revision.
  // These are integrity failures, not successful empty reads.
  const indexed = new Map(candidates.index.map((entry) => [entry.id, entry.revision]));
  const tracked = [...candidates.auto, ...candidates.auto_overflow];
  if (
    indexed.size !== candidates.index.length ||
    candidates.auto.length > 3 ||
    new Set(tracked.map((entry) => entry.id)).size !== tracked.length ||
    tracked.some((entry) => indexed.get(entry.id) !== entry.revision) ||
    candidates.auto.some(
      (entry) =>
        entry.scope_type !== "project" ||
        entry.scope_id !== projectId ||
        entry.status !== "approved" ||
        entry.is_active !== 1,
    )
  ) {
    throw new Error("lesson_recall_inconsistent");
  }

  const lessons: NonNullable<AuxiliaryContext["lessons"]> = {
    index: candidates.index.map(
      ({ id, revision, title, category, index_topic, index_summary }) => ({
        id,
        revision,
        title,
        category,
        topic: index_topic,
        summary: index_summary,
      }),
    ),
    auto: candidates.auto.map(({ id, revision, title, content_md }) => ({
      id,
      revision,
      title,
      content_md,
    })),
  };
  if (new TextEncoder().encode(JSON.stringify(lessons)).byteLength > LESSONS_CONTEXT_MAX_BYTES) {
    return { kind: "missing_required", reason: "lessons_context_too_large" };
  }
  return {
    kind: "ok",
    context: { ...(context ?? {}), lessons },
    lessonClaimAudit: {
      project_id: projectId,
      auto: candidates.auto.map(({ id, revision }) => ({ id, revision })),
      auto_overflow: candidates.auto_overflow.map(({ id, revision }) => ({ id, revision })),
    },
  };
}

/**
 * New lesson reads require unambiguous project membership of both the
 * conversation and its originating message; legacy auxiliary fields are unchanged.
 */
function lessonProjectMatches(
  job: JobRow,
  conversation: Pick<ConversationRow, "id" | "project_id">,
  origin: { conversation_id: string; project_id: string | null },
  projectId: string,
): boolean {
  return (
    projectId === conversation.project_id &&
    (job.project_id === null || job.project_id === projectId) &&
    origin.conversation_id === conversation.id &&
    origin.project_id === projectId
  );
}

/**
 * claim 時点で会話の scope_type に応じた補助コンテキストを二段階の読み取りバッチ
 * （1段目: 会話・起源メッセージ、2段目: スコープ別の補助データ）で組み立てる。
 * - DB 読み取り例外はそのまま上位へ伝播し、claim を確定させない（再試行対象に残す）。
 * - 必須データの欠落（会話・起源メッセージ欠落、thread の分岐元欠落、
 *   絞り込み指定プロジェクトの不在・非 active 等）は
 *   `{ kind: "missing_required", reason }` を返す。
 * - 補助コンテキストが空の場合は `{ kind: "ok", context: null }` を返す。
 */
export async function assembleAuxiliaryContext(
  db: D1Database,
  job: JobRow,
): Promise<AuxiliaryContextResult> {
  const [convRes, originRes] = await db.batch([
    db
      .prepare(
        `SELECT id, scope_type, project_id, parent_conversation_id, root_message_id
         FROM conversations WHERE id = ?`,
      )
      .bind(job.conversation_id),
    db
      .prepare(
        "SELECT structured_actions_json, conversation_id, project_id FROM messages WHERE id = ?",
      )
      .bind(job.message_id),
  ]);

  const conversation = (convRes?.results[0] ?? null) as Pick<
    ConversationRow,
    "id" | "scope_type" | "project_id" | "parent_conversation_id" | "root_message_id"
  > | null;
  if (!conversation) {
    return { kind: "missing_required", reason: "conversation_not_found" };
  }

  const originRow = (originRes?.results[0] ?? null) as {
    structured_actions_json: string | null;
    conversation_id: string;
    project_id: string | null;
  } | null;
  if (!originRow) {
    return { kind: "missing_required", reason: "origin_message_not_found" };
  }
  const crossRefProjectId = parseCrossReferenceProjectId(originRow.structured_actions_json);

  if (conversation.scope_type === "project_stream") {
    const projectId = job.project_id ?? conversation.project_id;
    if (!projectId) {
      return { kind: "missing_required", reason: "project_stream_missing_project_id" };
    }
    const [assignRes, docsRes] = await db.batch(
      buildProjectAutoRefStatements(db, projectId, job.target_member_id),
    );
    const isAssigned = (assignRes?.results.length ?? 0) > 0;
    const docs = isAssigned ? ((docsRes?.results ?? []) as AuxiliaryPinnedDocument[]) : [];
    const context: AuxiliaryContext | null = docs.length === 0 ? null : { project_documents: docs };
    if (!isAssigned || !lessonProjectMatches(job, conversation, originRow, projectId)) {
      return { kind: "ok", context };
    }
    return withProjectLessons(db, job, projectId, originRow.structured_actions_json, context);
  }

  if (conversation.scope_type === "main") {
    const [projRes, tasksRes, docsRes] = await db.batch(
      buildCrossRefStatements(db, crossRefProjectId),
    );
    const projects = (projRes?.results ?? []) as ActiveProjectRow[];
    if (crossRefProjectId !== null && projects.length === 0) {
      return { kind: "missing_required", reason: "cross_reference_project_not_active" };
    }
    if (projects.length === 0) {
      return { kind: "ok", context: null };
    }
    const pack = buildCrossReferencePack(
      projects,
      (tasksRes?.results ?? []) as PackTaskRow[],
      (docsRes?.results ?? []) as PackDocRow[],
    );
    return { kind: "ok", context: { cross_reference_pack: pack } };
  }

  if (conversation.scope_type !== "thread") {
    return { kind: "ok", context: null };
  }

  // scope_type === 'thread'
  if (!conversation.root_message_id) {
    return { kind: "missing_required", reason: "thread_root_message_id_missing" };
  }

  const rootMsgStmt = db
    .prepare(
      `SELECT id, sender_type, sender_member_id, content_md
       FROM messages WHERE id = ?`,
    )
    .bind(conversation.root_message_id);

  if (conversation.project_id !== null) {
    const [rootRes, assignRes, docsRes] = await db.batch([
      rootMsgStmt,
      ...buildProjectAutoRefStatements(db, conversation.project_id, job.target_member_id),
    ]);
    const rootMsg = (rootRes?.results[0] ?? null) as AuxiliaryRootMessage | null;
    if (!rootMsg) {
      return { kind: "missing_required", reason: "thread_root_message_not_found" };
    }
    const isAssigned = (assignRes?.results.length ?? 0) > 0;
    const docs = isAssigned ? ((docsRes?.results ?? []) as AuxiliaryPinnedDocument[]) : [];
    const context: AuxiliaryContext = {
      root_message: rootMsg,
      ...(docs.length > 0 ? { project_documents: docs } : {}),
    };
    if (
      !isAssigned ||
      !lessonProjectMatches(job, conversation, originRow, conversation.project_id)
    ) {
      return { kind: "ok", context };
    }
    return withProjectLessons(
      db,
      job,
      conversation.project_id,
      originRow.structured_actions_json,
      context,
    );
  }

  // thread under main
  const [rootRes, projRes, tasksRes, docsRes] = await db.batch([
    rootMsgStmt,
    ...buildCrossRefStatements(db, crossRefProjectId),
  ]);
  const rootMsg = (rootRes?.results[0] ?? null) as AuxiliaryRootMessage | null;
  if (!rootMsg) {
    return { kind: "missing_required", reason: "thread_root_message_not_found" };
  }
  const projects = (projRes?.results ?? []) as ActiveProjectRow[];
  if (crossRefProjectId !== null && projects.length === 0) {
    return { kind: "missing_required", reason: "cross_reference_project_not_active" };
  }
  const pack =
    projects.length > 0
      ? buildCrossReferencePack(
          projects,
          (tasksRes?.results ?? []) as PackTaskRow[],
          (docsRes?.results ?? []) as PackDocRow[],
        )
      : [];
  const context: AuxiliaryContext = {
    root_message: rootMsg,
    ...(pack.length > 0 ? { cross_reference_pack: pack } : {}),
  };
  return { kind: "ok", context };
}
