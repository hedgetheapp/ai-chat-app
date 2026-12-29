import type {
  ConversationScopeType,
  JobStatus,
  MessageDeliveryStatus,
  MessageSenderType,
} from "@ai-chat-app/shared";
import { isMemberThemeColor } from "../components/member/member-theme-color";
import { ApiBodyReadError, fetchJson as fetchTransportJson, isRecord } from "../lib/api-client";
import type { ConfirmedMessage } from "../lib/outbox";
import type {
  BatonSourceType,
  ConversationDetail,
  ConversationMember,
  ConversationSyncResponse,
  ProjectMemberAssignment,
  PublicMilestone,
  PublicStage,
  PublicThreadFields,
  SyncJobSnapshot,
  SyncSummary,
  ThreadRepliesPageResponse,
  ThreadReplyCountEntry,
  ThreadReplyListItem,
} from "./types";

export class ConversationApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = "ConversationApiError";
    this.status = status;
    this.code = code;
  }
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function asSafeNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function asFlag(value: unknown): 0 | 1 | null {
  if (value === 0 || value === 1) return value;
  return null;
}

const VALID_SCOPES: ReadonlySet<string> = new Set(["main", "project_stream", "thread"]);
const VALID_SENDERS: ReadonlySet<string> = new Set(["user", "ai_member", "system"]);
const VALID_DELIVERY: ReadonlySet<string> = new Set([
  "accepted",
  "completed",
  "cancelled",
  "failed",
]);
const VALID_JOB_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "handoff",
  "waiting_approval",
  "manual_review",
  "unresumable",
  "failed",
  "completed",
  "cancelled",
]);
function asJobStatus(value: unknown): JobStatus | null {
  return typeof value === "string" && VALID_JOB_STATUSES.has(value) ? (value as JobStatus) : null;
}

const VALID_BATON_SOURCES: ReadonlySet<string> = new Set([
  "user_instruction",
  "user_approval",
  "ai_handoff",
  "routine",
]);

function parseConversationDetail(raw: unknown): ConversationDetail | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw.id);
  const scopeType =
    typeof raw.scope_type === "string" && VALID_SCOPES.has(raw.scope_type)
      ? (raw.scope_type as ConversationScopeType)
      : null;
  const projectId = asNullableString(raw.project_id);
  const parentId = asNullableString(raw.parent_conversation_id);
  const rootMsgId = asNullableString(raw.root_message_id);
  const title = typeof raw.title === "string" ? raw.title : null;
  const replyCount = asSafeNonNegativeInt(raw.reply_count);
  const lastServerSeq = asSafeNonNegativeInt(raw.last_server_seq);
  const lastTurnSeq = asSafeNonNegativeInt(raw.last_turn_seq);
  const lastMessageAt = asNullableString(raw.last_message_at);
  const isArchived = asFlag(raw.is_archived);
  const createdAt = asNonEmptyString(raw.created_at);
  const updatedAt = asNonEmptyString(raw.updated_at);
  const projectStatus =
    raw.project_status === null ||
    raw.project_status === "active" ||
    raw.project_status === "archived"
      ? raw.project_status
      : null;

  if (
    !id ||
    !scopeType ||
    projectId === undefined ||
    parentId === undefined ||
    rootMsgId === undefined ||
    title === null ||
    replyCount === null ||
    lastServerSeq === null ||
    lastTurnSeq === null ||
    lastMessageAt === undefined ||
    isArchived === null ||
    !createdAt ||
    !updatedAt
  ) {
    return null;
  }

  return {
    id,
    scope_type: scopeType,
    project_id: projectId,
    parent_conversation_id: parentId,
    root_message_id: rootMsgId,
    title,
    reply_count: replyCount,
    ...parsePublicThreadFields(
      raw,
      scopeType === "thread" && !!parentId && !!rootMsgId && parentId !== id,
    ),
    last_server_seq: lastServerSeq,
    last_turn_seq: lastTurnSeq,
    last_message_at: lastMessageAt,
    is_archived: isArchived,
    created_at: createdAt,
    updated_at: updatedAt,
    project_status: projectStatus,
    project_is_archived:
      typeof raw.project_is_archived === "boolean"
        ? raw.project_is_archived
        : projectStatus === "archived",
  };
}

