import {
  resolveEffectiveSettings,
  type SettingsModel,
  type SettingsProvider,
} from "../settings/resolve";
import {
  afterCandidateKey,
  availableCandidate,
  candidateJobs,
  candidateStartKey,
} from "./candidate-scope";
import { decodeIndexCursor, encodeIndexCursor, type IndexCursor, newIndexCursor } from "./cursor";
import { toolError } from "./errors";
import { type C, q } from "./read-common";
import { buildConversationScope, placeholders, type ReadableProject } from "./scope";
import { buildSnapshot, fingerprintOf } from "./snapshot";
import { isToolResultWithinLimit } from "./tool-wire";
import type { McpEnvelope, McpPrincipal, McpToolResult } from "./types";

/**
 * 道具3：目次を引く `get_index`（設計案 §7）。
 *
 * 目次は本文の代替ではない。対象ごとの目次項目には本文を含めず、
 * 種別ごとに定められた項目と版だけを載せる。D1 には全体を貫く単一の版番号がないため、
 * 目次自体を「全体の固定スナップショット」とは呼ばず、固定性は項目ごとの版で担保する。
 */

export const INDEX_OBJECT_TYPES = [
  "project",
  "conversation",
  "document",
  "member_settings",
  "task",
  "candidate",
] as const;

export type IndexObjectType = (typeof INDEX_OBJECT_TYPES)[number];

/** §6.6 の上限。 */
export const INDEX_LIMIT_DEFAULT = 50;
export const INDEX_LIMIT_MAX = 100;

type IndexItem = {
  type: IndexObjectType;
  id: string;
  version: string;
} & Record<string, unknown>;

type IndexEntry = {
  item: IndexItem;
  /** ページ分割のための並び替えキー（種別ごとに定義する）。 */
  sortKey: string;
};

type AfterKey = { sort: string; id: string };

export type GetIndexArgs = {
  project_id: string | null;
  object_types: IndexObjectType[];
  limit: number;
  cursor: IndexCursor | null;
};

export type GetIndexData = {
  scope: {
    projects: { id: string; name: string }[];
    include_main: boolean;
  };
  items: IndexItem[];
  /** Included only when the candidate kind is requested (default: all kinds). */
  candidate?: {
    count: number;
    reference: { tool: "list_candidates"; arguments: { project_id?: string } };
  };
};

const isObjectType = (value: string): value is IndexObjectType =>
  (INDEX_OBJECT_TYPES as readonly string[]).includes(value);

/**
 * 引数の形だけを検証する（§7.2）。
 * `member_id` は引数として受け取らない。範囲の判定は引数ではなく主体から行う。
 */
