import {
  defaultWebCryptoSha256Hex,
  extractDocumentSummary,
  SUMMARY_ALGO_VERSION,
  TASK_STATUSES,
} from "@ai-chat-app/shared";
import type { JobRow } from "../jobs/shared";
import { listRecallCandidates } from "../lessons/recall";
import type {
  AuxiliaryContext,
  AuxiliaryCrossReferenceProject,
  AuxiliaryPinnedDocument,
  AuxiliaryRootMessage,
  ConversationRow,
  LegacyAuxiliaryPinnedDocument,
  PinnedDocumentSnapshot,
} from "./types";

export type LessonClaimAudit = {
  project_id: string;
  auto: Array<{ id: string; revision: number }>;
  auto_overflow: Array<{ id: string; revision: number }>;
};

export type AuxiliaryContextResult =
  | {
      kind: "ok";
      context: AuxiliaryContext | null;
      lessonClaimAudit?: LessonClaimAudit;
      pinned_snapshot?: PinnedDocumentSnapshot[];
      /** Private candidate-local CAS statements, never part of the wire context. */
      deferredSummaryRepairs?: D1PreparedStatement[];
    }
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

const CROSSREF_DOCS_PER_PROJECT_MAX = 100;
const CROSSREF_TASKS_PER_PROJECT_MAX = 200;

type StatusCount = { project_id: string; status: string; n: number };
type DocumentCount = { project_id: string; n: number };

function crossRefTotals(statusResult?: D1Result, docResult?: D1Result) {
  if (!statusResult || !docResult) throw new Error("missing_cross_reference_totals");
  const statusCounts = statusResult.results as StatusCount[];
  const docCounts = docResult.results as DocumentCount[];
  const tasks = new Map<string, { total: number; counts: Record<string, number> }>();
  for (const { project_id, status, n } of statusCounts) {
    const entry = tasks.get(project_id) ?? {
      total: 0,
      counts: Object.create(null) as Record<string, number>,
    };
    entry.total += n;
    entry.counts[status] = n;
    tasks.set(project_id, entry);
  }
  return {
    tasks,
    documents: new Map(docCounts.map(({ project_id, n }) => [project_id, n] as const)),
  };
}

type DocMetadata = Omit<PackDocRow, "content_md"> & {
  revision: number;
  summary_cache: string | null;
  summary_source_sha256: string | null;
  content_sha256: string | null;
  summary_algo_version: number | null;
};
type ResolvedDoc = Omit<PackDocRow, "content_md"> & { resolvedSummary: string | null };

export const SUMMARY_WRITEBACK_MAX_PER_ASSEMBLE = 50;

const S5_METADATA =
  "id, project_id, title, updated_at, revision, summary_cache, summary_source_sha256, summary_algo_version, content_sha256";

async function prepareSummaryWriteback(
  db: D1Database,
  id: string,
  revision: number,
  body: string,
  summary: string | null,
): Promise<D1PreparedStatement> {
  const hash = await defaultWebCryptoSha256Hex(body);
  return db
    .prepare(
      `UPDATE documents SET summary_cache = ?, summary_source_sha256 = ?, summary_algo_version = ?,
     content_sha256 = ? WHERE id = ? AND revision = ? AND content_md = ?`,
    )
    .bind(summary, hash, SUMMARY_ALGO_VERSION, hash, id, revision, body);
}

// Stand-alone CAS API retained for its existing callers; assembly only prepares statements.
export async function writeBackDocumentSummary(
  db: D1Database,
  id: string,
  revision: number,
  body: string,
  summary: string | null,
): Promise<number> {
  try {
    const stmt = await prepareSummaryWriteback(db, id, revision, body, summary);
    const result = await stmt.run();
    return result.meta.changes;
  } catch {
    // The summary in the pack remains useful even when best-effort cache maintenance fails.
    return 0;
  }
}