function parsePublicSteps(raw: unknown): ConfirmedMessage["public_steps"] {
  if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.items)) return null;
  if (typeof raw.truncated !== "boolean") return null;
  const items: { kind: "thought" | "summary"; text: string }[] = [];
  for (const item of raw.items) {
    if (!isRecord(item)) return null;
    if (item.kind !== "thought" && item.kind !== "summary") return null;
    if (typeof item.text !== "string") return null;
    items.push({ kind: item.kind, text: item.text });
  }
  return { v: 1, items, truncated: raw.truncated };
}

function parseConfirmedMessage(raw: unknown): ConfirmedMessage | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw.id);
  const conversationId = asNonEmptyString(raw.conversation_id);
  const projectId = asNullableString(raw.project_id);
  const serverSeq = asSafeNonNegativeInt(raw.server_seq);
  const turnSeq = asSafeNonNegativeInt(raw.turn_seq);
  const senderType =
    typeof raw.sender_type === "string" && VALID_SENDERS.has(raw.sender_type)
      ? (raw.sender_type as MessageSenderType)
      : null;
  const senderMemberId = asNullableString(raw.sender_member_id);
  const contentMd = typeof raw.content_md === "string" ? raw.content_md : null;
  const deliveryStatus =
    typeof raw.delivery_status === "string" && VALID_DELIVERY.has(raw.delivery_status)
      ? (raw.delivery_status as MessageDeliveryStatus)
      : null;
  const jobId = asNullableString(raw.job_id);
  const quoteMessageId =
    raw.quote_message_id === undefined ? null : asNullableString(raw.quote_message_id);
  const structuredActionsJson =
    raw.structured_actions_json === undefined
      ? null
      : asNullableString(raw.structured_actions_json);
  const createdAt = asNonEmptyString(raw.created_at);
  const updatedAt = asNonEmptyString(raw.updated_at);

  if (
    !id ||
    !conversationId ||
    projectId === undefined ||
    serverSeq === null ||
    turnSeq === null ||
    !senderType ||
    senderMemberId === undefined ||
    contentMd === null ||
    !deliveryStatus ||
    jobId === undefined ||
    quoteMessageId === undefined ||
    structuredActionsJson === undefined ||
    !createdAt ||
    !updatedAt
  ) {
    return null;
  }

  return {
    id,
    conversation_id: conversationId,
    project_id: projectId,
    server_seq: serverSeq,
    turn_seq: turnSeq,
    sender_type: senderType,
    sender_member_id: senderMemberId,
    content_md: contentMd,
    delivery_status: deliveryStatus,
    job_id: jobId,
    quote_message_id: quoteMessageId,
    structured_actions_json: structuredActionsJson,
    public_steps: raw.public_steps === undefined ? null : parsePublicSteps(raw.public_steps),
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

function parseSyncJobSnapshot(raw: unknown): SyncJobSnapshot | null {
  if (!isRecord(raw)) return null;
  const jobId = asNonEmptyString(raw.job_id);
  const messageId = asNonEmptyString(raw.message_id);
  const turnSeq = asSafeNonNegativeInt(raw.turn_seq);
  const status = asJobStatus(raw.status);
  const cancelRequested = typeof raw.cancel_requested === "boolean" ? raw.cancel_requested : null;
  const batonSourceType =
    typeof raw.baton_source_type === "string" && VALID_BATON_SOURCES.has(raw.baton_source_type)
      ? (raw.baton_source_type as BatonSourceType)
      : null;
  const batonSourceMemberId = asNullableString(raw.baton_source_member_id);
  const batonSourceJobId = asNullableString(raw.baton_source_job_id);
  const resultMessageId = asNullableString(raw.result_message_id);
  const errorCode = asNullableString(raw.error_code);
  const errorMessage = asNullableString(raw.error_message);
  const startedAt = asNullableString(raw.started_at);
  const endedAt = asNullableString(raw.ended_at);
  const updatedAt = asNonEmptyString(raw.updated_at);

  if (
    !jobId ||
    !messageId ||
    turnSeq === null ||
    !status ||
    cancelRequested === null ||
    !batonSourceType ||
    batonSourceMemberId === undefined ||
    batonSourceJobId === undefined ||
    resultMessageId === undefined ||
    errorCode === undefined ||
    errorMessage === undefined ||
    startedAt === undefined ||
    endedAt === undefined ||
    !updatedAt
  ) {
    return null;
  }

  return {
    job_id: jobId,
    message_id: messageId,
    turn_seq: turnSeq,
    status,
    cancel_requested: cancelRequested,
    baton_source_type: batonSourceType,
    baton_source_member_id: batonSourceMemberId,
    baton_source_job_id: batonSourceJobId,
    result_message_id: resultMessageId,
    error_code: errorCode,
    error_message: errorMessage,
    started_at: startedAt,
    ended_at: endedAt,
    updated_at: updatedAt,
    // 旧 Worker は送らないため、欠落・不正は null として寛容に扱う。
    live_phase: asNullableString(raw.live_phase) ?? null,
    live_summary: asNullableString(raw.live_summary) ?? null,
    live_generation: asSafeNonNegativeInt(raw.live_generation),
    live_seq: asSafeNonNegativeInt(raw.live_seq),
    job_generation: asSafeNonNegativeInt(raw.job_generation),
    ...parsePublicJobFields(raw),
    target_member_id: asNullableString(raw.target_member_id) ?? null,
  };
}

/** Fixed public work vocabulary; no path from unrestricted text to a UI label. */
export function publicMilestoneLabel(code: unknown): string | undefined {
  switch (code) {
    case "received":
      return "依頼を受領";
    case "assigned":
      return "担当を割り当て";
    case "work_started":
      return "作業を開始";
    case "candidate_saved":
      return "候補を保存";
    case "checks_started":
      return "試験を開始";
    case "checks_finished":
      return "チェック完了";
    case "result_published":
      return "結果を公開";
    default:
      return undefined;
  }
}

function isPublicMilestone(value: unknown): value is PublicMilestone {
  return publicMilestoneLabel(value) !== undefined;
}
const MAX_PUBLIC_STAGES = 64;
function decodePublicWorkSteps(raw: unknown): readonly PublicMilestone[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PUBLIC_STAGES) return undefined;
  if (!raw.every(isPublicMilestone)) return undefined;
  return raw.slice();
}
function parsePublicJobFields(
  raw: Record<string, unknown>,
): Pick<SyncJobSnapshot, "public_work_steps" | "public_phase" | "public_step_number"> {
  const steps = decodePublicWorkSteps(raw.public_milestone_codes);
  const index = raw.public_step_number;
  // Keep legacy live_* parser for the existing thinking package. The new strip
  // consumes only whitelisted work codes. Free text and new "public" strings are not evidence.
  return {
    public_work_steps: steps,
    public_phase: isPublicMilestone(raw.live_phase) ? raw.live_phase : undefined,
    public_step_number:
      steps &&
      typeof index === "number" &&
      Number.isSafeInteger(index) &&
      index >= 1 &&
      index <= steps.length
        ? index
        : undefined,
  };
}

