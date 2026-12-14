export type ConversationScopeType = "main" | "project_stream" | "thread";

export interface OutboxConversationSummary {
  readonly id: string;
  readonly scope_type: ConversationScopeType;
  readonly project_id: string | null;
  readonly parent_conversation_id: string | null;
  readonly title: string | null;
}

export interface OutboxMemberSummary {
  readonly id: string;
  readonly name: string;
  readonly is_archived: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isScopeType(value: unknown): value is ConversationScopeType {
  return value === "main" || value === "project_stream" || value === "thread";
}

function parseArchivedFlag(value: unknown): boolean | null {
  if (value === 0 || value === false) return false;
  if (value === 1 || value === true) return true;
  return null;
}

/**
 * `GET /api/v1/conversations` の応答を検証して返す。形式不正時は null。
 */
export function parseConversationsListResponse(raw: unknown): OutboxConversationSummary[] | null {
  if (!isRecord(raw) || !Array.isArray(raw.conversations)) {
    return null;
  }

  const items: OutboxConversationSummary[] = [];
  const seenIds = new Set<string>();

  for (const row of raw.conversations) {
    if (!isRecord(row)) return null;
    if (!isNonEmptyString(row.id) || !isScopeType(row.scope_type)) {
      return null;
    }
    const projectId = row.project_id === undefined ? null : row.project_id;
    const parentId = row.parent_conversation_id === undefined ? null : row.parent_conversation_id;
    const title = row.title === undefined ? null : row.title;
    if (!isNullableString(projectId) || !isNullableString(parentId) || !isNullableString(title)) {
      return null;
    }
    if (seenIds.has(row.id)) return null;
    seenIds.add(row.id);

    items.push({
      id: row.id,
      scope_type: row.scope_type,
      project_id: projectId,
      parent_conversation_id: parentId,
      title,
    });
  }

  return items;
}

/**
 * `GET /api/v1/members?include_archived=1` の応答を検証して返す。形式不正時は null。
 */
export function parseMembersListResponse(raw: unknown): OutboxMemberSummary[] | null {
  if (!isRecord(raw) || !Array.isArray(raw.members)) {
    return null;
  }

  const items: OutboxMemberSummary[] = [];
  const seenIds = new Set<string>();

  for (const row of raw.members) {
    if (!isRecord(row)) return null;
    if (!isNonEmptyString(row.id) || typeof row.name !== "string") {
      return null;
    }
    const isArchived = parseArchivedFlag(row.is_archived);
    if (isArchived === null) return null;
    if (seenIds.has(row.id)) return null;
    seenIds.add(row.id);

    items.push({
      id: row.id,
      name: row.name,
      is_archived: isArchived,
    });
  }

  return items;
}

export interface FetchConversationsResult {
  readonly ok: boolean;
  readonly conversations: readonly OutboxConversationSummary[];
}

export async function fetchConversationsList(
  signal: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<FetchConversationsResult> {
  try {
    const response = await fetchFn("/api/v1/conversations", {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    });
    if (signal.aborted || response.status !== 200) {
      return { ok: false, conversations: [] };
    }
    const json: unknown = await response.json();
    if (signal.aborted) {
      return { ok: false, conversations: [] };
    }
    const parsed = parseConversationsListResponse(json);
    if (!parsed) {
      return { ok: false, conversations: [] };
    }
    return { ok: true, conversations: parsed };
  } catch {
    return { ok: false, conversations: [] };
  }
}

export interface FetchMembersResult {
  readonly ok: boolean;
  readonly members: readonly OutboxMemberSummary[];
}

export async function fetchMembersList(
  signal: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<FetchMembersResult> {
  try {
    const response = await fetchFn("/api/v1/members?include_archived=1", {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    });
    if (signal.aborted || response.status !== 200) {
      return { ok: false, members: [] };
    }
    const json: unknown = await response.json();
    if (signal.aborted) {
      return { ok: false, members: [] };
    }
    const parsed = parseMembersListResponse(json);
    if (!parsed) {
      return { ok: false, members: [] };
    }
    return { ok: true, members: parsed };
  } catch {
    return { ok: false, members: [] };
  }
}
