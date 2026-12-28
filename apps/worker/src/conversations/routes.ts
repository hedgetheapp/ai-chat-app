import { isTerminalJobStatus } from "@ai-chat-app/shared";
import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { parseStoredPublicSteps } from "../jobs/public-steps";
import { nextUpdatedAtSql } from "../jobs/shared";
import { displayError, safeSystemMessage } from "../observability/diagnostics";
import { newId as generateId, invalid, readInput } from "../settings/members";
import { notifyConversationChanged } from "../web-sync-notify";
import { readThreadIndex } from "./thread-index";
import type {
  ConversationDetail,
  ConversationWithProjectRow,
  JobLiveProgressRow,
  MessageRow,
  MessageWithPublicSteps,
  SyncJobSnapshot,
  SyncJobSnapshotRow,
  ThreadReplyCountEntry,
  ThreadReplyListRow,
} from "./types";

export type ConversationRouteOptions = {
  now?: () => number;
  newId?: (timestampMs: number) => string;
};

const SYNC_PAGE_LIMIT = 1000;
const SYNC_VISIBLE_TURNS_MAX = 200;
const MESSAGES_DEFAULT_LIMIT = 50;
const MESSAGES_MAX_LIMIT = 200;
const AROUND_DEFAULT_RADIUS = 25;
const AROUND_MAX_RADIUS = 100;
const THREAD_REPLIES_DEFAULT_LIMIT = 50;
const THREAD_REPLIES_MAX_LIMIT = 50;

const ATTENTION_STATUSES = new Set(["waiting_approval", "manual_review", "unresumable", "failed"]);

const JUDGMENT_BLOCKING_STATUSES = new Set(["waiting_approval", "manual_review"]);

function toConversationDetail(row: ConversationWithProjectRow): ConversationDetail {
  return {
    id: row.id,
    scope_type: row.scope_type,
    project_id: row.project_id,
    parent_conversation_id: row.parent_conversation_id,
    root_message_id: row.root_message_id,
    title: row.title,
    reply_count: row.reply_count,
    last_server_seq: row.last_server_seq,
    last_turn_seq: row.last_turn_seq,
    last_message_at: row.last_message_at,
    is_archived: row.is_archived,
    b9_revision: row.b9_revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
    project_status: row.project_status ?? null,
    project_is_archived: row.project_status === "archived",
  };
}

/**
 * 分岐元本文の最初の非空白行を空白整形し、先頭 40 コードポイントを返す。
 * 空なら「スレッド」。サロゲートペアを割らないよう Array.from でコードポイントを数える。
 */
export function deriveThreadTitle(contentMd: string): string {
  const firstNonBlankLine = contentMd.split(/\r?\n/).find((line) => line.trim().length > 0);
  if (!firstNonBlankLine) return "スレッド";
  const normalized = firstNonBlankLine.replace(/\s+/g, " ").trim();
  if (!normalized) return "スレッド";
  return Array.from(normalized).slice(0, 40).join("");
}

function parseNonNegativeIntParam(
  raw: string | undefined,
  field: string,
  defaultValue: number,
): number {
  if (raw === undefined || raw === "") return defaultValue;
  if (!/^\d+$/.test(raw)) {
    return invalid(field, "expected_nonnegative_integer");
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) {
    return invalid(field, "expected_nonnegative_integer");
  }
  return num;
}

function parseBoundedIntParam(
  raw: string | undefined,
  field: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const value = parseNonNegativeIntParam(raw, field, defaultValue);
  if (value < min || value > max) {
    return invalid(field, `expected_integer_between_${min}_and_${max}`);
  }
  return value;
}

function parseVisibleTurnSeqs(raw: string | undefined): number[] {
  if (!raw) return [];
  const seen = new Set<number>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num < 0) continue;
    seen.add(num);
    if (seen.size >= SYNC_VISIBLE_TURNS_MAX) break;
  }
  return [...seen];
}

function encodeBase64Url(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(token: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) {
    return null;
  }
  const padded = token.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((token.length + 3) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

type ThreadRepliesBoundaryToken = {
  v: 1;
  boundary_id: string;
  project_id: string;
  threads: Record<string, number>;
};

type ThreadRepliesCursor = {
  boundary_id: string;
  created_at: string;
  conversation_id: string;
  server_seq: number;
};

function parseBoundaryToken(raw: string, expectedProjectId: string): ThreadRepliesBoundaryToken {
  const decoded = decodeBase64Url(raw);
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    return invalid("boundary_token", "invalid_boundary_token");
  }
  const obj = decoded as Record<string, unknown>;
  if (
    obj.v !== 1 ||
    typeof obj.boundary_id !== "string" ||
    obj.boundary_id.length === 0 ||
    obj.project_id !== expectedProjectId
  ) {
    return invalid("boundary_token", "invalid_boundary_token");
  }
  const threads = obj.threads;
  if (typeof threads !== "object" || threads === null || Array.isArray(threads)) {
    return invalid("boundary_token", "invalid_boundary_token");
  }
  const validatedThreads: Record<string, number> = {};
  for (const [key, val] of Object.entries(threads as Record<string, unknown>)) {
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
      return invalid("boundary_token", "invalid_boundary_token");
    }
    validatedThreads[key] = val;
  }
  return {
    v: 1,
    boundary_id: obj.boundary_id,
    project_id: expectedProjectId,
    threads: validatedThreads,
  };
}