export async function resolveCrossRefSummaries(db: D1Database, metadata: readonly DocMetadata[]) {
  const valid = (m: DocMetadata) =>
    m.summary_source_sha256 !== null &&
    m.summary_source_sha256 === m.content_sha256 &&
    m.summary_algo_version === SUMMARY_ALGO_VERSION;
  const misses = metadata.filter((m) => !valid(m));
  type Body = { id: string; project_id: string; revision: number; content_md: string };
  const rows = new Map<string, Body>();
  // Keep each fallback SELECT within D1's bound variable limit.
  for (let i = 0; i < misses.length; i += 80) {
    const chunk = misses.slice(i, i + 80);
    const bodies = await db
      .prepare(
        `SELECT id, project_id, revision, content_md FROM documents
       WHERE doc_status = 'canonical' AND project_id IN (SELECT id FROM projects WHERE status = 'active')
       AND id IN (${chunk.map(() => "?").join(",")})`,
      )
      .bind(...chunk.map((m) => m.id))
      .all<Body>();
    for (const body of bodies.results) rows.set(body.id, body);
  }
  const docs: ResolvedDoc[] = [];
  const selectedByProject = new Map<string, number>();
  const excludedByProject = new Map<string, number>();
  const repairs: D1PreparedStatement[] = [];
  let repairAttempts = 0;
  let excluded = 0;
  for (const m of metadata) {
    selectedByProject.set(m.project_id, (selectedByProject.get(m.project_id) ?? 0) + 1);
    let summary = m.summary_cache;
    if (!valid(m)) {
      const body = rows.get(m.id);
      if (!body || body.revision !== m.revision || body.project_id !== m.project_id) {
        excludedByProject.set(m.project_id, (excludedByProject.get(m.project_id) ?? 0) + 1);
        excluded++;
        continue;
      }
      summary = extractDocumentSummary(body.content_md);
      if (repairAttempts < SUMMARY_WRITEBACK_MAX_PER_ASSEMBLE) {
        repairAttempts++;
        try {
          repairs.push(
            await prepareSummaryWriteback(db, m.id, m.revision, body.content_md, summary),
          );
        } catch {
          // Hash/prepare/bind failures must not suppress the computed summary.
        }
      }
    }
    docs.push({
      id: m.id,
      project_id: m.project_id,
      title: m.title,
      updated_at: m.updated_at,
      resolvedSummary: summary,
    });
  }
  return { docs, excluded, selectedByProject, excludedByProject, repairs };
}

type CrossRefAssembly = {
  pack: NonNullable<AuxiliaryContext["cross_reference_pack"]>;
  deferredSummaryRepairs?: D1PreparedStatement[];
};
async function assembleCrossRefPack(
  db: D1Database,
  projects: ActiveProjectRow[],
  tasks: PackTaskRow[],
  input: unknown[],
  totals?: ReturnType<typeof crossRefTotals>,
): Promise<CrossRefAssembly> {
  if (!totals) return { pack: buildCrossReferencePack(projects, tasks, input as PackDocRow[]) };
  const resolved = await resolveCrossRefSummaries(db, input as DocMetadata[]);
  const { docs, excluded } = resolved;
  const items = buildCrossReferencePack(projects, tasks, docs, {
    ...totals,
    selectedByProject: resolved.selectedByProject,
    excludedByProject: resolved.excludedByProject,
  });
  // Named properties of arrays are lost by JSON.stringify. Use a gated envelope only for a partial pack.
  return {
    pack: excluded
      ? { projects: items, documents_incomplete: true, documents_excluded_count: excluded }
      : items,
    ...(resolved.repairs.length ? { deferredSummaryRepairs: resolved.repairs } : {}),
  };
}