function parsePublicStages(raw: unknown): readonly PublicStage[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_PUBLIC_STAGES) return undefined;
  const stages: PublicStage[] = [];
  const keys = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) return undefined;
    const member = asNonEmptyString(item.member_id);
    const state = item.state;
    const duration = item.duration_sec == null ? null : asSafeNonNegativeInt(item.duration_sec);
    if (
      !member ||
      member.length > 128 ||
      (state !== "running" && state !== "waiting_approval" && state !== "completed") ||
      (item.duration_sec != null && duration === null)
    )
      return undefined;
    const fact = item.milestone_code;
    if (fact != null && !isPublicMilestone(fact)) return undefined;
    const stage: PublicStage = {
      member_id: member,
      state,
      duration_sec: duration,
      ...(isPublicMilestone(fact) ? { fact } : {}),
    };
    const key = JSON.stringify(stage);
    if (keys.has(key)) return undefined;
    keys.add(key);
    stages.push(stage);
  }
  // No partial list or public_* free text accepted; absence is "未取得".
  return stages;
}

function parsePublicThreadFields(
  raw: Record<string, unknown>,
  validIdentity: boolean,
): PublicThreadFields {
  const kind = raw.thread_kind;
  const status = raw.public_status;
  const limit = raw.baton_limit_state;
  return {
    thread_kind:
      validIdentity && (kind === "orchestration" || kind === "discussion") ? kind : undefined,
    public_status:
      validIdentity &&
      (status === "running" || status === "waiting_approval" || status === "completed")
        ? status
        : undefined,
    baton_limit_state:
      validIdentity && (limit === "near" || limit === "reached") ? limit : undefined,
    public_stages: validIdentity ? parsePublicStages(raw.public_stages) : undefined,
  };
}