function parseRepliesCursor(raw: string): ThreadRepliesCursor {
  const decoded = decodeBase64Url(raw);
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    return invalid("cursor", "invalid_cursor");
  }
  const obj = decoded as Record<string, unknown>;
  if (
    typeof obj.boundary_id !== "string" ||
    obj.boundary_id.length === 0 ||
    typeof obj.created_at !== "string" ||
    obj.created_at.length === 0 ||
    typeof obj.conversation_id !== "string" ||
    obj.conversation_id.length === 0 ||
    typeof obj.server_seq !== "number" ||
    !Number.isSafeInteger(obj.server_seq) ||
    obj.server_seq < 0
  ) {
    return invalid("cursor", "invalid_cursor");
  }
  return {
    boundary_id: obj.boundary_id,
    created_at: obj.created_at,
    conversation_id: obj.conversation_id,
    server_seq: obj.server_seq,
  };
}

function computeSyncSummary(jobs: readonly SyncJobSnapshotRow[]): {
  needs_attention: boolean;
  auto_progressing: boolean;
} {
  let needsAttention = false;
  let minJudgmentTurn = Number.POSITIVE_INFINITY;

  for (const job of jobs) {
    if (ATTENTION_STATUSES.has(job.status)) {
      needsAttention = true;
    }
    if (JUDGMENT_BLOCKING_STATUSES.has(job.status) && job.turn_seq < minJudgmentTurn) {
      minJudgmentTurn = job.turn_seq;
    }
  }

  let autoProgressing = false;
  for (const job of jobs) {
    if (job.status === "running" || job.status === "handoff") {
      autoProgressing = true;
      break;
    }
    if (job.status === "queued" && job.turn_seq <= minJudgmentTurn) {
      autoProgressing = true;
      break;
    }
  }

  return { needs_attention: needsAttention, auto_progressing: autoProgressing };
}

type SyncJobSnapshotRowWithGeneration = SyncJobSnapshotRow & {
  attempt_generation: number;
};

type SyncJobSnapshotWithLive = SyncJobSnapshot & {
  live_generation: number | null;
  live_seq: number | null;
  job_generation: number;
};

type JobLiveProgressRowWithMeta = JobLiveProgressRow & {
  attempt_generation: number;
  accepted_seq: number;
};

function toJobSnapshot(
  row: SyncJobSnapshotRowWithGeneration,
  progress?: JobLiveProgressRowWithMeta,
): SyncJobSnapshotWithLive {
  const error = displayError(row.error_code, row.error_message);
  const live = progress && !isTerminalJobStatus(row.status) ? progress : undefined;
  return {
    job_id: row.id,
    message_id: row.message_id,
    target_member_id: row.target_member_id,
    turn_seq: row.turn_seq,
    status: row.status,
    cancel_requested: row.cancel_requested === 1,
    baton_source_type: row.baton_source_type,
    baton_source_member_id: row.baton_source_member_id,
    baton_source_job_id: row.baton_source_job_id,
    result_message_id: row.result_message_id,
    error_code: error.code,
    error_message: error.message,
    started_at: row.started_at,
    ended_at: row.ended_at,
    updated_at: row.updated_at,
    live_phase: live?.kind === "phase" ? live.phase : null,
    live_summary: live?.kind === "public_summary" ? live.live_text : null,
    live_generation: live ? live.attempt_generation : null,
    live_seq: live ? live.accepted_seq : null,
    job_generation: row.attempt_generation,
  };
}

type MessageRowWithStepsJson = MessageRow & { public_steps_json?: string | null };

// 保存済みステップがある発言にだけ public_steps を付け、生の JSON は応答に残さない。
function attachPublicSteps(row: MessageRowWithStepsJson): MessageWithPublicSteps {
  const { public_steps_json: stepsJson, ...rest } = row;
  if (!stepsJson) return rest;
  const parsed = parseStoredPublicSteps(stepsJson);
  return parsed ? { ...rest, public_steps: parsed } : rest;
}

type OrderedSyncJobRow = SyncJobSnapshotRowWithGeneration & { created_at: string | null };

const syncTextEncoder = new TextEncoder();

function compareSyncSqliteText(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  // SQLite BINARY collation compares UTF-8 bytes, not locale/UTF-16 order.
  const left = syncTextEncoder.encode(a);
  const right = syncTextEncoder.encode(b);
  const len = Math.min(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (x !== y) return x - y;
  }
  return left.length - right.length;
}

const SELECT_SYNC_JOB_COLUMNS = `id, message_id, target_member_id, turn_seq, status, cancel_requested,
       attempt_generation,
       baton_source_type, baton_source_member_id, baton_source_job_id,
       result_message_id, error_code, error_message,
       started_at, ended_at, updated_at, created_at`;