export function parseGetIndexArgs(raw: unknown): GetIndexArgs | null {
  if (raw === undefined || raw === null) {
    return {
      project_id: null,
      object_types: [...INDEX_OBJECT_TYPES],
      limit: INDEX_LIMIT_DEFAULT,
      cursor: null,
    };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;

  let projectId: string | null = null;
  if (record.project_id !== undefined && record.project_id !== null) {
    if (typeof record.project_id !== "string" || record.project_id.trim().length === 0) {
      return null;
    }
    projectId = record.project_id;
  }

  let objectTypes: IndexObjectType[] = [...INDEX_OBJECT_TYPES];
  if (record.object_types !== undefined && record.object_types !== null) {
    const requested = record.object_types;
    if (
      !Array.isArray(requested) ||
      requested.length === 0 ||
      !requested.every((entry) => typeof entry === "string" && isObjectType(entry))
    ) {
      return null;
    }
    const unique = [...new Set(requested as IndexObjectType[])];
    if (unique.length !== requested.length) {
      return null;
    }
    // 並びは常に正準順に揃える（ページ分割の順序を呼び出し側の並びに依存させない）。
    objectTypes = INDEX_OBJECT_TYPES.filter((type) => unique.includes(type));
  }

  let limit = INDEX_LIMIT_DEFAULT;
  if (record.limit !== undefined && record.limit !== null) {
    if (typeof record.limit !== "number" || !Number.isInteger(record.limit)) {
      return null;
    }
    if (record.limit < 1 || record.limit > INDEX_LIMIT_MAX) {
      return null;
    }
    limit = record.limit;
  }

  let cursor: IndexCursor | null = null;
  if (record.cursor !== undefined && record.cursor !== null) {
    if (typeof record.cursor !== "string") {
      return null;
    }
    cursor = decodeIndexCursor(record.cursor);
    if (cursor === null) {
      return null;
    }
  }

  return { project_id: projectId, object_types: objectTypes, limit, cursor };
}

/**
 * カーソルの中身は信用しない（§6.6）。要求と食い違うカーソルは検証エラーにする。
 * 位置の情報だけを使い、主体・範囲・版はこの呼び出しで引き直した値を使う。
 */
function isCursorConsistent(cursor: IndexCursor, args: GetIndexArgs): boolean {
  if (cursor.project_id !== args.project_id) {
    return false;
  }
  if (cursor.object_types.length !== args.object_types.length) {
    return false;
  }
  if (!cursor.object_types.every((type, index) => type === args.object_types[index])) {
    return false;
  }
  return args.object_types.includes(cursor.object_type as IndexObjectType);
}

function afterClause(
  sortExpression: string,
  idExpression: string,
  after: AfterKey | null,
  params: (string | number)[],
): string {
  if (after === null) {
    return "";
  }
  params.push(after.sort, after.sort, after.id);
  return ` AND (${sortExpression} < ? OR (${sortExpression} = ? AND ${idExpression} > ?))`;
}

type ProjectRow = {
  id: string;
  name: string;
  description: string;
  status: string;
  updated_at: string;
};

async function selectProjectEntries(
  db: D1Database,
  projectIds: readonly string[],
  after: AfterKey | null,
  limit: number,
): Promise<IndexEntry[]> {
  if (projectIds.length === 0) {
    return [];
  }
  const params: (string | number)[] = [...projectIds];
  const where = `WHERE status = 'active' AND id IN (${placeholders(projectIds.length)})${afterClause("updated_at", "id", after, params)}`;
  const { results } = await db
    .prepare(
      `SELECT id, name, description, status, updated_at FROM projects ${where} ORDER BY updated_at DESC, id ASC LIMIT ?`,
    )
    .bind(...params, limit)
    .all<ProjectRow>();

  return results.map((row) => ({
    sortKey: row.updated_at,
    item: {
      type: "project",
      id: row.id,
      name: row.name,
      description: row.description,
      status: row.status,
      updated_at: row.updated_at,
      version: `updated_at=${row.updated_at}`,
    },
  }));
}

type ConversationRow = {
  id: string;
  project_id: string | null;
  scope_type: string;
  parent_conversation_id: string | null;
  title: string;
  last_server_seq: number;
  last_turn_seq: number;
  last_message_at: string | null;
};

async function selectConversationEntries(
  db: D1Database,
  projectIds: readonly string[],
  includeMain: boolean,
  after: AfterKey | null,
  limit: number,
): Promise<IndexEntry[]> {
  const scope = buildConversationScope(projectIds, includeMain);
  const params: (string | number)[] = [...scope.params];
  const afterSql = afterClause("COALESCE(c.last_message_at, '')", "c.id", after, params);
  const { results } = await db
    .prepare(
      `SELECT c.id AS id, c.project_id AS project_id, c.scope_type AS scope_type,
              c.parent_conversation_id AS parent_conversation_id, c.title AS title,
              c.last_server_seq AS last_server_seq, c.last_turn_seq AS last_turn_seq,
              c.last_message_at AS last_message_at
       FROM conversations c
       LEFT JOIN conversations parent ON parent.id = c.parent_conversation_id
       WHERE ${scope.sql}${afterSql}
       ORDER BY COALESCE(c.last_message_at, '') DESC, c.id ASC
       LIMIT ?`,
    )
    .bind(...params, limit)
    .all<ConversationRow>();

  return results.map((row) => ({
    sortKey: row.last_message_at ?? "",
    item: {
      type: "conversation",
      id: row.id,
      project_id: row.project_id,
      scope_type: row.scope_type,
      parent_conversation_id: row.parent_conversation_id,
      title: row.title,
      last_message_at: row.last_message_at,
      version: `last_server_seq=${row.last_server_seq};last_turn_seq=${row.last_turn_seq}`,
    },
  }));
}

type DocumentRow = {
  id: string;
  project_id: string;
  title: string;
  doc_kind: string;
  doc_status: string;
  is_pinned_context: number;
  revision: number;
  updated_at: string;
};

async function selectDocumentEntries(
  db: D1Database,
  projectIds: readonly string[],
  after: AfterKey | null,
  limit: number,
): Promise<IndexEntry[]> {
  if (projectIds.length === 0) {
    return [];
  }
  const params: (string | number)[] = [...projectIds];
  // 正本文書だけを出す。下書き・提案・議事録・アーカイブ済みは目次にも出さない（§7.4）。
  // standalone 文書（project_id IS NULL）は範囲外として扱う（§3.2）。
  const where = `WHERE d.project_id IN (${placeholders(projectIds.length)}) AND d.doc_status = 'canonical'${afterClause("d.updated_at", "d.id", after, params)}`;
  const { results } = await db
    .prepare(
      `SELECT d.id AS id, d.project_id AS project_id, d.title AS title, d.doc_kind AS doc_kind,
              d.doc_status AS doc_status, d.is_pinned_context AS is_pinned_context,
              d.revision AS revision, d.updated_at AS updated_at
       FROM documents d
       ${where}
       ORDER BY d.updated_at DESC, d.id ASC
       LIMIT ?`,
    )
    .bind(...params, limit)
    .all<DocumentRow>();

  return results.map((row) => ({
    sortKey: row.updated_at,
    item: {
      type: "document",
      id: row.id,
      project_id: row.project_id,
      title: row.title,
      doc_kind: row.doc_kind,
      doc_status: row.doc_status,
      is_pinned_context: row.is_pinned_context === 1,
      version: `revision=${row.revision};updated_at=${row.updated_at}`,
    },
  }));
}

type TaskRow = {
  id: string;
  project_id: string;
  title: string;
  status: string;
  owner_type: string;
  owner_member_id: string | null;
  scheduled_date: string | null;
  revision: number;
  updated_at: string;
};

async function selectTaskEntries(
  db: D1Database,
  projectIds: readonly string[],
  after: AfterKey | null,
  limit: number,
): Promise<IndexEntry[]> {
  if (projectIds.length === 0) {
    return [];
  }
  const params: (string | number)[] = [...projectIds];
  // tasks には削除・アーカイブの列がないため、範囲内のタスクは状態（status）を明示して返す。
  // プロジェクト未所属（project_id IS NULL）のタスクは範囲外として扱う（§3.2）。
  const where = `WHERE t.project_id IN (${placeholders(projectIds.length)})${afterClause("t.updated_at", "t.id", after, params)}`;
  const { results } = await db
    .prepare(
      `SELECT t.id AS id, t.project_id AS project_id, t.title AS title, t.status AS status,
              t.owner_type AS owner_type, t.owner_member_id AS owner_member_id,
              t.scheduled_date AS scheduled_date, t.revision AS revision, t.updated_at AS updated_at
       FROM tasks t
       ${where}
       ORDER BY t.updated_at DESC, t.id ASC
       LIMIT ?`,
    )
    .bind(...params, limit)
    .all<TaskRow>();

  return results.map((row) => ({
    sortKey: row.updated_at,
    item: {
      type: "task",
      id: row.id,
      project_id: row.project_id,
      title: row.title,
      status: row.status,
      owner_type: row.owner_type,
      owner_member_id: row.owner_member_id,
      scheduled_date: row.scheduled_date,
      version: `revision=${row.revision};updated_at=${row.updated_at}`,
    },
  }));
}

type MemberSettingsSourceRow = {
  provider_id: string;
  supports_model_selection: number;
  supports_effort_selection: number;
  supports_custom_prompt: number;
  default_model: string | null;
  default_effort: string | null;
  default_custom_prompt: string | null;
  role_prompt: string | null;
};

type ModelRow = {
  model_slug: string;
  is_default: number;
  is_enabled: number;
  allowed_efforts_json: string | null;
};

type AssignmentRow = {
  project_id: string;
  override_model: string | null;
  override_effort: string | null;
  override_custom_prompt: string | null;
  project_prompt_append: string | null;
};

async function loadMemberSettingsContext(
  db: D1Database,
  memberId: string,
): Promise<{
  provider: SettingsProvider;
  models: SettingsModel[];
  defaults: {
    default_model: string | null;
    default_effort: string | null;
    default_custom_prompt: string | null;
    role_prompt: string | null;
  };
} | null> {
  const source = await db
    .prepare(
      `SELECT p.id AS provider_id, p.supports_model_selection AS supports_model_selection,
              p.supports_effort_selection AS supports_effort_selection,
              p.supports_custom_prompt AS supports_custom_prompt,
              m.default_model AS default_model, m.default_effort AS default_effort,
              m.default_custom_prompt AS default_custom_prompt,
              r.prompt AS role_prompt
       FROM ai_members m
       JOIN ai_providers p ON p.id = m.provider_id
       LEFT JOIN roles r ON r.id = m.role_id
       WHERE m.id = ?1`,
    )
    .bind(memberId)
    .first<MemberSettingsSourceRow>();

  if (!source) {
    return null;
  }

  const { results: modelRows } = await db
    .prepare(
      `SELECT model_slug, is_default, is_enabled, allowed_efforts_json
       FROM ai_provider_models
       WHERE provider_id = ?1
       ORDER BY sort_order ASC, model_slug ASC`,
    )
    .bind(source.provider_id)
    .all<ModelRow>();

  return {
    provider: {
      id: source.provider_id,
      supports_model_selection: source.supports_model_selection === 1 ? 1 : 0,
      supports_effort_selection: source.supports_effort_selection === 1 ? 1 : 0,
      supports_custom_prompt: source.supports_custom_prompt === 1 ? 1 : 0,
    },
    models: modelRows.map((row) => ({
      model_slug: row.model_slug,
      is_default: row.is_default === 1 ? 1 : 0,
      is_enabled: row.is_enabled === 1 ? 1 : 0,
      allowed_efforts_json: row.allowed_efforts_json,
    })),
    defaults: {
      default_model: source.default_model,
      default_effort: source.default_effort,
      default_custom_prompt: source.default_custom_prompt,
      role_prompt: source.role_prompt,
    },
  };
}

/**
 * 実効メンバー設定の目次項目（§7.3）。
 * 載せるのはメンバー ID・プロジェクト ID（全体設定は null）・`config_hash` だけで、
 * 設定本文は載せない。対象は主体メンバー自身の設定に限る（他メンバーの設定は出さない）。
 */
async function selectMemberSettingsEntries(
  db: D1Database,
  principal: McpPrincipal,
  projectIds: readonly string[],
  after: AfterKey | null,
  limit: number,
): Promise<IndexEntry[]> {
  const context = await loadMemberSettingsContext(db, principal.member_id);
  if (context === null) {
    // 設定を解決できない場合は、その項目を出さずに止める（§2.8）。
    return [];
  }

  const assignments: AssignmentRow[] =
    projectIds.length === 0
      ? []
      : (
          await db
            .prepare(
              `SELECT project_id, override_model, override_effort, override_custom_prompt,
                      project_prompt_append
               FROM project_members
               WHERE member_id = ?1 AND is_active = 1
                 AND project_id IN (${placeholders(projectIds.length)})
               ORDER BY project_id ASC`,
            )
            .bind(principal.member_id, ...projectIds)
            .all<AssignmentRow>()
        ).results;

  const candidates: { projectId: string | null; assignment: AssignmentRow | null }[] = [
    { projectId: null, assignment: null },
    ...assignments.map((assignment) => ({
      projectId: assignment.project_id,
      assignment,
    })),
  ];

  const entries: IndexEntry[] = [];
  for (const candidate of candidates) {
    const effective = await resolveEffectiveSettings(
      context.provider,
      context.models,
      context.defaults,
      candidate.assignment === null
        ? null
        : {
            override_model: candidate.assignment.override_model,
            override_effort: candidate.assignment.override_effort,
            override_custom_prompt: candidate.assignment.override_custom_prompt,
            project_prompt_append: candidate.assignment.project_prompt_append,
          },
    );

    // 並びは COALESCE(project_id, '') の降順に揃える（全体設定は空文字として最後に来る）。
    const sortKey = candidate.projectId ?? "";
    entries.push({
      sortKey,
      item: {
        type: "member_settings",
        id:
          candidate.projectId === null
            ? principal.member_id
            : `${principal.member_id}:${candidate.projectId}`,
        member_id: principal.member_id,
        project_id: candidate.projectId,
        version: `config_hash=${effective.config_hash}`,
      },
    });
  }

  entries.sort((left, right) => {
    if (left.sortKey !== right.sortKey) {
      return left.sortKey < right.sortKey ? 1 : -1;
    }
    return left.item.id < right.item.id ? -1 : left.item.id > right.item.id ? 1 : 0;
  });

  const filtered =
    after === null
      ? entries
      : entries.filter(
          (entry) =>
            entry.sortKey < after.sort ||
            (entry.sortKey === after.sort && entry.item.id > after.id),
        );

  return filtered.slice(0, limit);
}

export async function runGetIndex(
  params: C & { rawArgs: unknown },
): Promise<McpToolResult<GetIndexData>> {
  const { db, principal, displayName, projects, observedAt } = params;
  const args = parseGetIndexArgs(params.rawArgs);
  if (args === null) {
    return { ok: false, error: toolError("validation_error") };
  }

  // 範囲は毎回、接続付与 ∩ 配属 ∩ プロジェクト有効から引き直した集合を使う。
  const readableIds = projects.map((project) => project.id);
  let effectiveProjectIds = readableIds;
  if (args.project_id !== null) {
    if (!readableIds.includes(args.project_id)) {
      // 範囲外と不存在は区別しない（§2.6）。
      return { ok: false, error: toolError("not_found") };
    }
    effectiveProjectIds = [args.project_id];
  }

  const cursor = args.cursor;
  if (cursor !== null && !isCursorConsistent(cursor, args)) {
    return { ok: false, error: toolError("validation_error") };
  }

  // 1 件多く取り、続きがあるかを判定する（切り捨てずに next_cursor を返す。§6.6）。
  const wanted = args.limit + 1;
  const entries: IndexEntry[] = [];
  const startIndex =
    cursor === null ? 0 : args.object_types.indexOf(cursor.object_type as IndexObjectType);

  for (let index = startIndex; index < args.object_types.length; index += 1) {
    const remaining = wanted - entries.length;
    if (remaining <= 0) {
      break;
    }
    const type = args.object_types[index];
    if (type === undefined) {
      continue;
    }
    const after: AfterKey | null =
      cursor !== null && cursor.object_type === type ? { sort: cursor.sort, id: cursor.id } : null;

    const found = await collectEntries({
      db,
      principal,
      type,
      projectIds: effectiveProjectIds,
      after,
      limit: remaining,
    });
    entries.push(...found);
  }

  let candidate: GetIndexData["candidate"];
  if (args.object_types.includes("candidate")) {
    // Match the exact pre-pagination candidate set, including eligible blocked jobs.
    // The live viewer and explicit project guard are in the same statement as COUNT.
    const row = await q(
      params,
      candidateJobs +
        ` SELECT (SELECT COUNT(*) FROM jobs WHERE ${availableCandidate} AND ${afterCandidateKey}) AS n
        FROM viewer WHERE ?6 IS NULL OR ?6 IN (SELECT id FROM permitted)`,
      args.project_id,
      ...candidateStartKey,
    ).first<{ n: number }>();
    if (!row) return { ok: false, error: toolError("not_found") };
    candidate = {
      count: row.n,
      reference: {
        tool: "list_candidates",
        arguments: args.project_id === null ? {} : { project_id: args.project_id },
      },
    };
  }
  // candidate is a scope-level count/ref, not a synthetic job or a paginated item.
  const scope = {
    projects: projects.map((project) => ({ id: project.id, name: project.name })),
    include_main: principal.include_main,
  };
  const subject = {
    member_id: principal.member_id,
    display_name: displayName,
    qualification: principal.qualification,
  };
  // One copy of the items array is a strict lower bound on the final reply size.
  // Don't repeatedly serialize/hash large rows in a page prefix that already cannot fit.
  let rawItemBytes = 2;
  let max = 0;
  const utf8 = new TextEncoder();
  for (const entry of entries.slice(0, args.limit)) {
    rawItemBytes += (max > 0 ? 1 : 0) + utf8.encode(JSON.stringify(entry.item)).byteLength;
    if (rawItemBytes > 65536) break;
    max++;
  }
  const objects = await Promise.all(
    entries.slice(0, max).map(async ({ item }) => ({
      type: item.type,
      id: item.id,
      version: item.version,
      fingerprint: await fingerprintOf(item),
    })),
  );
  // The final cursor length varies with the last row. Check actual wire sizes; a
  // monotonic binary-search assumption is not needed. At most 100 nonempty prefixes.
  const min = entries.length === 0 ? 0 : 1;
  for (let n = max; n >= min; n--) {
    const kept = entries.slice(0, n);
    const last = kept[n - 1];
    const next =
      entries.length > n && last
        ? encodeIndexCursor(
            newIndexCursor({
              object_type: last.item.type,
              sort: last.sortKey,
              id: last.item.id,
              project_id: args.project_id,
              object_types: args.object_types,
            }),
          )
        : null;
    const envelope: McpEnvelope<GetIndexData> = {
      principal: subject,
      observed_at: observedAt,
      snapshot: await buildSnapshot(objects.slice(0, n)),
      data: { scope, items: kept.map(({ item }) => item), ...(candidate ? { candidate } : {}) },
      next_cursor: next,
    };
    const response = { ok: true as const, envelope };
    if (isToolResultWithinLimit(params.rpcId ?? null, response)) return response;
  }
  // Required scope/count alone, or the first indivisible entry with its real cursor,
  // cannot be returned. Never emit a partial item or an empty page with a stuck cursor.
  return { ok: false, error: toolError("response_too_large") };
}

async function collectEntries(params: {
  db: D1Database;
  principal: McpPrincipal;
  type: IndexObjectType;
  projectIds: readonly string[];
  after: AfterKey | null;
  limit: number;
}): Promise<IndexEntry[]> {
  const { db, principal, type, projectIds, after, limit } = params;
  switch (type) {
    case "project":
      return selectProjectEntries(db, projectIds, after, limit);
    case "conversation":
      return selectConversationEntries(db, projectIds, principal.include_main, after, limit);
    case "document":
      return selectDocumentEntries(db, projectIds, after, limit);
    case "member_settings":
      return selectMemberSettingsEntries(db, principal, projectIds, after, limit);
    case "task":
      return selectTaskEntries(db, projectIds, after, limit);
    case "candidate":
      return []; // Count and reference are emitted once per response, not per job.
  }
}