function parseThreadReplyCount(raw: unknown): ThreadReplyCountEntry | null {
  if (!isRecord(raw)) return null;
  const conversationId = asNonEmptyString(raw.conversation_id);
  const rootMessageId = asNullableString(raw.root_message_id);
  const replyCount = asSafeNonNegativeInt(raw.reply_count);
  if (!conversationId || rootMessageId === undefined || replyCount === null) {
    return null;
  }
  return {
    conversation_id: conversationId,
    root_message_id: rootMessageId,
    reply_count: replyCount,
    ...parsePublicThreadFields(raw, !!rootMessageId),
  };
}

export function parseConversationSyncResponse(raw: unknown): ConversationSyncResponse | null {
  if (!isRecord(raw)) return null;
  const conversationId = asNonEmptyString(raw.conversation_id);
  const boundarySeq = asSafeNonNegativeInt(raw.boundary_seq);
  const appliedLastSeq =
    raw.applied_last_seq === null ? null : asSafeNonNegativeInt(raw.applied_last_seq);
  const hasMore = typeof raw.has_more === "boolean" ? raw.has_more : null;
  const resetRequired = typeof raw.reset_required === "boolean" ? raw.reset_required : null;

  if (
    !conversationId ||
    boundarySeq === null ||
    (raw.applied_last_seq !== null && appliedLastSeq === null) ||
    hasMore === null ||
    resetRequired === null ||
    !Array.isArray(raw.messages) ||
    !Array.isArray(raw.job_snapshot) ||
    !isRecord(raw.summary) ||
    typeof raw.summary.needs_attention !== "boolean" ||
    typeof raw.summary.auto_progressing !== "boolean" ||
    !Array.isArray(raw.thread_reply_counts)
  ) {
    return null;
  }

  const messages: ConfirmedMessage[] = [];
  for (const item of raw.messages) {
    const parsed = parseConfirmedMessage(item);
    if (!parsed) return null;
    messages.push(parsed);
  }

  const jobSnapshot: SyncJobSnapshot[] = [];
  for (const item of raw.job_snapshot) {
    const parsed = parseSyncJobSnapshot(item);
    if (!parsed) return null;
    jobSnapshot.push(parsed);
  }

  const threadReplyCounts: ThreadReplyCountEntry[] = [];
  for (const item of raw.thread_reply_counts) {
    const parsed = parseThreadReplyCount(item);
    if (!parsed) return null;
    threadReplyCounts.push(parsed);
  }

  const b9Revision = asSafeNonNegativeInt(raw.b9_revision);

  const summary: SyncSummary = {
    needs_attention: raw.summary.needs_attention,
    auto_progressing: raw.summary.auto_progressing,
  };

  return {
    conversation_id: conversationId,
    boundary_seq: boundarySeq,
    applied_last_seq: appliedLastSeq,
    has_more: hasMore,
    reset_required: resetRequired,
    ...(b9Revision !== null ? { b9_revision: b9Revision } : {}),
    messages,
    job_snapshot: jobSnapshot,
    summary,
    thread_reply_counts: threadReplyCounts.map((entry) => {
      const ambiguous =
        entry.conversation_id === conversationId ||
        entry.root_message_id === null ||
        threadReplyCounts.some(
          (other) =>
            other !== entry &&
            (other.conversation_id === entry.conversation_id ||
              other.root_message_id === entry.root_message_id),
        );
      return resetRequired || hasMore || ambiguous
        ? { ...entry, ...parsePublicThreadFields({}, false) }
        : entry;
    }),
  };
}