// These are the actual batch statements; expose them for EXPLAIN against fixture D1.
export const conversationSyncPlanSql = {
  activeJobs: `SELECT ${SELECT_SYNC_JOB_COLUMNS}
           FROM ai_jobs INDEXED BY idx_ai_jobs_sync_active
           WHERE conversation_id = ?
             AND status IN (
               'queued', 'running', 'handoff',
               'waiting_approval', 'manual_review', 'unresumable', 'failed'
             )
           ORDER BY turn_seq ASC, created_at ASC, id ASC`,
  threadReplyCounts: `SELECT id AS conversation_id, root_message_id, reply_count
           FROM conversations
           WHERE parent_conversation_id = ? AND scope_type = 'thread'
           ORDER BY created_at ASC, id ASC`,
} as const;

const SELECT_CONVERSATION_WITH_PROJECT = `
  SELECT c.*, p.status AS project_status
  FROM conversations c
  LEFT JOIN projects p ON p.id = c.project_id
`;

const SELECT_MESSAGE_COLUMNS = `
  id, conversation_id, project_id, server_seq, turn_seq,
  sender_type, sender_member_id, content_md, delivery_status,
  job_id, structured_actions_json, quote_message_id, created_at, updated_at
`;

// message_public_steps と JOIN するクエリ用（created_at 等の曖昧さを避ける）。
const SELECT_MESSAGE_COLUMNS_QUALIFIED = SELECT_MESSAGE_COLUMNS.split(",")
  .map((column) => `messages.${column.trim()}`)
  .join(", ");