function buildCrossReferencePack(
  projects: readonly ActiveProjectRow[],
  tasks: readonly PackTaskRow[],
  docs: readonly (PackDocRow | ResolvedDoc)[],
  totals?: ReturnType<typeof crossRefTotals> & {
    selectedByProject: ReadonlyMap<string, number>;
    excludedByProject: ReadonlyMap<string, number>;
  },
): AuxiliaryCrossReferenceProject[] {
  const tasksByProject = new Map<string, PackTaskRow[]>();
  for (const task of tasks) {
    const list = tasksByProject.get(task.project_id);
    if (list) list.push(task);
    else tasksByProject.set(task.project_id, [task]);
  }

  const docsByProject = new Map<string, (PackDocRow | ResolvedDoc)[]>();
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
    const taskCounts = totals?.tasks.get(project.id);
    const tasksTotal = taskCounts?.total ?? 0;
    const documentsTotal = totals?.documents.get(project.id) ?? 0;
    const selectedCount = totals?.selectedByProject.get(project.id) ?? 0;
    const excludedCount = totals?.excludedByProject.get(project.id) ?? 0;
    if (!totals) {
      for (const task of projTasks) {
        countsByStatus[task.status] = (countsByStatus[task.status] ?? 0) + 1;
      }
    }

    const projDocs = docsByProject.get(project.id) ?? [];
    return {
      project: {
        id: project.id,
        name: project.name,
        description: project.description,
      },
      tasks: {
        counts_by_status: totals ? { ...countsByStatus, ...taskCounts?.counts } : countsByStatus,
        items: projTasks.map(({ id, title, status, owner_type }) => ({
          id,
          title,
          status,
          owner_type,
        })),
      },
      ...(totals && {
        tasks_total: tasksTotal,
        documents_total: documentsTotal,
        ...(tasksTotal > projTasks.length && { tasks_truncated: true as const }),
        ...(documentsTotal > selectedCount && { documents_truncated: true as const }),
        ...(excludedCount > 0 && { documents_excluded_count: excludedCount }),
      }),
      documents: projDocs.map((doc) => {
        const summary =
          "resolvedSummary" in doc ? doc.resolvedSummary : extractDocumentSummary(doc.content_md);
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

function buildCappedCrossRefStatements(db: D1Database, filterProjectId: string | null) {
  const active =
    "FROM projects WHERE status = 'active'" + (filterProjectId === null ? "" : " AND id = ?");
  const members = `project_id IN (SELECT id ${active})`;
  const prepare = (sql: string, ...args: number[]) => {
    const stmt = db.prepare(sql);
    const bindings = filterProjectId === null ? args : [filterProjectId, ...args];
    return bindings.length ? stmt.bind(...bindings) : stmt;
  };
  return [
    prepare(`SELECT id, name, description ${active} ORDER BY sort_order ASC, id ASC`),
    prepare(
      `SELECT id, project_id, title, status, owner_type FROM (
      SELECT id, project_id, title, status, owner_type, updated_at,
             ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY updated_at DESC, id ASC) AS rn
      FROM tasks WHERE ${members}
    ) WHERE rn <= ? ORDER BY project_id, updated_at DESC, id ASC`,
      CROSSREF_TASKS_PER_PROJECT_MAX,
    ),
    prepare(
      `SELECT d.id, ranked.project_id, d.title, d.updated_at, d.revision, d.summary_cache, d.summary_source_sha256, d.summary_algo_version, d.content_sha256 FROM (
      SELECT id, project_id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY updated_at DESC, id ASC) AS rn
      FROM documents WHERE doc_status = 'canonical' AND ${members}
    ) AS ranked JOIN documents AS d ON d.id = ranked.id AND d.project_id = ranked.project_id
    WHERE ranked.rn <= ? ORDER BY ranked.project_id, d.updated_at DESC, d.id ASC`,
      CROSSREF_DOCS_PER_PROJECT_MAX,
    ),
    prepare(
      `SELECT project_id, status, COUNT(*) AS n FROM tasks WHERE ${members} GROUP BY project_id, status`,
    ),
    prepare(`SELECT project_id, COUNT(*) AS n FROM documents
      WHERE doc_status = 'canonical' AND ${members} GROUP BY project_id`),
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
        `SELECT id, title, content_md, updated_at, revision FROM documents
         WHERE project_id = ? AND doc_status = 'canonical' AND is_pinned_context = 1
         ORDER BY updated_at DESC, id ASC`,
      )
      .bind(projectId),
  ];
}

const PINNED_DOC_FULL_MAX_BYTES = 32768;
const PINNED_DOCS_FULL_TOTAL_MAX_BYTES = 49152;
const PINNED_DOCS_ARRAY_MAX_BYTES = 65536;

type PinnedRow = LegacyAuxiliaryPinnedDocument & PinnedDocumentSnapshot;
type PinnedFields = Pick<AuxiliaryContext, "project_documents" | "project_documents_omitted">;
const utf8 = new TextEncoder();

function asSummary(doc: PinnedRow, content_bytes: number): AuxiliaryPinnedDocument {
  const { id, title, revision, updated_at, content_md } = doc;
  return {
    id,
    title,
    content_mode: "summary",
    summary: extractDocumentSummary(content_md),
    revision,
    content_bytes,
    updated_at,
  };
}

function jsonBytes(entry: AuxiliaryPinnedDocument): number {
  return utf8.encode(JSON.stringify(entry)).byteLength;
}

// Input is the assigned member's canonical pinned rows, newest first (id ASC breaks ties).
function pinnedFields(rows: readonly PinnedRow[], capped: boolean): PinnedFields {
  if (!rows.length) return {};
  if (!capped) {
    return {
      project_documents: rows.map(({ id, title, content_md, updated_at }) => ({
        id,
        title,
        content_md,
        updated_at,
      })),
    };
  }

  let fullBytes = 0;
  const docs = rows.map((row): AuxiliaryPinnedDocument => {
    const { id, title, content_md, revision, updated_at } = row;
    const content_bytes = utf8.encode(content_md).byteLength;
    if (
      content_bytes > PINNED_DOC_FULL_MAX_BYTES ||
      fullBytes + content_bytes > PINNED_DOCS_FULL_TOTAL_MAX_BYTES
    ) {
      return asSummary(row, content_bytes);
    }
    fullBytes += content_bytes;
    return { id, title, content_mode: "full", content_md, revision, content_bytes, updated_at };
  });

  // Exact compact JSON size: each encoded entry, one comma per gap and two brackets.
  // Updating size by the changed entries avoids reserializing an entire array per pass.
  const sizes = docs.map(jsonBytes);
  let bytes = sizes.reduce((sum, n) => sum + n, 2 + docs.length - 1);
  for (let i = docs.length - 1; i >= 0 && bytes > PINNED_DOCS_ARRAY_MAX_BYTES; --i) {
    const doc = docs[i];
    const oldSize = sizes[i];
    if (doc?.content_mode !== "full" || oldSize === undefined) continue;
    // A full entry itself carries the complete source body.
    const summary = asSummary(doc, doc.content_bytes);
    const newSize = jsonBytes(summary);
    bytes += newSize - oldSize;
    sizes[i] = newSize;
    docs[i] = summary;
  }

  const omitted: NonNullable<PinnedFields["project_documents_omitted"]> = [];
  while (bytes > PINNED_DOCS_ARRAY_MAX_BYTES) {
    const removed = docs.pop();
    const size = sizes.pop();
    if (removed === undefined || size === undefined) break;
    bytes -= size + (docs.length ? 1 : 0);
    const { id, title, revision, content_bytes } = removed;
    omitted.push({ id, title, revision, content_bytes });
  }
  return {
    project_documents: docs,
    ...(omitted.length ? { project_documents_omitted: omitted.reverse() } : {}),
  };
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
  gates = { pinnedCaps: false, crossrefV2: false, contextFetch: false },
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
    const rows = isAssigned ? ((docsRes?.results ?? []) as PinnedRow[]) : [];
    const metadata = rows.length
      ? { pinned_snapshot: rows.map(({ id, revision }) => ({ id, revision })) }
      : {};
    const context: AuxiliaryContext | null =
      rows.length === 0 ? null : pinnedFields(rows, gates.pinnedCaps);
    if (!isAssigned || !lessonProjectMatches(job, conversation, originRow, projectId)) {
      return { kind: "ok", context, ...metadata };
    }
    const result = await withProjectLessons(
      db,
      job,
      projectId,
      originRow.structured_actions_json,
      context,
    );
    return result.kind === "ok" ? { ...result, ...metadata } : result;
  }

  if (conversation.scope_type === "main") {
    const [projRes, tasksRes, docsRes, statusCounts, docCounts] = await db.batch(
      gates.crossrefV2
        ? buildCappedCrossRefStatements(db, crossRefProjectId)
        : buildCrossRefStatements(db, crossRefProjectId),
    );
    const projects = (projRes?.results ?? []) as ActiveProjectRow[];
    if (crossRefProjectId !== null && projects.length === 0) {
      return { kind: "missing_required", reason: "cross_reference_project_not_active" };
    }
    if (projects.length === 0) {
      return { kind: "ok", context: null };
    }
    const { pack, ...maintenance } = await assembleCrossRefPack(
      db,
      projects,
      (tasksRes?.results ?? []) as PackTaskRow[],
      docsRes?.results ?? [],
      gates.crossrefV2 ? crossRefTotals(statusCounts, docCounts) : undefined,
    );
    return { kind: "ok", context: { cross_reference_pack: pack }, ...maintenance };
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
    const rows = isAssigned ? ((docsRes?.results ?? []) as PinnedRow[]) : [];
    const metadata = rows.length
      ? { pinned_snapshot: rows.map(({ id, revision }) => ({ id, revision })) }
      : {};
    const context: AuxiliaryContext = {
      root_message: rootMsg,
      ...pinnedFields(rows, gates.pinnedCaps),
    };
    if (
      !isAssigned ||
      !lessonProjectMatches(job, conversation, originRow, conversation.project_id)
    ) {
      return { kind: "ok", context, ...metadata };
    }
    const result = await withProjectLessons(
      db,
      job,
      conversation.project_id,
      originRow.structured_actions_json,
      context,
    );
    return result.kind === "ok" ? { ...result, ...metadata } : result;
  }

  // thread under main
  const [rootRes, projRes, tasksRes, docsRes, statusCounts, docCounts] = await db.batch([
    rootMsgStmt,
    ...(gates.crossrefV2
      ? buildCappedCrossRefStatements(db, crossRefProjectId)
      : buildCrossRefStatements(db, crossRefProjectId)),
  ]);
  const rootMsg = (rootRes?.results[0] ?? null) as AuxiliaryRootMessage | null;
  if (!rootMsg) {
    return { kind: "missing_required", reason: "thread_root_message_not_found" };
  }
  const projects = (projRes?.results ?? []) as ActiveProjectRow[];
  if (crossRefProjectId !== null && projects.length === 0) {
    return { kind: "missing_required", reason: "cross_reference_project_not_active" };
  }
  const { pack, ...maintenance } =
    projects.length > 0
      ? await assembleCrossRefPack(
          db,
          projects,
          (tasksRes?.results ?? []) as PackTaskRow[],
          docsRes?.results ?? [],
          gates.crossrefV2 ? crossRefTotals(statusCounts, docCounts) : undefined,
        )
      : ({ pack: [] } satisfies CrossRefAssembly);
  const context: AuxiliaryContext = {
    root_message: rootMsg,
    ...(projects.length > 0 ? { cross_reference_pack: pack } : {}),
  };
  return { kind: "ok", context, ...maintenance };
}