function parseThreadReplyListItem(raw: unknown): ThreadReplyListItem | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw.id);
  const conversationId = asNonEmptyString(raw.conversation_id);
  const projectId = asNullableString(raw.project_id);
  const serverSeq = asSafeNonNegativeInt(raw.server_seq);
  const turnSeq = asSafeNonNegativeInt(raw.turn_seq);
  const senderType =
    typeof raw.sender_type === "string" && VALID_SENDERS.has(raw.sender_type)
      ? (raw.sender_type as MessageSenderType)
      : null;
  const senderMemberId = asNullableString(raw.sender_member_id);
  const contentMd = typeof raw.content_md === "string" ? raw.content_md : null;
  const deliveryStatus =
    typeof raw.delivery_status === "string" && VALID_DELIVERY.has(raw.delivery_status)
      ? (raw.delivery_status as MessageDeliveryStatus)
      : null;
  const jobId = asNullableString(raw.job_id);
  const createdAt = asNonEmptyString(raw.created_at);
  const updatedAt = asNonEmptyString(raw.updated_at);
  const threadTitle = typeof raw.thread_title === "string" ? raw.thread_title : "";
  const threadIsArchived = asFlag(raw.thread_is_archived);
  const rootMessageId = asNullableString(raw.root_message_id);

  if (
    !id ||
    !conversationId ||
    projectId === undefined ||
    serverSeq === null ||
    turnSeq === null ||
    !senderType ||
    senderMemberId === undefined ||
    contentMd === null ||
    !deliveryStatus ||
    jobId === undefined ||
    !createdAt ||
    !updatedAt ||
    threadIsArchived === null ||
    rootMessageId === undefined
  ) {
    return null;
  }

  return {
    id,
    conversation_id: conversationId,
    project_id: projectId,
    server_seq: serverSeq,
    turn_seq: turnSeq,
    sender_type: senderType,
    sender_member_id: senderMemberId,
    content_md: contentMd,
    delivery_status: deliveryStatus,
    job_id: jobId,
    created_at: createdAt,
    updated_at: updatedAt,
    thread_title: threadTitle,
    thread_is_archived: threadIsArchived,
    root_message_id: rootMessageId,
  };
}

function parseThreadRepliesPageResponse(raw: unknown): ThreadRepliesPageResponse | null {
  if (!isRecord(raw)) return null;
  const projectId = asNonEmptyString(raw.project_id);
  const boundaryToken = asNonEmptyString(raw.boundary_token);
  const nextCursor = asNullableString(raw.next_cursor);
  const hasMore = typeof raw.has_more === "boolean" ? raw.has_more : null;

  if (
    !projectId ||
    !boundaryToken ||
    nextCursor === undefined ||
    hasMore === null ||
    !Array.isArray(raw.items)
  ) {
    return null;
  }

  const items: ThreadReplyListItem[] = [];
  for (const item of raw.items) {
    const parsed = parseThreadReplyListItem(item);
    if (!parsed) return null;
    items.push(parsed);
  }

  return {
    project_id: projectId,
    items,
    boundary_token: boundaryToken,
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

function parseMember(raw: unknown): ConversationMember | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw.id);
  const name = typeof raw.name === "string" ? raw.name : null;
  if (!id || name === null) return null;
  const roleTitle = typeof raw.role_title === "string" ? raw.role_title : "";
  const iconPresetId = typeof raw.icon_preset_id === "string" ? raw.icon_preset_id : null;
  if (typeof raw.is_archived !== "boolean" && asFlag(raw.is_archived) === null) return null;
  const isArchived = raw.is_archived === 1 || raw.is_archived === true;
  return {
    id,
    name,
    role_title: roleTitle,
    icon_preset_id: iconPresetId,
    // Old Worker omissions and invalid keys stay unknown; an explicit null is
    // the confirmed automatic preference. Never pass arbitrary strings to CSS.
    ...(isMemberThemeColor(raw.theme_color) || raw.theme_color === null
      ? { theme_color: raw.theme_color }
      : {}),
    is_archived: isArchived,
  };
}

function readResponseError(status: number, body: unknown): ConversationApiError {
  let code: string | null = null;
  let message = `HTTP ${status}`;
  if (isRecord(body)) {
    if (typeof body.error === "string") {
      code = body.error;
      message = body.error;
    }
    if (typeof body.message === "string" && body.message.trim().length > 0) {
      message = body.message;
    }
  }
  return new ConversationApiError(message, status, code);
}