export function registerConversationRoutes(
  app: Hono<AppEnv>,
  { now = Date.now, newId = generateId }: ConversationRouteOptions = {},
): void {
  // POST /api/v1/conversations/main — main 会話の冪等な初期化
  app.post("/api/v1/conversations/main", async (c) => {
    const db = c.env.APP_DB;
    const timestampMs = now();
    const nowIso = new Date(timestampMs).toISOString();
    const candidateId = newId(timestampMs);

    const [, selected] = await db.batch([
      db
        .prepare(
          `INSERT INTO conversations (
             id, scope_type, project_id, parent_conversation_id, root_message_id,
             title, created_at, updated_at
           )
           SELECT ?, 'main', NULL, NULL, NULL, '', ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM conversations WHERE scope_type = 'main')`,
        )
        .bind(candidateId, nowIso, nowIso),
      db.prepare(
        `${SELECT_CONVERSATION_WITH_PROJECT}
         WHERE c.scope_type = 'main'
         ORDER BY c.created_at ASC, c.id ASC
         LIMIT 1`,
      ),
    ]);

    const row = (selected?.results[0] ?? null) as ConversationWithProjectRow | null;
    if (!row) {
      throw new Error("Failed to ensure main conversation");
    }
    return c.json(toConversationDetail(row), 200);
  });

  // GET /api/v1/conversations/main — main 会話取得
  app.get("/api/v1/conversations/main", async (c) => {
    const row = await c.env.APP_DB.prepare(
      `${SELECT_CONVERSATION_WITH_PROJECT}
       WHERE c.scope_type = 'main'
       ORDER BY c.created_at ASC, c.id ASC
       LIMIT 1`,
    ).first<ConversationWithProjectRow>();
    if (!row) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.json(toConversationDetail(row));
  });

  // GET /api/v1/conversations — 一覧（parent_conversation_id / project_id で絞込可能）
  app.get("/api/v1/conversations", async (c) => {
    if (c.req.query("view") === "thread-index-v1") {
      if (
        c.req.query("project_id") !== undefined ||
        c.req.query("parent_conversation_id") !== undefined
      )
        return invalid("view", "thread_index_has_fixed_scope");
      return readThreadIndex(c.env.APP_DB, now);
    }
    const parentId = c.req.query("parent_conversation_id");
    const projectId = c.req.query("project_id");
    const conditions: string[] = [];
    const binds: unknown[] = [];

    if (parentId !== undefined && parentId !== "") {
      conditions.push("c.parent_conversation_id = ?");
      binds.push(parentId);
    }
    if (projectId !== undefined && projectId !== "") {
      conditions.push("c.project_id = ?");
      binds.push(projectId);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const { results } = await c.env.APP_DB.prepare(
      `${SELECT_CONVERSATION_WITH_PROJECT}
       ${where}
       ORDER BY c.created_at ASC, c.id ASC`,
    )
      .bind(...binds)
      .all<ConversationWithProjectRow>();

    const conversations = results.map(toConversationDetail);
    return c.json({ conversations, items: conversations });
  });

  // GET /api/v1/conversations/:id — 会話詳細
  app.get("/api/v1/conversations/:id", async (c) => {
    const id = c.req.param("id");
    const row = await c.env.APP_DB.prepare(
      `${SELECT_CONVERSATION_WITH_PROJECT}
       WHERE c.id = ?`,
    )
      .bind(id)
      .first<ConversationWithProjectRow>();
    if (!row) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.json(toConversationDetail(row));
  });

  // POST /api/v1/conversations/:id/threads — スレッド分岐
  app.post("/api/v1/conversations/:id/threads", async (c) => {
    const input = await readInput(c.req.raw);
    const rootMessageId = input.root_message_id;
    if (typeof rootMessageId !== "string" || rootMessageId.trim().length === 0) {
      return invalid("root_message_id", "expected_nonempty_string");
    }

    const db = c.env.APP_DB;
    const parentId = c.req.param("id");
    const [parentRes, rootRes] = await db.batch([
      db.prepare(`${SELECT_CONVERSATION_WITH_PROJECT} WHERE c.id = ?`).bind(parentId),
      db
        .prepare(
          `SELECT id, conversation_id, sender_type, delivery_status, content_md
           FROM messages WHERE id = ?`,
        )
        .bind(rootMessageId),
    ]);

    const parent = (parentRes?.results[0] ?? null) as ConversationWithProjectRow | null;
    if (!parent) {
      return c.json({ error: "not_found" }, 404);
    }
    if (parent.scope_type !== "main" && parent.scope_type !== "project_stream") {
      return c.json({ error: "root_not_branchable" }, 409);
    }

    const rootMsg = (rootRes?.results[0] ?? null) as {
      id: string;
      conversation_id: string;
      sender_type: string;
      delivery_status: string;
      content_md: string;
    } | null;
    const branchable =
      rootMsg !== null &&
      rootMsg.conversation_id === parentId &&
      ((rootMsg.sender_type === "user" && rootMsg.delivery_status === "accepted") ||
        (rootMsg.sender_type === "ai_member" && rootMsg.delivery_status === "completed"));
    if (!branchable) {
      return c.json({ error: "root_not_branchable" }, 409);
    }

    const title = deriveThreadTitle(rootMsg.content_md);
    const timestampMs = now();
    const nowIso = new Date(timestampMs).toISOString();
    const threadId = newId(timestampMs);

    const [insertRes, selectRes] = await db.batch([
      db
        .prepare(
          `INSERT INTO conversations (
             id, scope_type, project_id, parent_conversation_id, root_message_id,
             title, created_at, updated_at
           )
           SELECT ?, 'thread', p.project_id, p.id, m.id, ?, ?, ?
           FROM conversations p
           JOIN messages m ON m.id = ? AND m.conversation_id = p.id
           WHERE p.id = ?
             AND p.scope_type IN ('main', 'project_stream')
             AND p.is_archived = 0
             AND (
               p.project_id IS NULL
               OR EXISTS (
                 SELECT 1 FROM projects pr WHERE pr.id = p.project_id AND pr.status = 'active'
               )
             )
             AND (
               (m.sender_type = 'user' AND m.delivery_status = 'accepted')
               OR (m.sender_type = 'ai_member' AND m.delivery_status = 'completed')
             )
             AND NOT EXISTS (
               SELECT 1 FROM conversations existing
               WHERE existing.scope_type = 'thread' AND existing.root_message_id = ?
             )`,
        )
        .bind(threadId, title, nowIso, nowIso, rootMessageId, parentId, rootMessageId),
      db
        .prepare(
          `${SELECT_CONVERSATION_WITH_PROJECT}
           WHERE c.scope_type = 'thread' AND c.root_message_id = ?
           ORDER BY c.created_at ASC, c.id ASC
           LIMIT 1`,
        )
        .bind(rootMessageId),
    ]);

    const threadRow = (selectRes?.results[0] ?? null) as ConversationWithProjectRow | null;
    if (insertRes?.meta.changes === 1 && threadRow) {
      // 子会話の新規作成が確定したので、スレッド一覧にエントリが増える親会話を通知する。
      try {
        await notifyConversationChanged(c.env, [parentId]);
      } catch {
        // 通知経路の失敗は確定済みの業務応答へ波及させない。
      }
      return c.json(toConversationDetail(threadRow), 201);
    }
    if (threadRow) {
      return c.json(toConversationDetail(threadRow), 200);
    }

    // 未作成・未存在の理由を再照合する（アーカイブ競合など）
    const latestParent = await db
      .prepare(`${SELECT_CONVERSATION_WITH_PROJECT} WHERE c.id = ?`)
      .bind(parentId)
      .first<ConversationWithProjectRow>();
    if (!latestParent) {
      return c.json({ error: "not_found" }, 404);
    }
    if (latestParent.is_archived !== 0 || latestParent.project_status === "archived") {
      return c.json({ error: "conversation_archived" }, 409);
    }
    return c.json({ error: "root_not_branchable" }, 409);
  });

  // POST /api/v1/conversations/:id/archive — スレッドのアーカイブ切替
  app.post("/api/v1/conversations/:id/archive", async (c) => {
    const input = await readInput(c.req.raw);
    const isArchived = input.is_archived;
    if (typeof isArchived !== "boolean") {
      return invalid("is_archived", "expected_boolean");
    }

    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const existing = await db
      .prepare(`${SELECT_CONVERSATION_WITH_PROJECT} WHERE c.id = ?`)
      .bind(id)
      .first<ConversationWithProjectRow>();
    if (!existing) {
      return c.json({ error: "not_found" }, 404);
    }
    if (existing.scope_type !== "thread") {
      return c.json({ error: "not_archivable" }, 409);
    }

    const nowIso = new Date(now()).toISOString();
    const [, updatedRes] = await db.batch([
      db
        .prepare(
          `UPDATE conversations
           SET is_archived = ?, updated_at = ${nextUpdatedAtSql}
           WHERE id = ? AND scope_type = 'thread'`,
        )
        .bind(isArchived ? 1 : 0, nowIso, id),
      db.prepare(`${SELECT_CONVERSATION_WITH_PROJECT} WHERE c.id = ?`).bind(id),
    ]);
    const updated = (updatedRes?.results[0] ?? null) as ConversationWithProjectRow | null;
    if (!updated) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.json(toConversationDetail(updated), 200);
  });

  // GET /api/v1/conversations/:id/sync — 適応型同期（単一読み取り境界）
  app.get("/api/v1/conversations/:id/sync", async (c) => {
    const id = c.req.param("id");
    const afterSeq = parseNonNegativeIntParam(c.req.query("after_seq"), "after_seq", 0);
    const visibleTurnSeqs = parseVisibleTurnSeqs(c.req.query("visible_turn_seqs"));
    const visibleTurnsUnion =
      visibleTurnSeqs.length > 0 ? "UNION SELECT value FROM json_each(?)" : "";
    const visibleTurnsBinds = visibleTurnSeqs.length > 0 ? [JSON.stringify(visibleTurnSeqs)] : [];
    const db = c.env.APP_DB;

    const [convRes, msgRes, activeJobsRes, pageJobsRes, threadCountsRes, progressRes] =
      await db.batch([
        db
          .prepare("SELECT id, last_server_seq, b9_revision FROM conversations WHERE id = ?")
          .bind(id),
        db
          .prepare(
            `SELECT ${SELECT_MESSAGE_COLUMNS_QUALIFIED}, message_public_steps.steps_json AS public_steps_json
           FROM messages
           LEFT JOIN message_public_steps ON message_public_steps.message_id = messages.id
           WHERE conversation_id = ?
             AND server_seq > ?
             AND server_seq <= (SELECT last_server_seq FROM conversations WHERE id = ?)
           ORDER BY server_seq ASC
           LIMIT ?`,
          )
          .bind(id, afterSeq, id, SYNC_PAGE_LIMIT + 1),
        db.prepare(conversationSyncPlanSql.activeJobs).bind(id),
        db
          .prepare(
            `SELECT ${SELECT_SYNC_JOB_COLUMNS}
           FROM ai_jobs
           WHERE conversation_id = ?
             AND turn_seq IN (
               SELECT DISTINCT turn_seq FROM (
                 SELECT turn_seq FROM messages
                 WHERE conversation_id = ?
                   AND server_seq > ?
                   AND server_seq <= (SELECT last_server_seq FROM conversations WHERE id = ?)
                 ORDER BY server_seq ASC
                 LIMIT ?
               )
               ${visibleTurnsUnion}
             )
           ORDER BY turn_seq ASC, created_at ASC, id ASC`,
          )
          .bind(id, id, afterSeq, id, SYNC_PAGE_LIMIT, ...visibleTurnsBinds),
        db.prepare(conversationSyncPlanSql.threadReplyCounts).bind(id),
        db
          .prepare(
            `SELECT p.job_id AS job_id, p.attempt_generation AS attempt_generation, p.accepted_seq AS accepted_seq, p.kind AS kind, p.phase AS phase, p.live_text AS live_text
           FROM job_live_progress p
           JOIN ai_jobs j ON j.id = p.job_id AND p.attempt_generation = j.attempt_generation
           WHERE j.conversation_id = ?`,
          )
          .bind(id),
      ]);

    const conv = (convRes?.results[0] ?? null) as {
      id: string;
      last_server_seq: number;
      b9_revision: number;
    } | null;
    if (!conv) {
      return c.json({ error: "not_found" }, 404);
    }

    const boundarySeq = conv.last_server_seq;
    const jobsById = new Map<string, OrderedSyncJobRow>();
    for (const job of (activeJobsRes?.results ?? []) as OrderedSyncJobRow[]) {
      jobsById.set(job.id, job);
    }
    for (const job of (pageJobsRes?.results ?? []) as OrderedSyncJobRow[]) {
      jobsById.set(job.id, job);
    }
    const rawJobs = [...jobsById.values()].sort(
      (a, b) =>
        a.turn_seq - b.turn_seq ||
        compareSyncSqliteText(a.created_at, b.created_at) ||
        compareSyncSqliteText(a.id, b.id),
    );
    const summary = computeSyncSummary(rawJobs);
    const progressByJobId = new Map<string, JobLiveProgressRowWithMeta>();
    for (const row of (progressRes?.results ?? []) as JobLiveProgressRowWithMeta[]) {
      progressByJobId.set(row.job_id, row);
    }
    const jobSnapshot = rawJobs.map((row) => toJobSnapshot(row, progressByJobId.get(row.id)));
    const threadReplyCounts = (threadCountsRes?.results ?? []) as ThreadReplyCountEntry[];

    if (afterSeq > boundarySeq) {
      return c.json({
        conversation_id: id,
        boundary_seq: boundarySeq,
        applied_last_seq: null,
        has_more: false,
        reset_required: true,
        messages: [],
        job_snapshot: jobSnapshot,
        summary,
        thread_reply_counts: threadReplyCounts,
        b9_revision: conv.b9_revision,
      });
    }

    const fetchedMessages = (msgRes?.results ?? []) as MessageRowWithStepsJson[];
    const hasMore = fetchedMessages.length > SYNC_PAGE_LIMIT;
    const pageMessages = (
      hasMore ? fetchedMessages.slice(0, SYNC_PAGE_LIMIT) : fetchedMessages
    ).map(attachPublicSteps);
    const appliedLastSeq = hasMore
      ? (pageMessages[pageMessages.length - 1]?.server_seq ?? afterSeq)
      : boundarySeq;

    return c.json({
      conversation_id: id,
      boundary_seq: boundarySeq,
      applied_last_seq: appliedLastSeq,
      has_more: hasMore,
      reset_required: false,
      messages: pageMessages.map(safeSystemMessage),
      job_snapshot: jobSnapshot,
      summary,
      thread_reply_counts: threadReplyCounts,
      b9_revision: conv.b9_revision,
    });
  });

  // GET /api/v1/conversations/:id/messages — 過去ページ取得（同期カーソル非干渉）
  app.get("/api/v1/conversations/:id/messages", async (c) => {
    const id = c.req.param("id");
    const rawBeforeSeq = c.req.query("before_seq");
    if (rawBeforeSeq === undefined || rawBeforeSeq === "") {
      return invalid("before_seq", "required");
    }
    const beforeSeq = parseNonNegativeIntParam(rawBeforeSeq, "before_seq", 0);
    const limit = parseBoundedIntParam(
      c.req.query("limit"),
      "limit",
      MESSAGES_DEFAULT_LIMIT,
      1,
      MESSAGES_MAX_LIMIT,
    );

    const db = c.env.APP_DB;
    const [convRes, msgRes] = await db.batch([
      db.prepare("SELECT id FROM conversations WHERE id = ?").bind(id),
      db
        .prepare(
          `SELECT ${SELECT_MESSAGE_COLUMNS_QUALIFIED}, message_public_steps.steps_json AS public_steps_json
           FROM messages
           LEFT JOIN message_public_steps ON message_public_steps.message_id = messages.id
           WHERE conversation_id = ? AND server_seq < ?
           ORDER BY server_seq DESC
           LIMIT ?`,
        )
        .bind(id, beforeSeq, limit + 1),
    ]);

    if (!convRes?.results[0]) {
      return c.json({ error: "not_found" }, 404);
    }

    const rows = (msgRes?.results ?? []) as MessageRowWithStepsJson[];
    const hasMore = rows.length > limit;
    const messages = (hasMore ? rows.slice(0, limit) : rows).reverse().map(attachPublicSteps);

    return c.json({
      conversation_id: id,
      messages: messages.map(safeSystemMessage),
      has_more: hasMore,
    });
  });

  // GET /api/v1/conversations/:id/messages/around/:messageId — 起点周辺取得
  app.get("/api/v1/conversations/:id/messages/around/:messageId", async (c) => {
    const id = c.req.param("id");
    const messageId = c.req.param("messageId");
    const radius = parseBoundedIntParam(
      c.req.query("radius"),
      "radius",
      AROUND_DEFAULT_RADIUS,
      0,
      AROUND_MAX_RADIUS,
    );

    const db = c.env.APP_DB;
    const [convRes, anchorRes, beforeRes, afterRes] = await db.batch([
      db.prepare("SELECT id FROM conversations WHERE id = ?").bind(id),
      db
        .prepare(
          `SELECT ${SELECT_MESSAGE_COLUMNS}
           FROM messages
           WHERE conversation_id = ? AND id = ?`,
        )
        .bind(id, messageId),
      db
        .prepare(
          `SELECT ${SELECT_MESSAGE_COLUMNS}
           FROM messages
           WHERE conversation_id = ?
             AND server_seq < (
               SELECT server_seq FROM messages WHERE conversation_id = ? AND id = ?
             )
           ORDER BY server_seq DESC
           LIMIT ?`,
        )
        .bind(id, id, messageId, radius),
      db
        .prepare(
          `SELECT ${SELECT_MESSAGE_COLUMNS}
           FROM messages
           WHERE conversation_id = ?
             AND server_seq > (
               SELECT server_seq FROM messages WHERE conversation_id = ? AND id = ?
             )
           ORDER BY server_seq ASC
           LIMIT ?`,
        )
        .bind(id, id, messageId, radius),
    ]);

    if (!convRes?.results[0]) {
      return c.json({ error: "not_found" }, 404);
    }
    const anchor = (anchorRes?.results[0] ?? null) as MessageRow | null;
    if (!anchor) {
      return c.json({ error: "not_found" }, 404);
    }

    const beforeRows = ((beforeRes?.results ?? []) as MessageRow[]).reverse();
    const afterRows = (afterRes?.results ?? []) as MessageRow[];

    return c.json({
      conversation_id: id,
      anchor_message_id: anchor.id,
      anchor_seq: anchor.server_seq,
      messages: [...beforeRows, anchor, ...afterRows].map(safeSystemMessage),
    });
  });

  // GET /api/v1/conversations/:id/messages/:messageId — 特定行取得
  app.get("/api/v1/conversations/:id/messages/:messageId", async (c) => {
    const id = c.req.param("id");
    const messageId = c.req.param("messageId");
    const row = await c.env.APP_DB.prepare(
      `SELECT ${SELECT_MESSAGE_COLUMNS}
       FROM messages
       WHERE conversation_id = ? AND id = ?`,
    )
      .bind(id, messageId)
      .first<MessageRow>();
    if (!row) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.json(safeSystemMessage(row));
  });

  async function queryThreadRepliesSubsequentPage(
    db: D1Database,
    {
      projectId,
      rawBoundaryToken,
      rawCursor,
      limit,
    }: {
      projectId: string;
      rawBoundaryToken: string;
      rawCursor?: string;
      limit: number;
    },
  ): Promise<Response> {
    const boundary = parseBoundaryToken(rawBoundaryToken, projectId);
    const cursor = rawCursor ? parseRepliesCursor(rawCursor) : null;
    if (cursor && cursor.boundary_id !== boundary.boundary_id) {
      return Response.json({ error: "cursor_boundary_mismatch" }, { status: 400 });
    }

    const projRow = await db
      .prepare("SELECT id FROM projects WHERE id = ?")
      .bind(projectId)
      .first<{ id: string }>();
    if (!projRow) {
      return Response.json({ error: "not_found" }, { status: 404 });
    }

    if (Object.keys(boundary.threads).length === 0) {
      return Response.json({
        project_id: projectId,
        items: [],
        boundary_token: rawBoundaryToken,
        next_cursor: null,
        has_more: false,
      });
    }

    const cursorClause = cursor
      ? `AND (
           m.created_at < ?
           OR (m.created_at = ? AND m.conversation_id > ?)
           OR (m.created_at = ? AND m.conversation_id = ? AND m.server_seq < ?)
         )`
      : "";
    const cursorBinds = cursor
      ? [
          cursor.created_at,
          cursor.created_at,
          cursor.conversation_id,
          cursor.created_at,
          cursor.conversation_id,
          cursor.server_seq,
        ]
      : [];

    const { results } = await db
      .prepare(
        `SELECT m.id, m.conversation_id, m.project_id, m.server_seq, m.turn_seq,
                m.sender_type, m.sender_member_id, m.content_md, m.delivery_status,
                m.job_id, m.created_at, m.updated_at,
                c.title AS thread_title, c.is_archived AS thread_is_archived,
                c.root_message_id
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         JOIN json_each(?) AS b ON b.key = m.conversation_id AND m.server_seq <= b.value
         WHERE m.project_id = ?
           AND c.scope_type = 'thread'
           AND (
             (m.sender_type = 'user' AND m.delivery_status = 'accepted')
             OR (m.sender_type = 'ai_member' AND m.delivery_status IN ('completed', 'cancelled'))
           )
           ${cursorClause}
         ORDER BY m.created_at DESC, m.conversation_id ASC, m.server_seq DESC
         LIMIT ?`,
      )
      .bind(JSON.stringify(boundary.threads), projectId, ...cursorBinds, limit + 1)
      .all<ThreadReplyListRow>();

    const hasMore = results.length > limit;
    const items = hasMore ? results.slice(0, limit) : results;
    const lastItem = items[items.length - 1];
    const nextCursor =
      hasMore && lastItem
        ? encodeBase64Url({
            boundary_id: boundary.boundary_id,
            created_at: lastItem.created_at,
            conversation_id: lastItem.conversation_id,
            server_seq: lastItem.server_seq,
          } satisfies ThreadRepliesCursor)
        : null;

    return Response.json({
      project_id: projectId,
      items,
      boundary_token: rawBoundaryToken,
      next_cursor: nextCursor,
      has_more: hasMore,
    });
  }

  // POST /api/v1/projects/:projectId/thread-replies/query — S11 後続ページ取得（正規経路）
  app.post("/api/v1/projects/:projectId/thread-replies/query", async (c) => {
    const projectId = c.req.param("projectId");
    const input = await readInput(c.req.raw);
    const rawBoundaryToken = input.boundary_token;
    if (typeof rawBoundaryToken !== "string" || rawBoundaryToken.trim().length === 0) {
      return invalid("boundary_token", "expected_nonempty_string");
    }

    const rawCursorValue = input.cursor;
    let rawCursor: string | undefined;
    if (rawCursorValue !== undefined && rawCursorValue !== null && rawCursorValue !== "") {
      if (typeof rawCursorValue !== "string") {
        return invalid("cursor", "expected_string");
      }
      rawCursor = rawCursorValue;
    }

    const rawLimitValue = input.limit;
    let limit = THREAD_REPLIES_DEFAULT_LIMIT;
    if (rawLimitValue !== undefined && rawLimitValue !== null) {
      if (
        typeof rawLimitValue !== "number" ||
        !Number.isSafeInteger(rawLimitValue) ||
        rawLimitValue < 1 ||
        rawLimitValue > THREAD_REPLIES_MAX_LIMIT
      ) {
        return invalid("limit", `expected_integer_between_1_and_${THREAD_REPLIES_MAX_LIMIT}`);
      }
      limit = rawLimitValue;
    }

    return queryThreadRepliesSubsequentPage(c.env.APP_DB, {
      projectId,
      rawBoundaryToken,
      rawCursor,
      limit,
    });
  });

  // GET /api/v1/projects/:projectId/thread-replies — S11 プロジェクト内スレッド返信一覧
  app.get("/api/v1/projects/:projectId/thread-replies", async (c) => {
    const projectId = c.req.param("projectId");
    const limit = parseBoundedIntParam(
      c.req.query("limit"),
      "limit",
      THREAD_REPLIES_DEFAULT_LIMIT,
      1,
      THREAD_REPLIES_MAX_LIMIT,
    );
    const rawBoundaryToken = c.req.query("boundary_token");
    const rawCursor = c.req.query("cursor");
    if (
      rawCursor !== undefined &&
      rawCursor !== "" &&
      (!rawBoundaryToken || rawBoundaryToken === "")
    ) {
      return invalid("boundary_token", "required_when_cursor_provided");
    }

    const db = c.env.APP_DB;

    if (!rawBoundaryToken) {
      const [projRes, threadsRes, itemsRes] = await db.batch([
        db.prepare("SELECT id FROM projects WHERE id = ?").bind(projectId),
        db
          .prepare(
            `SELECT id, last_server_seq FROM conversations
             WHERE project_id = ? AND scope_type = 'thread'
             ORDER BY id ASC`,
          )
          .bind(projectId),
        db
          .prepare(
            `SELECT m.id, m.conversation_id, m.project_id, m.server_seq, m.turn_seq,
                    m.sender_type, m.sender_member_id, m.content_md, m.delivery_status,
                    m.job_id, m.created_at, m.updated_at,
                    c.title AS thread_title, c.is_archived AS thread_is_archived,
                    c.root_message_id
             FROM messages m
             JOIN conversations c ON c.id = m.conversation_id
             WHERE m.project_id = ?
               AND c.scope_type = 'thread'
               AND m.server_seq <= c.last_server_seq
               AND (
                 (m.sender_type = 'user' AND m.delivery_status = 'accepted')
                 OR (m.sender_type = 'ai_member' AND m.delivery_status IN ('completed', 'cancelled'))
               )
             ORDER BY m.created_at DESC, m.conversation_id ASC, m.server_seq DESC
             LIMIT ?`,
          )
          .bind(projectId, limit + 1),
      ]);

      if (!projRes?.results[0]) {
        return c.json({ error: "not_found" }, 404);
      }

      const threads = (threadsRes?.results ?? []) as Array<{
        id: string;
        last_server_seq: number;
      }>;
      const threadMap: Record<string, number> = {};
      for (const t of threads) {
        threadMap[t.id] = t.last_server_seq;
      }
      const boundaryId = crypto.randomUUID();
      const boundaryToken = encodeBase64Url({
        v: 1,
        boundary_id: boundaryId,
        project_id: projectId,
        threads: threadMap,
      } satisfies ThreadRepliesBoundaryToken);

      const rows = (itemsRes?.results ?? []) as ThreadReplyListRow[];
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const lastItem = items[items.length - 1];
      const nextCursor =
        hasMore && lastItem
          ? encodeBase64Url({
              boundary_id: boundaryId,
              created_at: lastItem.created_at,
              conversation_id: lastItem.conversation_id,
              server_seq: lastItem.server_seq,
            } satisfies ThreadRepliesCursor)
          : null;

      return c.json({
        project_id: projectId,
        items,
        boundary_token: boundaryToken,
        next_cursor: nextCursor,
        has_more: hasMore,
      });
    }

    // 後続ページ（互換経路）：境界トークン＋キーセットカーソル
    return queryThreadRepliesSubsequentPage(db, {
      projectId,
      rawBoundaryToken,
      rawCursor: rawCursor && rawCursor !== "" ? rawCursor : undefined,
      limit,
    });
  });
}