async function fetchReadJson(
  url: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<unknown> {
  let response: Awaited<ReturnType<typeof fetchTransportJson>>;
  try {
    // W-5 retreat (design v3 retreat clause): the members group does not use
    // the in-flight dedup. Sharing it changed the startup sync call count, so
    // members reads use the plain shared transport only (reduction not met).
    response = await fetchTransportJson(url, {
      method: "GET",
      signal,
      fetchFn,
      captureBodyFailure: true,
    });
  } catch (error) {
    if (error instanceof ApiBodyReadError) {
      // The legacy extractError keeps the HTTP status on unreadable error bodies.
      if (!error.response.ok) throw readResponseError(error.response.status, null);
      throw error.original;
    }
    throw error;
  }
  if (!response.ok) throw readResponseError(response.status, response.raw);
  if (response.parseFailed) throw response.parseError;
  return response.raw;
}

// Keep HTTP failures, JSON syntax failures and body stream failures distinct.
async function fetchConversationJson(
  url: string,
  options: { method: "GET" | "POST"; signal?: AbortSignal; body?: unknown },
  fetchFn: typeof fetch = globalThis.fetch,
  onNotFound?: () => Promise<unknown>,
): Promise<unknown> {
  let response: Awaited<ReturnType<typeof fetchTransportJson>>;
  try {
    response = await fetchTransportJson(url, {
      ...options,
      fetchFn,
      captureBodyFailure: true,
      // Main decides by status alone: never wait for or parse its 404 body.
      readBody: ({ status }) => !onNotFound || status !== 404,
    });
  } catch (error) {
    if (error instanceof ApiBodyReadError) {
      if (!error.response.ok) throw readResponseError(error.response.status, null);
      throw error.original;
    }
    throw error;
  }
  if (onNotFound && response.status === 404) return onNotFound();
  if (!response.ok) throw readResponseError(response.status, response.raw);
  if (response.parseFailed) throw response.parseError;
  return response.raw;
}

export async function fetchMainConversation(
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<ConversationDetail> {
  const url = "/api/v1/conversations/main";
  const raw = await fetchConversationJson(url, { method: "GET", signal }, fetchFn, () =>
    fetchConversationJson(url, { method: "POST", signal }, fetchFn),
  );
  const parsed = parseConversationDetail(raw);
  if (!parsed) {
    throw new ConversationApiError("Invalid main conversation response", 500, "invalid_response");
  }
  return parsed;
}

export async function fetchConversations(
  params?: {
    readonly projectId?: string;
    readonly parentConversationId?: string;
  },
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<readonly ConversationDetail[]> {
  const query = new URLSearchParams();
  if (params?.projectId) query.set("project_id", params.projectId);
  if (params?.parentConversationId)
    query.set("parent_conversation_id", params.parentConversationId);
  const qs = query.toString();
  const url = qs ? `/api/v1/conversations?${qs}` : "/api/v1/conversations";

  const raw = await fetchReadJson(url, signal, fetchFn);
  if (!isRecord(raw) || !Array.isArray(raw.conversations)) {
    throw new ConversationApiError("Invalid conversations response", 500, "invalid_response");
  }
  const list: ConversationDetail[] = [];
  for (const item of raw.conversations) {
    const parsed = parseConversationDetail(item);
    if (!parsed) {
      throw new ConversationApiError("Invalid conversation item", 500, "invalid_response");
    }
    list.push(parsed);
  }
  return list;
}

export async function fetchConversationDetail(
  conversationId: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<ConversationDetail> {
  const raw = await fetchReadJson(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}`,
    signal,
    fetchFn,
  );
  const parsed = parseConversationDetail(raw);
  if (!parsed) {
    throw new ConversationApiError("Invalid conversation detail response", 500, "invalid_response");
  }
  return parsed;
}

export async function syncConversationApi(
  conversationId: string,
  options: {
    readonly afterSeq: number;
    readonly visibleTurnSeqs?: readonly number[];
  },
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<ConversationSyncResponse> {
  const query = new URLSearchParams();
  query.set("after_seq", String(Math.max(0, Math.floor(options.afterSeq))));
  if (options.visibleTurnSeqs && options.visibleTurnSeqs.length > 0) {
    query.set("visible_turn_seqs", options.visibleTurnSeqs.join(","));
  }
  const url = `/api/v1/conversations/${encodeURIComponent(conversationId)}/sync?${query.toString()}`;
  const raw = await fetchConversationJson(url, { method: "GET", signal }, fetchFn);
  const parsed = parseConversationSyncResponse(raw);
  if (!parsed) {
    throw new ConversationApiError("Invalid sync response", 500, "invalid_response");
  }
  return parsed;
}

export async function createOrOpenThread(
  parentConversationId: string,
  rootMessageId: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<ConversationDetail> {
  const raw = await fetchConversationJson(
    `/api/v1/conversations/${encodeURIComponent(parentConversationId)}/threads`,
    {
      method: "POST",
      body: { root_message_id: rootMessageId },
      signal,
    },
    fetchFn,
  );
  const parsed = parseConversationDetail(raw);
  if (!parsed) {
    throw new ConversationApiError("Invalid thread response", 500, "invalid_response");
  }
  return parsed;
}

export async function fetchThreadRepliesInitial(
  projectId: string,
  limit = 50,
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<ThreadRepliesPageResponse> {
  const query = new URLSearchParams({ limit: String(limit) });
  const raw = await fetchReadJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/thread-replies?${query.toString()}`,
    signal,
    fetchFn,
  );
  const parsed = parseThreadRepliesPageResponse(raw);
  if (!parsed) {
    throw new ConversationApiError("Invalid thread replies response", 500, "invalid_response");
  }
  return parsed;
}

export async function fetchThreadRepliesNextPage(
  projectId: string,
  params: {
    readonly boundaryToken: string;
    readonly cursor: string;
    readonly limit?: number;
  },
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<ThreadRepliesPageResponse> {
  // This POST is a page query, not a job or execution operation. Keep it
  // independent (no dedup) and preserve the existing request/response contract.
  let response: Awaited<ReturnType<typeof fetchTransportJson>>;
  try {
    response = await fetchTransportJson(
      `/api/v1/projects/${encodeURIComponent(projectId)}/thread-replies/query`,
      {
        method: "POST",
        body: {
          boundary_token: params.boundaryToken,
          cursor: params.cursor,
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        },
        signal,
        fetchFn,
        captureBodyFailure: true,
      },
    );
  } catch (error) {
    if (error instanceof ApiBodyReadError) {
      if (!error.response.ok) throw readResponseError(error.response.status, null);
      throw error.original;
    }
    throw error;
  }
  if (!response.ok) throw readResponseError(response.status, response.raw);
  if (response.parseFailed) throw response.parseError;
  const parsed = parseThreadRepliesPageResponse(response.raw);
  if (!parsed) {
    throw new ConversationApiError("Invalid thread replies page response", 500, "invalid_response");
  }
  return parsed;
}

export async function fetchMembers(
  includeArchived = true,
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<readonly ConversationMember[]> {
  const url = includeArchived ? "/api/v1/members?include_archived=1" : "/api/v1/members";
  const raw = await fetchReadJson(url, signal, fetchFn);
  if (!isRecord(raw) || !Array.isArray(raw.members)) {
    throw new ConversationApiError("Invalid members response", 500, "invalid_response");
  }
  const members: ConversationMember[] = [];
  for (const item of raw.members) {
    const parsed = parseMember(item);
    if (!parsed) {
      throw new ConversationApiError("Invalid member item", 500, "invalid_response");
    }
    members.push(parsed);
  }
  return members;
}

export async function fetchProjectMembers(
  projectId: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<readonly ProjectMemberAssignment[]> {
  const raw = await fetchReadJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/members`,
    signal,
    fetchFn,
  );
  if (!isRecord(raw) || !Array.isArray(raw.assignments)) {
    throw new ConversationApiError("Invalid project members response", 500, "invalid_response");
  }
  const assignments: ProjectMemberAssignment[] = [];
  for (const item of raw.assignments) {
    if (!isRecord(item)) continue;
    const id = asNonEmptyString(item.id);
    const projId = asNonEmptyString(item.project_id);
    const memberId = asNonEmptyString(item.member_id);
    const isActive = item.is_active === 1 || item.is_active === true;
    const rawMember = item.member;
    if (!id || !projId || !memberId || !isRecord(rawMember)) {
      continue;
    }
    const member = parseMember({
      id: memberId,
      name: rawMember.name,
      role_title: rawMember.role_title,
      icon_preset_id: rawMember.icon_preset_id,
      theme_color: rawMember.theme_color,
      is_archived: rawMember.is_archived ?? 0,
    });
    if (!member) continue;
    assignments.push({
      id,
      project_id: projId,
      member_id: memberId,
      is_active: isActive,
      member,
    });
  }
  return assignments;
}

export interface CancelJobReceipt {
  readonly status: JobStatus;
  readonly cancel_requested?: boolean;
}

/** Only an explicit structured client rejection is treated as definitive.
 * 409 (including operation-ID conflicts), throttling and ambiguous failures require a read.
 */
export function isExplicitJobRefusal(error: unknown): error is ConversationApiError {
  return (
    error instanceof ConversationApiError &&
    !!error.code &&
    [400, 401, 403, 404, 405, 422].includes(error.status)
  );
}

export async function cancelJobApi(
  jobId: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<CancelJobReceipt> {
  const raw = await fetchConversationJson(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: "POST", signal },
    fetchFn,
  );
  if (isRecord(raw)) {
    const status = asJobStatus(raw.status);
    if (
      status &&
      (raw.cancel_requested === undefined || typeof raw.cancel_requested === "boolean")
    ) {
      return { status, cancel_requested: raw.cancel_requested };
    }
  }
  throw new ConversationApiError("Invalid cancel response", 500, "invalid_response");
}

export type ApproveJobResult = {
  status: "completed";
  successor_job_id: string;
  approval_message_id?: string;
};

// U-28 §2.1: the two input modes are exclusive. `approval_source: "job_detail"`
// is the only source that may omit `approval_message_id`; specifying both, or
// an unknown source, is a client-side input error and nothing is sent. The
// parameter type itself is a discriminated union so the exclusivity also
// holds at compile time; the runtime checks below stay as a guard for
// untyped callers.
export type ApproveJobParams = {
  readonly operationId: string;
} & (
  | { readonly approvalMessageId: string; readonly approvalSource?: never }
  | { readonly approvalMessageId?: never; readonly approvalSource: "job_detail" }
);

export async function approveJobApi(
  jobId: string,
  params: ApproveJobParams,
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<ApproveJobResult> {
  if (!params.operationId) {
    throw new ConversationApiError("operation_id is required", 400, "invalid_approve_input");
  }
  if (params.approvalMessageId !== undefined && params.approvalSource !== undefined) {
    throw new ConversationApiError(
      "approval_message_id and approval_source are exclusive",
      400,
      "invalid_approve_input",
    );
  }
  if (params.approvalMessageId === undefined && params.approvalSource === undefined) {
    // §2.1: one of the two modes must be chosen; omitting both is an input
    // error the Worker rejects, so fail before sending anything.
    throw new ConversationApiError(
      "approval_message_id or approval_source is required",
      400,
      "invalid_approve_input",
    );
  }
  if (params.approvalSource !== undefined && params.approvalSource !== "job_detail") {
    throw new ConversationApiError("unknown approval_source", 400, "invalid_approve_input");
  }
  const raw = await fetchConversationJson(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/approve`,
    {
      method: "POST",
      body: {
        operation_id: params.operationId,
        ...(params.approvalMessageId !== undefined
          ? { approval_message_id: params.approvalMessageId }
          : {}),
        ...(params.approvalSource !== undefined ? { approval_source: params.approvalSource } : {}),
      },
      signal,
    },
    fetchFn,
  );
  // A success is only confirmed by the contract shape (also on idempotent
  // replay). Anything else is uninterpretable, never a success.
  if (
    isRecord(raw) &&
    raw.status === "completed" &&
    typeof raw.successor_job_id === "string" &&
    raw.successor_job_id.length > 0
  ) {
    return {
      status: "completed",
      successor_job_id: raw.successor_job_id,
      ...(typeof raw.approval_message_id === "string"
        ? { approval_message_id: raw.approval_message_id }
        : {}),
    };
  }
  throw new ConversationApiError("Invalid approve response", 500, "invalid_response");
}

export async function rejectJobApi(
  jobId: string,
  params: { readonly operationId: string },
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<unknown> {
  return fetchConversationJson(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/reject`,
    {
      method: "POST",
      body: {
        operation_id: params.operationId,
      },
      signal,
    },
    fetchFn,
  );
}

export async function confirmHandoffJobApi(
  jobId: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<unknown> {
  return fetchConversationJson(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/confirm-handoff`,
    { method: "POST", signal },
    fetchFn,
  );
}

/** S11: get one public origin already linked to the selected thread. */
export async function fetchThreadOrigin(
  parent: string,
  id: string,
  project: string | null,
  signal: AbortSignal,
) {
  const raw = await fetchConversationJson(
    "/api/v1/conversations/" + encodeURIComponent(parent) + "/messages/" + encodeURIComponent(id),
    { method: "GET", signal },
  );
  const m = parseConfirmedMessage(raw);
  if (
    !m ||
    m.id !== id ||
    m.conversation_id !== parent ||
    m.project_id !== project ||
    !(
      (m.sender_type === "user" && m.delivery_status === "accepted") ||
      (m.sender_type === "ai_member" && m.delivery_status === "completed")
    )
  )
    throw new Error("分岐元を確認できません");
  return m;
}
