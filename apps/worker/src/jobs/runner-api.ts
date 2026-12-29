import {
  calculateJobCompletedExp,
  computeHistoryCutoffServerSeq,
  computeHistoryFingerprint,
  defaultWebCryptoSha256Hex,
  EXP_REWARDS,
  extendHistoryFingerprint,
  type HistoryMessage,
  isHistoryEligible,
  isTerminalJobStatus,
  type JobReportConflictReason,
  selectConfirmedHistoryMessages,
} from "@ai-chat-app/shared";
import type { Hono } from "hono";
import { assembleAuxiliaryContext } from "../conversations/auxiliary-context";
import { notifyConversationTargets } from "../conversations/notify-targets";
import { incrementThreadReplyCountStatement } from "../conversations/reply-count";
import {
  buildAiArtifactInsertStatements,
  buildArtifactBaseGuard,
  COMPLETE_ARTIFACT_DOC_STATUSES,
  validateArtifactBase,
} from "../documents/artifact";
import type { CompleteArtifact, CompleteArtifactDocStatus } from "../documents/types";
import type { AppEnv, WorkerEnv } from "../env";
import {
  buildExpCreditStatements,
  buildLinkedTaskCompletedExpStatements,
  type ExpCredit,
} from "../exp";
import {
  buildClaimLessonPresentationStatement,
  buildClaimLessonRecheckStatement,
  buildClaimLessonSelectionStatement,
} from "../lessons/usage";
import { LIVE_PROGRESS_INTERVAL_MS, resolveLiveProgressMode } from "../live-progress";
import type { BudgetTracker } from "../observability/budget";
import {
  explanation,
  knownCode,
  publicCode,
  safeBreakdown,
  safeFailureDiagnostic,
} from "../observability/diagnostics";
import {
  asInput,
  invalid,
  newId,
  optionalString,
  readInput,
  requiredString,
} from "../settings/members";
import { selectTaskListVersionStatement } from "../tasks/list-versions";
import {
  type OrganizeContextTask,
  parseTaskOrganizeRequest,
  type TaskOrganizeContext,
  validateAndNormalizeProposal,
} from "../tasks/organize-proposal";
import { notifyConversationChanged, notifyLiveClear } from "../web-sync-notify";
import type { RouteOptions } from "./acceptance";
import { processPendingHandoffs } from "./baton";
import { normalizePublicSteps, readPublicSteps, serializePublicSteps } from "./public-steps";
import { getJobCommitHandler, type JobCommitHandler } from "./registry";
import {
  actualSecExprSql,
  addTotalActiveSecStatement,
  arrivalRecordStatement,
  classifyReportConflict,
  computeActualSec,
  type GenerationGuard,
  generationGuard,
  generationGuardNoCancel,
  getJob,
  type JobRow,
  nextUpdatedAtSql,
} from "./shared";

type Input = Awaited<ReturnType<typeof readInput>>;

type Ownership = {
  leaseToken: string;
  generation: number;
};

type Provider = {
  provider_key: string;
  adapter_type: string;
  supports_server_session: number;
};

type ReusableSession = {
  id: string;
  provider_session_id: string;
  synced_history_fingerprint: string | null;
  synced_through_turn_seq: number | null;
  synced_through_server_seq: number | null;
};

type DeltaCapability = "append" | "empty_only";
type HistoryTransfer = {
  mode: "delta_verified";
  synced_fingerprint: string;
  synced_through_turn_seq: number;
  synced_through_server_seq: number;
  base_fingerprint: string;
  base_entry_ids: string[];
  delta_entry_count: number;
  full_entry_count: number;
};
type ClaimAudit = {
  history_transfer_mode: string | null;
  history_delta_entry_count: number | null;
  history_full_entry_count: number | null;
};

const path = "/api/v1/runner/jobs";
const leaseMs = 60_000;
const firstFailureDelayMs = 60_000;
const laterFailureDelayMs = 300_000;
const ownedRunning = "id = ? AND status = 'running' AND lease_token = ? AND attempt_generation = ?";

function readOwnership(input: Input): Ownership {
  const generation = input.attempt_generation;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
    return invalid("attempt_generation", "expected_positive_integer");
  }
  return { leaseToken: requiredString(input, "lease_token"), generation };
}

function ownsRunning(job: JobRow | null, { leaseToken, generation }: Ownership): job is JobRow {
  return (
    job?.status === "running" &&
    job.lease_token === leaseToken &&
    job.attempt_generation === generation
  );
}

function conflict(reason: JobReportConflictReason): Response {
  return Response.json({ error: "conflict", reason }, { status: 409 });
}

function reportConflict(
  job: JobRow | null,
  { generation, leaseToken }: Ownership,
  fallback: JobReportConflictReason = "already_disposed",
): Response {
  return conflict(classifyReportConflict(job, generation, leaseToken) ?? fallback);
}

function nullableString(input: Input, field: string): string | null | undefined {
  return input[field] === null ? null : optionalString(input, field);
}

function optionalBoolean(input: Input, field: string): boolean | undefined {
  const value = input[field];
  if (value === undefined || typeof value === "boolean") return value;
  return invalid(field, "expected_boolean");
}

function tokenCount(input: Input, field: string): number | null | undefined {
  const value = input[field];
  if (value === undefined || value === null) return value;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return invalid(`session_outcome.usage.${field}`, "expected_nonnegative_integer");
  }
  return value;
}

function observationField(input: Input, key: string, allowed: readonly string[]) {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value === "string" && allowed.includes(value)) return value;
  return invalid(`session_outcome.${key}`, "invalid_value");
}

function readSessionOutcome(raw: unknown) {
  const input = asInput(raw, "session_outcome");
  const usage = input.usage == null ? input.usage : asInput(input.usage, "session_outcome.usage");
  if (usage) {
    for (const key of Object.keys(usage)) {
      if (
        ![
          "input_tokens",
          "output_tokens",
          "thinking_tokens",
          "total_tokens",
          "cached_tokens",
        ].includes(key)
      ) {
        return invalid(`session_outcome.usage.${key}`, "unknown_field");
      }
    }
  }

  const form = observationField(input, "adapter_start_form", ["continued", "resumed", "fresh"]);
  const reason = observationField(input, "adapter_start_reason", [
    "no_record",
    "not_reusable",
    "history_mismatch",
    "resume_failed",
  ]);
  if (form !== undefined && form !== "fresh" && reason !== undefined) {
    return invalid("session_outcome.adapter_start_reason", "unexpected_for_start_form");
  }

  // JSON.stringify は undefined を省略し、明示された null を保持する。
  const outcome = {
    mode: requiredString(input, "mode"),
    provider_session_id: nullableString(input, "provider_session_id"),
    discard_session_id: nullableString(input, "discard_session_id"),
    actual_model: nullableString(input, "actual_model"),
    actual_effort: nullableString(input, "actual_effort"),
    observed_model: nullableString(input, "observed_model"),
    usage:
      usage == null
        ? usage
        : {
            input_tokens: tokenCount(usage, "input_tokens"),
            output_tokens: tokenCount(usage, "output_tokens"),
            thinking_tokens: tokenCount(usage, "thinking_tokens"),
            total_tokens: tokenCount(usage, "total_tokens"),
            ...(usage.cached_tokens === undefined
              ? {}
              : { cached_tokens: tokenCount(usage, "cached_tokens") }),
          },
    // 旧形式では省略する。追加キーの順序も Runner の完了ハッシュ入力と合わせる。
    ...(form === undefined ? {} : { adapter_start_form: form }),
    ...(reason === undefined ? {} : { adapter_start_reason: reason }),
  };
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(outcome, key)) {
      return invalid(`session_outcome.${key}`, "unknown_field");
    }
  }
  return outcome;
}

type SessionOutcome = ReturnType<typeof readSessionOutcome>;

function readCompleteArtifact(raw: unknown): CompleteArtifact | null {
  if (raw === undefined || raw === null) return null;
  const input = asInput(raw, "payload.artifact");
  const allowedKeys = new Set([
    "title",
    "content_md",
    "doc_status",
    "base_document_id",
    "base_document_revision",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      return invalid(`payload.artifact.${key}`, "unknown_field");
    }
  }

  const rawTitle = input.title;
  if (typeof rawTitle !== "string" || rawTitle.trim().length === 0) {
    return invalid("payload.artifact.title", "expected_nonempty_string");
  }
  const rawContent = input.content_md;
  if (typeof rawContent !== "string") {
    return invalid("payload.artifact.content_md", "expected_string");
  }
  const rawStatus = input.doc_status;
  let docStatus: CompleteArtifactDocStatus = "draft";
  if (rawStatus !== undefined) {
    if (
      typeof rawStatus !== "string" ||
      !(COMPLETE_ARTIFACT_DOC_STATUSES as readonly string[]).includes(rawStatus)
    ) {
      return invalid("payload.artifact.doc_status", "invalid_doc_status");
    }
    docStatus = rawStatus as CompleteArtifactDocStatus;
  }

  const rawBaseId = input.base_document_id;
  let baseDocumentId: string | null = null;
  if (rawBaseId !== undefined && rawBaseId !== null) {
    if (typeof rawBaseId !== "string" || rawBaseId.trim().length === 0) {
      return invalid("payload.artifact.base_document_id", "expected_nonempty_string_or_null");
    }
    baseDocumentId = rawBaseId.trim();
  }

  const rawBaseRev = input.base_document_revision;
  let baseDocumentRevision: number | null = null;
  if (rawBaseRev !== undefined && rawBaseRev !== null) {
    if (typeof rawBaseRev !== "number" || !Number.isSafeInteger(rawBaseRev) || rawBaseRev < 1) {
      return invalid(
        "payload.artifact.base_document_revision",
        "expected_positive_integer_or_null",
      );
    }
    baseDocumentRevision = rawBaseRev;
  }

  if (baseDocumentId === null && baseDocumentRevision !== null) {
    return invalid(
      "payload.artifact.base_document_revision",
      "base_document_revision_requires_base_document_id",
    );
  }
  if (docStatus !== "proposal" && baseDocumentId !== null) {
    return invalid("payload.artifact.base_document_id", "base_document_id_requires_proposal");
  }
  if (docStatus === "proposal" && baseDocumentId !== null && baseDocumentRevision === null) {
    return invalid("payload.artifact.base_document_revision", "base_document_revision_required");
  }

  return {
    title: rawTitle.trim(),
    content_md: rawContent,
    doc_status: docStatus,
    base_document_id: baseDocumentId,
    base_document_revision: baseDocumentRevision,
  };
}

function readProvider(db: D1Database, id: string): Promise<Provider | null> {
  return db
    .prepare(
      "SELECT provider_key, adapter_type, supports_server_session FROM ai_providers WHERE id = ?",
    )
    .bind(id)
    .first<Provider>();
}

async function readHistory(
  db: D1Database,
  job: JobRow,
  onMeta?: (rowsRead: number, rowsWritten: number) => void,
): Promise<HistoryMessage[]> {
  const { results, meta } = await db
    .prepare(
      `SELECT id, turn_seq, server_seq, sender_type, sender_member_id, delivery_status, content_md
     FROM messages WHERE conversation_id = ? AND (turn_seq < ? OR id = ?)
     ORDER BY turn_seq, server_seq`,
    )
    .bind(job.conversation_id, job.history_cutoff_turn_seq ?? job.turn_seq, job.message_id)
    .all<HistoryMessage>();
  onMeta?.(meta.rows_read ?? 0, meta.rows_written ?? 0);
  return results;
}

// complete の読み取りは result_commit の実績として計上する（.first() は meta を返さないため
// batch 経由で読む）。budget がない場合は従来の読み取りと同一。
async function countedJob(
  db: D1Database,
  id: string,
  budget?: BudgetTracker,
): Promise<JobRow | null> {
  if (!budget) return getJob(db, id);
  const [result] = await db.batch<JobRow>([
    db.prepare("SELECT * FROM ai_jobs WHERE id = ?").bind(id),
  ]);
  budget.recordD1("result_commit", result?.meta.rows_read ?? 0, result?.meta.rows_written ?? 0);
  return result?.results[0] ?? null;
}

async function countedProvider(
  db: D1Database,
  id: string,
  budget?: BudgetTracker,
): Promise<Provider | null> {
  if (!budget) return readProvider(db, id);
  const [result] = await db.batch<Provider>([
    db
      .prepare(
        "SELECT provider_key, adapter_type, supports_server_session FROM ai_providers WHERE id = ?",
      )
      .bind(id),
  ]);
  budget.recordD1("result_commit", result?.meta.rows_read ?? 0, result?.meta.rows_written ?? 0);
  return result?.results[0] ?? null;
}

// 候補取得と確定バッチで同じ条件を使用する。heartbeat や別候補の claim とも競合する。
const claimable = `
  j.cancel_requested = 0
  AND (j.status = 'queued' OR (
    j.status = 'running' AND j.lease_expires_at <= ?
    AND j.retry_policy = 'at_least_once' AND j.attempt_generation < j.max_attempts
  ))
  AND NOT EXISTS (
    SELECT 1 FROM ai_jobs prior
    WHERE prior.conversation_id = j.conversation_id AND prior.turn_seq < j.turn_seq
      AND prior.status IN ('queued', 'running', 'handoff', 'waiting_approval', 'manual_review')
  )
  AND NOT EXISTS (
    SELECT 1 FROM ai_jobs active
    WHERE active.conversation_id = j.conversation_id
      AND active.target_member_id = j.target_member_id AND active.id <> j.id
      AND active.status = 'running' AND active.lease_expires_at > ?
  )`;

const latestSession = `
  SELECT id FROM ai_execution_sessions
  WHERE conversation_id = ? AND member_id = ?
  ORDER BY updated_at DESC, id DESC LIMIT 1`;

const reusableSession = `
  id = (${latestSession})
  AND continuity_state = 'clean' AND in_flight_job_id IS NULL
  AND provider_session_id IS NOT NULL
  AND effective_config_hash = ? AND runtime_env_id = ?`;

function invalidateAttemptSessions(
  db: D1Database,
  job: JobRow,
  guard: GenerationGuard,
  nowIso: string,
  state: "dirty_uncommitted" | "unresumable",
  reason: string,
  includeLinkedSession = false,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE ai_execution_sessions
     SET continuity_state = ?, invalidated_reason = ?, in_flight_job_id = NULL,
         in_flight_generation = NULL, updated_at = ${nextUpdatedAtSql}
     WHERE (in_flight_job_id = ? OR (? = 1 AND id = ?)) AND ${guard.sql}`,
    )
    .bind(
      state,
      reason,
      nowIso,
      job.id,
      Number(includeLinkedSession),
      job.execution_session_id,
      ...guard.binds,
    );
}

async function clearLiveProgress(env: WorkerEnv, jobId: string): Promise<void> {
  try {
    if (resolveLiveProgressMode(env) === "off") return;
    await notifyLiveClear(env, jobId);
  } catch {
    // 掃除経路の失敗は確定済みの業務応答へ波及させない。
  }
}

type ClaimGates = {
  pinnedCaps: boolean;
  crossrefV2: boolean;
  contextFetch: boolean;
  historyDelta: ReadonlyMap<string, DeltaCapability>;
};

function resolveClaimGates(raw: unknown, env: WorkerEnv): ClaimGates {
  const caps =
    raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const contextFetch = caps.context_fetch_v1 === true;
  const historyDelta = new Map<string, DeltaCapability>();
  const entries = caps.history_delta_v1;
  if (
    env.CONTEXT_HISTORY_DELTA === "on" &&
    contextFetch &&
    entries !== null &&
    typeof entries === "object" &&
    !Array.isArray(entries)
  ) {
    for (const [key, value] of Object.entries(entries)) {
      if (value === "append" || value === "empty_only") historyDelta.set(key, value);
    }
  }
  return {
    historyDelta,
    pinnedCaps: caps.pinned_caps_v1 === true && contextFetch && env.CONTEXT_PINNED_CAPS === "on",
    crossrefV2: caps.crossref_v2 === true,
    contextFetch,
  };
}

async function claimDisplayHistory(
  db: D1Database,
  job: JobRow,
  history: HistoryMessage[],
  organizeSnapshotActionsJson: string | null = null,
) {
  // C-04: バトン後継ジョブ（ai_handoff / user_approval）では、応答上の現在ターン（起点メッセージ）
  // について successor_prompt 置換・approval_payload 付記を行う（DB 上の保存済みメッセージは変更しない）。
  let originDisplayContentOverride: string | null = null;
  if (job.baton_source_type === "ai_handoff" || job.baton_source_type === "user_approval") {
    const originActionsRow = await db
      .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
      .bind(job.message_id)
      .first<{ structured_actions_json: string | null }>();
    const originHistoryMsg = history.find((m) => m.id === job.message_id);
    // The existing task-organize first-claim statement may save the snapshot
    // of actions in this same batch. On a successful claim, the old
    // post-batch read would have seen that exact value.
    const originActionsJson =
      organizeSnapshotActionsJson ?? originActionsRow?.structured_actions_json;
    if (originActionsJson && originHistoryMsg) {
      try {
        const parsed = JSON.parse(originActionsJson) as Record<string, unknown>;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          let displayContent = originHistoryMsg.content_md;
          let changed = false;
          if (typeof parsed.successor_prompt === "string" && parsed.successor_prompt.length > 0) {
            displayContent = parsed.successor_prompt;
            changed = true;
          }
          if (parsed.approval_payload !== undefined) {
            const payloadJson = JSON.stringify(parsed.approval_payload);
            displayContent =
              displayContent.length > 0
                ? `${displayContent}\n\n[approval_payload]\n${payloadJson}`
                : `[approval_payload]\n${payloadJson}`;
            changed = true;
          }
          if (changed) {
            originDisplayContentOverride = displayContent;
          }
        }
      } catch {
        // ignore invalid JSON
      }
    }
  }

  return history.map(({ id, turn_seq, server_seq, sender_type, sender_member_id, content_md }) => ({
    id,
    turn_seq,
    server_seq,
    sender_type,
    sender_member_id,
    content_md:
      id === job.message_id && originDisplayContentOverride !== null
        ? originDisplayContentOverride
        : content_md,
  }));
}

const utf8 = new TextEncoder();
const HISTORY_PAGE_BYTES = 64 * 1024;
const HISTORY_ENTRY_DEDICATED_MAX_BYTES = 1048576;
function jsonBytes(value: unknown) {
  return value === undefined ? 0 : utf8.encode(JSON.stringify(value)).length;
}
type DisplayEntry = Awaited<ReturnType<typeof claimDisplayHistory>>[number];
function cursorFor(row: Pick<DisplayEntry, "turn_seq" | "server_seq">): string {
  return btoa(JSON.stringify([row.turn_seq, row.server_seq]))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
// Encode the whole JSON page, including its cursor and identity. Never split a message.
export function pageClaimHistory(
  history: readonly DisplayEntry[],
  jobId: string,
  generation: number,
  cursor?: string,
) {
  let start = 0;
  if (cursor !== undefined) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(cursor)) return null;
    let pair: unknown;
    try {
      pair = JSON.parse(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")));
    } catch {
      return null;
    }
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !pair.every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      return null;
    const index = history.findIndex((m) => m.turn_seq === pair[0] && m.server_seq === pair[1]);
    const matched = history[index];
    if (!matched || cursorFor(matched) !== cursor) return null;
    start = index + 1;
  }
  const entries: DisplayEntry[] = [];
  let next_cursor: string | null = null;
  const identity = { kind: "history_full" as const, job_id: jobId, attempt_generation: generation };
  let entryBytes = 0;
  for (let i = start; i < history.length && entries.length < 50; i++) {
    const row = history[i];
    if (!row) return null;
    const next = i + 1 < history.length ? cursorFor(row) : null;
    const rowBytes = jsonBytes(row);
    const add = rowBytes + (entries.length ? 1 : 0);
    const candidateBytes =
      jsonBytes({ ...identity, entries: [], next_cursor: next }) + entryBytes + add;
    if (candidateBytes > HISTORY_PAGE_BYTES) {
      if (entries.length > 0) break; // Leave this row for the next page.
      // Dedicated-page eligibility counts the serialized entry, not the envelope.
      // Stop at this row: expose only its identity, never a fragment or a continuation.
      if (rowBytes > HISTORY_ENTRY_DEDICATED_MAX_BYTES) {
        const { id, turn_seq, server_seq } = row;
        return {
          ...identity,
          error: "history_entry_too_large" as const,
          entry: { id, turn_seq, server_seq },
        };
      }
      // An intact singleton may exceed the normal wire budget by its content or envelope.
      return { ...identity, entries: [row], next_cursor: next };
    }
    entries.push(row);
    entryBytes += add;
    next_cursor = next;
  }
  return { ...identity, entries, next_cursor };
}

const contextOwner = `${ownedRunning} AND cancel_requested = 0 AND lease_expires_at > ?`;
type QualifiedDoc = {
  id: string | null;
  title: string;
  revision: number;
  claim_revision: number;
  content_bytes: number;
  content_md: string | null;
};
async function readClaimDocument(
  db: D1Database,
  jobId: string,
  owner: Ownership,
  nowIso: string,
  docId: string,
): Promise<Response> {
  // One snapshot for lease, claim-time grant and current membership. An owned job
  // without a grant still returns the null side of the LEFT JOIN. Don't transfer oversized bodies from D1.
  const row = await db
    .prepare(`WITH owner AS (
    SELECT target_member_id, auxiliary_document_snapshot FROM ai_jobs WHERE ${contextOwner}
  ), granted AS (
    SELECT d.id,d.title,d.revision,json_extract(s.value,'$.revision') AS claim_revision,
      length(CAST(d.content_md AS BLOB)) AS content_bytes,
      CASE WHEN length(CAST(d.content_md AS BLOB)) <= 1048576 THEN d.content_md END AS content_md
    FROM owner o JOIN json_each(o.auxiliary_document_snapshot) s
      JOIN documents d ON d.id=json_extract(s.value,'$.id')
    WHERE d.id=? AND d.doc_status='canonical' AND d.is_pinned_context=1
      AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=d.project_id AND pm.member_id=o.target_member_id AND pm.is_active=1)
  ) SELECT g.* FROM owner LEFT JOIN granted g ON 1=1`)
    .bind(jobId, owner.leaseToken, owner.generation, nowIso, docId)
    .first<QualifiedDoc>();
  if (!row) return conflict("already_disposed");
  const tag = { job_id: jobId, attempt_generation: owner.generation };
  if (row.id === null) return Response.json({ error: "qualification_lost", ...tag });
  const { content_md, ...meta } = row;
  const document = { ...meta, revision_changed: row.revision !== row.claim_revision };
  return Response.json(
    content_md === null
      ? { error: "document_too_large", document, ...tag }
      : { kind: "document", document: { ...document, content_md }, ...tag },
  );
}

const SUMMARY_REPAIR_MAX_PER_CLAIM = 50;
const SUMMARY_REPAIR_BATCH_SIZE = 25;
type SummaryRepairBudget = { remaining: number };

// Charge attempts, not successes; an uncertain or rejected batch is never retried.
export async function runCommittedSummaryRepairs(
  db: D1Database,
  statements: readonly D1PreparedStatement[],
  budget: SummaryRepairBudget,
): Promise<void> {
  let offset = 0;
  while (offset < statements.length && budget.remaining > 0) {
    const size = Math.min(statements.length - offset, SUMMARY_REPAIR_BATCH_SIZE, budget.remaining);
    budget.remaining -= size;
    const batch = statements.slice(offset, offset + size);
    offset += size;
    try {
      await db.batch(batch);
    } catch {
      // Cache only; abandon the rest rather than spending more calls at the quota edge.
      return;
    }
  }
}

// Same display object and byte accounting as full-history retrieval; do not count raw body characters.
// The constant itself is declared once at the paging section above and shared with §5.3.
async function verifyDelta(
  session: ReusableSession,
  capability: DeltaCapability,
  base: HistoryMessage[],
  baseFingerprint: string,
  display: readonly DisplayEntry[],
  currentId: string,
): Promise<{ transfer: HistoryTransfer; entries: DisplayEntry[] } | null> {
  const {
    synced_history_fingerprint: hash,
    synced_through_turn_seq: turn,
    synced_through_server_seq: server,
  } = session;
  if (
    hash === null ||
    (hash !== "" && !/^[0-9a-f]{64}$/.test(hash)) ||
    turn === null ||
    !Number.isSafeInteger(turn) ||
    turn < 0 ||
    server === null ||
    !Number.isSafeInteger(server) ||
    server < 0 ||
    !display.some((entry) => entry.id === currentId) ||
    display.some((entry) => jsonBytes(entry) > HISTORY_ENTRY_DEDICATED_MAX_BYTES)
  )
    return null;
  const afterSync = (entry: Pick<HistoryMessage, "turn_seq" | "server_seq">) =>
    entry.turn_seq > turn || (entry.turn_seq === turn && entry.server_seq > server);
  const delta = base.filter(afterSync);
  if (
    (capability === "empty_only" && delta.length !== 0) ||
    (await extendHistoryFingerprint(hash, delta)) !== baseFingerprint
  )
    return null;
  return {
    transfer: {
      mode: "delta_verified",
      synced_fingerprint: hash,
      synced_through_turn_seq: turn,
      synced_through_server_seq: server,
      base_fingerprint: baseFingerprint,
      base_entry_ids: base.map((entry) => entry.id),
      delta_entry_count: delta.length,
      full_entry_count: base.length,
    },
    entries: display.filter((entry) => entry.id === currentId || afterSync(entry)),
  };
}

async function claimCandidate(
  env: WorkerEnv,
  db: D1Database,
  job: JobRow,
  runnerId: string,
  runtimeEnvId: string | null,
  nowIso: string,
  expiresAt: string,
  gates: ClaimGates,
  repairBudget: SummaryRepairBudget,
  scheduleRepairs: (task: () => Promise<void>) => void | Promise<void>,
): Promise<Response | "unresumable" | null> {
  const provider = await readProvider(db, job.provider_id);
  if (!provider) return null;

  const leaseMatch = job.lease_token === null ? "j.lease_token IS NULL" : "j.lease_token = ?";
  const predicate = `
    j.id = ? AND j.status = ? AND j.attempt_generation = ? AND ${leaseMatch} AND ${claimable}`;
  const binds = [
    job.id,
    job.status,
    job.attempt_generation,
    ...(job.lease_token === null ? [] : [job.lease_token]),
    nowIso,
    nowIso,
  ];
  const guard = {
    sql: `EXISTS (SELECT 1 FROM ai_jobs j WHERE ${predicate})`,
    binds,
  };

  // 補助コンテキストの組み立て：DB 例外は上位へ伝播し claim を確定させない（再試行対象に残す）。
  // 必須データの欠落は当該ジョブを unresumable へ遷移させ、次の候補の claim へ進む。
  const auxResult = await assembleAuxiliaryContext(db, job, gates);
  if (auxResult.kind === "missing_required") {
    const unresumableStmts: D1PreparedStatement[] = [
      ...(job.status === "running"
        ? [invalidateAttemptSessions(db, job, guard, nowIso, "unresumable", auxResult.reason, true)]
        : []),
      ...arrivalRecordStatement(db, {
        conversationId: job.conversation_id,
        job,
        status: "unresumable",
        errorCode: "SESSION_UNRESUMABLE",
        nowIso,
        newMessageId: newId(Date.parse(nowIso)),
        guard,
      }),
      ...(job.status === "running" ? [addTotalActiveSecStatement(db, job, nowIso, guard)] : []),
      db
        .prepare(
          `UPDATE ai_jobs AS j
           SET status = 'unresumable',
               session_recovery_mode = 'unresumable',
               error_code = 'SESSION_UNRESUMABLE',
               error_message = ?,
               ended_at = ?,
               actual_sec = ${actualSecExprSql},
               lease_token = NULL,
               lease_expires_at = NULL,
               claimed_by_runner_id = NULL,
               execution_session_id = NULL,
               updated_at = ${nextUpdatedAtSql}
           WHERE ${predicate}`,
        )
        .bind(explanation("SESSION_UNRESUMABLE"), nowIso, nowIso, nowIso, ...binds),
    ];
    const unresumableResults = await db.batch(unresumableStmts);
    // 到達記録（system 発言）の確定後に、その会話の変更を通知する（親へは通知しない）。
    if (unresumableResults.at(-1)?.meta.changes === 1) {
      try {
        await notifyConversationChanged(env, [job.conversation_id]);
      } catch {
        // 通知経路の失敗は確定済みの状態遷移へ波及させない。
      }
      await clearLiveProgress(env, job.id);
    }
    return "unresumable";
  }
  const auxiliaryContext = auxResult.context;
  const hasAuxiliaryContext = auxiliaryContext !== null;

  const messages = await readHistory(db, job);
  const firstClaim = job.history_cutoff_turn_seq === null;

  let organizeContext: TaskOrganizeContext | null = null;
  let organizeSnapshotActionsJson: string | null = null;
  if (job.job_type === "task_organize") {
    const originMsg = await db
      .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
      .bind(job.message_id)
      .first<{ structured_actions_json: string | null }>();
    const requestActions = parseTaskOrganizeRequest(originMsg?.structured_actions_json ?? null);
    if (!requestActions) {
      return Response.json({ error: "invalid_task_organize_request" }, { status: 500 });
    }

    if (firstClaim) {
      const [versionRes, tasksRes] = await db.batch([
        selectTaskListVersionStatement(db, "user", requestActions.target_date),
        db
          .prepare(
            `SELECT id, title, description_md, project_id, status, sort_order, revision, scheduled_date
             FROM tasks
             WHERE owner_type = 'user' AND scheduled_date = ?
             ORDER BY sort_order ASC, id ASC`,
          )
          .bind(requestActions.target_date),
      ]);
      const baseListVersion =
        (versionRes?.results[0] as { version: number } | undefined)?.version ?? 0;
      const contextTasks = (tasksRes?.results ?? []) as OrganizeContextTask[];
      const snapshot = {
        base_list_version: baseListVersion,
        tasks: contextTasks,
      };
      organizeSnapshotActionsJson = JSON.stringify({
        ...requestActions,
        snapshot,
      });
      organizeContext = {
        target_date: requestActions.target_date,
        base_list_version: baseListVersion,
        tasks: contextTasks,
      };
    } else {
      const snapshot = requestActions.snapshot;
      if (!snapshot) {
        return Response.json({ error: "invalid_task_organize_snapshot" }, { status: 500 });
      }
      organizeContext = {
        target_date: requestActions.target_date,
        base_list_version: snapshot.base_list_version,
        tasks: snapshot.tasks,
      };
    }
  }

  const cutoffTurn = job.history_cutoff_turn_seq ?? job.turn_seq;
  const cutoffServer = firstClaim
    ? computeHistoryCutoffServerSeq(messages, cutoffTurn)
    : (job.history_cutoff_server_seq ?? 0);
  const history = selectConfirmedHistoryMessages(
    messages,
    cutoffTurn,
    cutoffServer,
    job.message_id,
  );
  const base = history.filter((message) => message.id !== job.message_id);
  const fingerprint = firstClaim
    ? await computeHistoryFingerprint(base)
    : job.base_history_fingerprint;
  const replay =
    provider.provider_key === "chatgpt_plan" || provider.adapter_type === "openai_http";
  const displayHistory = await claimDisplayHistory(db, job, history, organizeSnapshotActionsJson);
  const capability =
    job.job_type === "chat_reply" ? gates.historyDelta.get(provider.provider_key) : undefined;
  const sessionBinds = [
    job.conversation_id,
    job.target_member_id,
    job.effective_config_hash,
    runtimeEnvId,
  ];
  const eligible =
    !replay &&
    !hasAuxiliaryContext &&
    job.attempt_generation === 0 &&
    provider.supports_server_session === 1 &&
    runtimeEnvId !== null;
  // Legacy requests retain the exact-base predicate. Never search past the latest row.
  const selection = capability
    ? reusableSession
    : `${reusableSession} AND synced_history_fingerprint = ?`;
  const candidate = eligible
    ? await db
        .prepare(
          `SELECT id, provider_session_id, synced_history_fingerprint, synced_through_turn_seq,
            synced_through_server_seq FROM ai_execution_sessions WHERE ${selection}`,
        )
        .bind(...sessionBinds, ...(capability ? [] : [fingerprint]))
        .first<ReusableSession>()
    : null;

  // Recompute from all canonical base rows even if a cutoff was already frozen.
  const actualBase =
    candidate && capability && !firstClaim ? await computeHistoryFingerprint(base) : fingerprint;
  const verified =
    candidate && capability && actualBase !== null && actualBase === fingerprint
      ? await verifyDelta(candidate, capability, base, actualBase, displayHistory, job.message_id)
      : null;
  // A full response may still use the original exact-match session path (legacy behaviour).
  const session =
    candidate &&
    (verified || (fingerprint !== null && candidate.synced_history_fingerprint === fingerprint))
      ? candidate
      : null;

  const mode = replay
    ? "client_history_replay"
    : hasAuxiliaryContext
      ? "fresh_with_history"
      : session
        ? "reuse_provider_session"
        : base.length > 0
          ? "fresh_with_history"
          : "fresh_initial";
  const nonce = crypto.randomUUID();
  // Capability marker on this *opaque* random lease, persisted and compared in full.
  // Legacy leases keep their original format; a caller cannot opt in after claim.
  const leaseToken = gates.contextFetch ? `ctx1:${nonce}` : nonce;
  const generation = job.attempt_generation + 1;
  const statements: D1PreparedStatement[] = [];

  const reservation = session
    ? db
        .prepare(
          `UPDATE ai_execution_sessions
         SET in_flight_job_id = ?, in_flight_generation = ?, updated_at = ${nextUpdatedAtSql}
         WHERE id = ? AND ${reusableSession} AND synced_history_fingerprint = ?
           AND provider_session_id = ?
           ${verified ? "AND synced_through_turn_seq = ? AND synced_through_server_seq = ?" : ""}
           AND ${guard.sql}`,
        )
        .bind(
          job.id,
          generation,
          nowIso,
          session.id,
          ...sessionBinds,
          session.synced_history_fingerprint,
          session.provider_session_id,
          ...(verified
            ? [
                verified.transfer.synced_through_turn_seq,
                verified.transfer.synced_through_server_seq,
              ]
            : []),
          ...guard.binds,
        )
    : null;
  if (reservation && !verified) statements.push(reservation);

  const reserved = session
    ? {
        sql: `EXISTS (
      SELECT 1 FROM ai_execution_sessions
      WHERE id = ? AND in_flight_job_id = ? AND in_flight_generation = ?
    )`,
        binds: [session.id, job.id, generation],
      }
    : { sql: "1", binds: [] };

  if (job.status === "running") {
    // 再取得する試行にはすでに世代があるため、通常ここで再利用予約は存在しない。
    statements.push(
      invalidateAttemptSessions(
        db,
        job,
        guard,
        nowIso,
        "dirty_uncommitted",
        "lease_expired_before_commit",
        true,
      ),
    );
  }

  if (organizeSnapshotActionsJson !== null) {
    statements.push(
      db
        .prepare(
          `UPDATE messages
           SET structured_actions_json = ?, updated_at = ${nextUpdatedAtSql}
           WHERE id = ? AND (${guard.sql}) AND (${reserved.sql})`,
        )
        .bind(
          organizeSnapshotActionsJson,
          nowIso,
          job.message_id,
          ...guard.binds,
          ...reserved.binds,
        ),
      // 既配信メッセージ行の書き換えは server_seq を変えないため、
      // 同じ claim バッチで会話の再配信リビジョンを +1 する。
      db
        .prepare(
          `UPDATE conversations
           SET b9_revision = b9_revision + 1
           WHERE id = ? AND (${guard.sql}) AND (${reserved.sql})`,
        )
        .bind(job.conversation_id, ...guard.binds, ...reserved.binds),
    );
  }

  const taskUpdate = (condition: GenerationGuard) =>
    db
      .prepare(
        `UPDATE tasks SET status = 'in_progress', revision = revision + 1, updated_at = ${nextUpdatedAtSql}
     WHERE linked_job_id = ? AND owner_type = 'ai_member' AND status = 'todo' AND (${condition.sql})`,
      )
      .bind(nowIso, job.id, ...condition.binds);
  if (!verified) {
    statements.push(
      taskUpdate({
        sql: `(${guard.sql}) AND (${reserved.sql})`,
        binds: [...guard.binds, ...reserved.binds],
      }),
    );
  } else if (reservation) {
    // Keep immediately adjacent to the claim UPDATE: changes() witnesses THIS reservation,
    // not merely an old row already marked with the same job/generation.
    statements.push(reservation);
  }

  const jobUpdateIndex = statements.length;
  statements.push(
    db
      .prepare(
        `UPDATE ai_jobs AS j
     SET status = 'running', lease_token = ?, attempt_generation = ?, lease_expires_at = ?,
         failure_diagnostic = NULL, auxiliary_document_snapshot = ?,
         claimed_by_runner_id = ?, session_recovery_mode = ?, execution_session_id = ?,
         history_transfer_mode = ?, history_delta_entry_count = ?, history_full_entry_count = ?,
         history_cutoff_turn_seq = CASE WHEN history_cutoff_turn_seq IS NULL
           THEN ? ELSE history_cutoff_turn_seq END,
         history_cutoff_server_seq = CASE WHEN history_cutoff_turn_seq IS NULL
           THEN ? ELSE history_cutoff_server_seq END,
         base_history_fingerprint = CASE WHEN history_cutoff_turn_seq IS NULL
           THEN ? ELSE base_history_fingerprint END,
         updated_at = ${nextUpdatedAtSql}
     WHERE ${predicate} AND ${reserved.sql} ${verified ? "AND changes() = 1" : ""}
     RETURNING *`,
      )
      .bind(
        leaseToken,
        generation,
        expiresAt,
        auxResult.pinned_snapshot ? JSON.stringify(auxResult.pinned_snapshot) : null,
        runnerId,
        mode,
        session?.id ?? null,
        verified?.transfer.mode ?? "full",
        verified?.transfer.delta_entry_count ?? 0,
        base.length,
        cutoffTurn,
        cutoffServer,
        fingerprint,
        nowIso,
        ...binds,
        ...reserved.binds,
      ),
  );

  if (verified) statements.push(taskUpdate(generationGuard(job.id, leaseToken, generation)));

  // Claim-specific records only, after the existing job UPDATE. The builder
  // uses the identity already minted by that claim, never a second one.
  // Its strict INSERTs abort the same D1 batch when their guards fail.
  const auditStartIndex = statements.length;
  const lessonAudit = auxResult.lessonClaimAudit;
  if (lessonAudit) {
    const inputFor = (entry: { id: string; revision: number }) => ({
      id: newId(Date.parse(nowIso)),
      lesson_id: entry.id,
      lesson_revision: entry.revision,
      job_id: job.id,
      attempt_generation: generation,
      lease_token: leaseToken,
      project_id: lessonAudit.project_id,
      conversation_id: job.conversation_id,
      member_id: job.target_member_id,
      now_iso: nowIso,
    });
    for (const entry of lessonAudit.auto) {
      statements.push(
        buildClaimLessonSelectionStatement(db, {
          ...inputFor(entry),
          decision: "selected",
        }),
        buildClaimLessonPresentationStatement(db, inputFor(entry)),
      );
    }
    for (const entry of lessonAudit.auto_overflow) {
      statements.push(
        buildClaimLessonSelectionStatement(db, {
          ...inputFor(entry),
          decision: "excluded",
        }),
      );
    }
    if (lessonAudit.auto.length === 0 && lessonAudit.auto_overflow.length === 0) {
      statements.push(
        buildClaimLessonRecheckStatement(db, {
          job_id: job.id,
          attempt_generation: generation,
          lease_token: leaseToken,
          project_id: lessonAudit.project_id,
          conversation_id: job.conversation_id,
          member_id: job.target_member_id,
        }),
      );
    }
  }

  const results = await db.batch<JobRow & ClaimAudit>(statements);
  const updated = results[jobUpdateIndex];
  const claimedJob = updated?.results[0];
  if (auditStartIndex < statements.length) {
    // This is an invariant check, not the mechanism that gives the batch
    // atomicity. Never interpret incomplete result metadata as success.
    const written = results.slice(auditStartIndex);
    if (
      updated?.meta.changes !== 1 ||
      !claimedJob ||
      claimedJob.status !== "running" ||
      claimedJob.attempt_generation !== generation ||
      claimedJob.lease_token !== leaseToken ||
      written.length !== statements.length - auditStartIndex ||
      written.some((result) => result.meta.changes !== 1)
    ) {
      throw new Error("lesson_claim_batch_inconsistent");
    }
  }
  if (updated?.meta.changes !== 1 || !claimedJob) return null;

  // 確保（queued→running）が確定した時だけ、その会話の変更を通知する。
  try {
    await notifyConversationChanged(env, [job.conversation_id]);
  } catch {
    // 通知経路の失敗は確定済みの業務応答へ波及させない。
  }

  const liveProgressMode = resolveLiveProgressMode(env);
  const {
    history_transfer_mode: _transferMode,
    history_delta_entry_count: _deltaCount,
    history_full_entry_count: _fullCount,
    failure_diagnostic: _privateDiagnostic,
    auxiliary_document_snapshot: _privateSnapshot,
    synced_history_fingerprint: _privateFingerprint,
    synced_through_turn_seq: _privateTurn,
    synced_through_server_seq: _privateServer,
    ...claimPayload
  } = claimedJob;
  const payload = {
    job: { ...claimPayload, provider_key: provider.provider_key },
    lease_token: leaseToken,
    attempt_generation: generation,
    lease_expires_at: expiresAt,
    ...(verified ? { history_transfer_mode: verified.transfer.mode } : {}),
    session_plan: {
      ...(verified ? { history_transfer: verified.transfer } : {}),
      mode,
      provider_session_id: session?.provider_session_id ?? null,
      execution_session_id: session?.id ?? null,
    },
    confirmed_history: verified?.entries ?? displayHistory,
    ...(liveProgressMode === "on" ? { live_progress_interval_ms: LIVE_PROGRESS_INTERVAL_MS } : {}),
    ...(organizeContext ? { organize_context: organizeContext } : {}),
    ...(auxiliaryContext ? { auxiliary_context: auxiliaryContext } : {}),
  };
  console.log(
    JSON.stringify({
      event: "claim_response_bytes",
      job_id: job.id,
      total_bytes: jsonBytes(payload),
      project_documents_bytes: jsonBytes(auxiliaryContext?.project_documents),
      confirmed_history_bytes: jsonBytes(payload.confirmed_history),
      cross_reference_pack_bytes: jsonBytes(auxiliaryContext?.cross_reference_pack),
      gates: {
        pinnedCaps: gates.pinnedCaps,
        crossrefV2: gates.crossrefV2,
        contextFetch: gates.contextFetch,
      },
    }),
  );
  const response = Response.json(payload);
  const repairs = auxResult.deferredSummaryRepairs;
  // Only reachable after the guarded UPDATE returned a row with changes=1 and
  // the full claim batch (including any audit/invariant checks) succeeded.
  if (repairs?.length && repairBudget.remaining > 0) {
    try {
      await scheduleRepairs(() => runCommittedSummaryRepairs(db, repairs, repairBudget));
    } catch {
      // Even a scheduling failure must not change the already constructed claim response.
    }
  }
  return response;
}

export function replyStatements(
  db: D1Database,
  job: JobRow,
  id: string,
  content: string,
  status: "completed" | "cancelled",
  nowIso: string,
  guard: GenerationGuard,
  structuredActionsJson: string | null = null,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE conversations
       SET last_server_seq = last_server_seq + 1, updated_at = ${nextUpdatedAtSql}
       WHERE id = ? AND ${guard.sql}`,
      )
      .bind(nowIso, job.conversation_id, ...guard.binds),
    db
      .prepare(
        `INSERT INTO messages (
         id, conversation_id, project_id, server_seq, turn_seq, sender_type, sender_member_id,
         content_md, delivery_status, job_id, structured_actions_json, created_at, updated_at
       )
       SELECT ?, c.id, ?, c.last_server_seq, ?, 'ai_member', ?, ?, ?, ?, ?, ?, ?
       FROM conversations c WHERE c.id = ? AND ${guard.sql}`,
      )
      .bind(
        id,
        job.project_id,
        job.turn_seq,
        job.target_member_id,
        content,
        status,
        job.id,
        structuredActionsJson,
        nowIso,
        nowIso,
        job.conversation_id,
        ...guard.binds,
      ),
    incrementThreadReplyCountStatement(db, {
      conversationId: job.conversation_id,
      messageId: id,
      guard,
    }),
  ];
}

/**
 * 返信文ビルダー（replyStatements）が返す文のうち、確定発言の INSERT の位置。
 * replyStatements を先頭に置くバッチでは 0: 会話の採番更新、1: 確定発言の INSERT、2: 返信数加算。
 */
const replyMessageIndex = 1;

/**
 * 返信文の確定が実際に適用されたかを、確定発言の INSERT の結果メタで確かめる（S3b）。
 * 再試行で変更が無かった経路では false になり、通知しない。
 */
export function replyMessageCommitted(
  results: readonly { meta?: { changes?: number } }[],
): boolean {
  return (results[replyMessageIndex]?.meta?.changes ?? 0) === 1;
}

function usageValues(outcome: SessionOutcome) {
  return {
    usage_input_tokens: outcome.usage?.input_tokens ?? null,
    usage_output_tokens: outcome.usage?.output_tokens ?? null,
    usage_thinking_tokens: outcome.usage?.thinking_tokens ?? null,
    usage_total_tokens: outcome.usage?.total_tokens ?? null,
  };
}

const resultServerSeqSql = "(SELECT server_seq FROM messages WHERE id = ?)";

function commitSession(
  db: D1Database,
  job: JobRow,
  sessionId: string,
  resultMessageId: string,
  outcome: SessionOutcome,
  provider: Provider,
  fingerprint: string,
  runtimeEnvId: string | null,
  nowIso: string,
  guard: GenerationGuard,
): D1PreparedStatement[] {
  const replay =
    provider.provider_key === "chatgpt_plan" || provider.adapter_type === "openai_http";
  const values = {
    provider_session_id: replay ? null : (outcome.provider_session_id ?? null),
    session_mode: replay ? "client_history_replay" : "server_managed_aux",
    continuity_state: "clean",
    invalidated_reason: null,
    synced_history_fingerprint: fingerprint,
    synced_through_turn_seq: job.turn_seq,
    last_committed_job_id: job.id,
    in_flight_job_id: null,
    in_flight_generation: null,
    effective_config_hash: job.effective_config_hash,
    requested_model: job.effective_model,
    requested_effort: job.effective_effort,
    actual_model: outcome.actual_model ?? null,
    actual_effort: outcome.actual_effort ?? null,
    observed_model: outcome.observed_model ?? null,
    ...usageValues(outcome),
    last_used_at: nowIso,
  };
  const columns = Object.keys(values);
  const statements: D1PreparedStatement[] = [];

  if (outcome.discard_session_id) {
    statements.push(
      db
        .prepare(
          `UPDATE ai_execution_sessions
       SET continuity_state = 'expired', in_flight_job_id = NULL, in_flight_generation = NULL,
           updated_at = ${nextUpdatedAtSql}
       WHERE id = ? AND conversation_id = ? AND member_id = ?
         AND (in_flight_job_id IS NULL OR in_flight_job_id = ?) AND ${guard.sql}`,
        )
        .bind(
          nowIso,
          outcome.discard_session_id,
          job.conversation_id,
          job.target_member_id,
          job.id,
          ...guard.binds,
        ),
    );
  }

  if (sessionId === job.execution_session_id) {
    statements.push(
      db
        .prepare(
          `UPDATE ai_execution_sessions
       SET ${columns.map((column) => `${column} = ?`).join(", ")},
           synced_through_server_seq = ${resultServerSeqSql}, runtime_env_id = coalesce(?, runtime_env_id),
           committed_turn_count = committed_turn_count + 1, updated_at = ${nextUpdatedAtSql}
       WHERE id = ? AND ${guard.sql}`,
        )
        .bind(
          ...Object.values(values),
          resultMessageId,
          runtimeEnvId,
          nowIso,
          sessionId,
          ...guard.binds,
        ),
    );
  } else {
    statements.push(
      db
        .prepare(
          `INSERT INTO ai_execution_sessions (
         ${columns.join(", ")}, synced_through_server_seq, runtime_env_id,
         id, provider_id, member_id, project_id, conversation_id,
         committed_turn_count, created_at, updated_at
       )
       SELECT ${columns.map(() => "?").join(", ")}, ${resultServerSeqSql}, ?, ?, ?, ?, ?, ?, 1, ?, ?
       WHERE ${guard.sql}`,
        )
        .bind(
          ...Object.values(values),
          resultMessageId,
          runtimeEnvId,
          sessionId,
          job.provider_id,
          job.target_member_id,
          job.project_id,
          job.conversation_id,
          nowIso,
          nowIso,
          ...guard.binds,
        ),
    );
  }
  return statements;
}

type CompleteInput = {
  ownership: Ownership;
  resultId: string;
  payloadHash: string;
  content: string;
  outcome: SessionOutcome;
  runtimeEnvId: string | null;
  artifact?: CompleteArtifact | null;
  structuredActionsJson?: string | null;
  publicStepsJson?: string | null;
};

type PreparedCompletion = {
  provider: Provider;
  handler: JobCommitHandler;
  messageId: string;
  newSessionId: string;
  fingerprint: string;
  nowIso: string;
  artifactDocumentId?: string | null;
};

export async function buildCompleteBatch(
  db: D1Database,
  job: JobRow,
  {
    ownership,
    resultId,
    payloadHash,
    content,
    outcome,
    runtimeEnvId,
    artifact = null,
    structuredActionsJson = null,
    publicStepsJson = null,
  }: CompleteInput,
  {
    provider,
    handler,
    messageId,
    newSessionId,
    fingerprint,
    nowIso,
    artifactDocumentId,
  }: PreparedCompletion,
): Promise<D1PreparedStatement[]> {
  const reservedSessionId = job.execution_session_id;
  const sessionId =
    reservedSessionId === outcome.discard_session_id
      ? newSessionId
      : (reservedSessionId ?? newSessionId);
  const guard = generationGuardNoCancel(job.id, ownership.leaseToken, ownership.generation);
  const baseGuard =
    artifact?.base_document_id != null
      ? buildArtifactBaseGuard(job.project_id, artifact.base_document_id)
      : null;
  const effectiveGuard: GenerationGuard = baseGuard
    ? {
        sql: `(${guard.sql}) AND (${baseGuard.sql})`,
        binds: [...guard.binds, ...baseGuard.binds],
      }
    : guard;

  const docId = artifact !== null ? (artifactDocumentId ?? newId(Date.parse(nowIso))) : null;
  const replyActionsJson =
    docId !== null && structuredActionsJson === null
      ? JSON.stringify({ kind: "ai_artifact", document_id: docId })
      : null;

  const expCredits: ExpCredit[] = [
    {
      target_type: "ai_member",
      target_id: job.target_member_id,
      event_type: "job_completed",
      exp_delta: calculateJobCompletedExp(computeActualSec(job.started_at, nowIso)),
      source_ref_type: "ai_job",
      source_ref_id: job.id,
    },
  ];
  if (artifact !== null && artifact.base_document_id === null && docId !== null) {
    expCredits.push({
      target_type: "ai_member",
      target_id: job.target_member_id,
      event_type: "doc_created",
      exp_delta: EXP_REWARDS.docCreated,
      source_ref_type: "document",
      source_ref_id: docId,
      counter: "created_docs_count",
    });
  }

  return [
    ...replyStatements(
      db,
      job,
      messageId,
      content,
      "completed",
      nowIso,
      effectiveGuard,
      replyActionsJson,
    ),
    ...(publicStepsJson !== null
      ? [
          db
            .prepare(
              `INSERT INTO message_public_steps (message_id, steps_json, created_at)
               SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM messages WHERE id = ?)`,
            )
            .bind(messageId, publicStepsJson, nowIso, messageId),
        ]
      : []),
    ...commitSession(
      db,
      job,
      sessionId,
      messageId,
      outcome,
      provider,
      fingerprint,
      runtimeEnvId,
      nowIso,
      effectiveGuard,
    ),
    ...handler.buildCompleteStatements({
      db,
      job,
      resultMessageId: messageId,
      nowIso,
      guard: effectiveGuard,
      artifact,
      structuredActionsJson,
    }),
    ...(artifact !== null && docId !== null
      ? await buildAiArtifactInsertStatements(db, {
          job,
          artifact,
          actualModel: outcome.actual_model ?? null,
          nowIso,
          guard,
          documentId: docId,
        })
      : []),
    ...(job.baton_source_type !== "user_instruction"
      ? [
          db
            .prepare(
              `UPDATE tasks
               SET status = 'done', revision = revision + 1, updated_at = ${nextUpdatedAtSql}
               WHERE linked_job_id = ? AND owner_type = 'ai_member' AND status IN ('todo', 'in_progress')
                 AND (${effectiveGuard.sql})`,
            )
            .bind(nowIso, job.id, ...effectiveGuard.binds),
          ...buildLinkedTaskCompletedExpStatements(
            db,
            job.id,
            EXP_REWARDS.taskCompleted,
            nowIso,
            effectiveGuard,
          ),
        ]
      : []),
    ...buildExpCreditStatements(db, expCredits, nowIso, effectiveGuard),
    addTotalActiveSecStatement(db, job, nowIso, effectiveGuard),
    db
      .prepare(
        `UPDATE ai_jobs
       SET status = 'completed', execution_session_id = ?, result_id = ?,
           result_payload_hash = ?, result_message_id = ?, synced_history_fingerprint = ?,
           synced_through_turn_seq = ?, synced_through_server_seq = ${resultServerSeqSql},
           ended_at = ?,
           actual_sec = ${actualSecExprSql},
           usage_input_tokens = ?, usage_output_tokens = ?, usage_thinking_tokens = ?,
           usage_total_tokens = ?, usage_cached_tokens = ?,
           adapter_start_form = ?, adapter_start_reason = ?, error_code = NULL, error_message = NULL,
           updated_at = ${nextUpdatedAtSql}
       WHERE ${ownedRunning} AND cancel_requested = 0${baseGuard ? ` AND (${baseGuard.sql})` : ""}`,
      )
      .bind(
        sessionId,
        resultId,
        payloadHash,
        messageId,
        fingerprint,
        job.turn_seq,
        messageId,
        nowIso,
        nowIso,
        ...Object.values(usageValues(outcome)),
        outcome.usage?.cached_tokens ?? null,
        outcome.adapter_start_form ?? null,
        outcome.adapter_start_reason ?? null,
        nowIso,
        ...guard.binds,
        ...(baseGuard?.binds ?? []),
      ),
  ];
}

async function completeAck(
  db: D1Database,
  resultId: string,
  messageId: string,
  source: { fresh: true; fingerprint: string; turnSeq: number } | { fresh: false; job: JobRow },
  budget?: BudgetTracker,
): Promise<Response> {
  // ACK 生成の SELECT も result_commit の実績に含める（budget がある場合は meta の取れる
  // batch 経由で読む）。
  let serverSeq: number | null;
  if (budget) {
    const [result] = await db.batch<{ server_seq: number }>([
      db.prepare("SELECT server_seq FROM messages WHERE id = ?").bind(messageId),
    ]);
    budget.recordD1("result_commit", result?.meta.rows_read ?? 0, result?.meta.rows_written ?? 0);
    serverSeq = result?.results[0]?.server_seq ?? null;
  } else {
    serverSeq = await db
      .prepare("SELECT server_seq FROM messages WHERE id = ?")
      .bind(messageId)
      .first<number>("server_seq");
  }
  if (serverSeq === null) throw new Error("Committed result message is missing");
  const ack = { result_id: resultId, server_seq: serverSeq, committed: true };
  if (source.fresh)
    return Response.json({
      ...ack,
      result_message_id: messageId,
      synced_history_fingerprint: source.fingerprint,
      synced_through_turn_seq: source.turnSeq,
      synced_through_server_seq: serverSeq,
    });
  // Use the same job snapshot that passed the replay checks; the session head can move.
  const {
    result_message_id,
    synced_history_fingerprint,
    synced_through_turn_seq,
    synced_through_server_seq,
  } = source.job;
  if (
    synced_history_fingerprint === null &&
    synced_through_turn_seq === null &&
    synced_through_server_seq === null
  ) {
    return Response.json(ack); // Pre-0029 completion. Do not infer missing job data.
  }
  if (
    synced_history_fingerprint == null ||
    synced_through_turn_seq == null ||
    synced_through_server_seq == null
  ) {
    throw new Error("Incomplete job completion snapshot");
  }
  return Response.json({
    ...ack,
    result_message_id,
    synced_history_fingerprint,
    synced_through_turn_seq,
    synced_through_server_seq,
  });
}

const permanentErrors = new Set([
  "INPUT_LIMIT_EXCEEDED",
  "PROVIDER_CONFIG_INVALID",
  "CLI_INCOMPATIBLE",
  "PROVIDER_AUTH_REQUIRED",
]);

function classifyFailure(job: JobRow, code: string, outcomeUnknown: boolean) {
  // 恒久系コードは副作用開始前、SESSION_UNRESUMABLE は再構成不能の分類。
  // 実行結果が不明な場合は Runner が outcome_unknown で明示する。
  // manual_review_on_unknown では、明示がなくても恒久系と再構成不能以外は結果不明とする。
  if (code === "SESSION_UNRESUMABLE") {
    return { status: "unresumable", code, prefix: null } as const;
  }
  const permanent = permanentErrors.has(code);
  if (job.retry_policy === "manual_review_on_unknown" && (outcomeUnknown || !permanent)) {
    return { status: "manual_review", code: "EXECUTION_OUTCOME_UNKNOWN", prefix: code } as const;
  }
  if (permanent) {
    return { status: "failed", code, prefix: null } as const;
  }
  if (job.attempt_generation < job.max_attempts) {
    return { status: "running", code, prefix: null } as const;
  }
  return { status: "failed", code: "ATTEMPTS_EXHAUSTED", prefix: code } as const;
}

function failurePrefix(code: string): string {
  return `[${JSON.stringify(code)}]`;
}

function extractLimitBreakdown(
  input: Input,
  message: string | null | undefined,
): Record<string, unknown> | undefined {
  const direct = safeBreakdown(input.limit_breakdown);
  if (direct) return direct;
  if (typeof message === "string" && message.startsWith("{")) {
    try {
      return safeBreakdown(JSON.parse(message)?.measurement?.breakdown);
    } catch {
      /* A diagnostic is not required to be JSON. */
    }
  }
  return undefined;
}

// An unknown caller code is never persisted or logged, even when it looks like an ID.
// A non-exportable key imported from the current lease differentiates retry payloads without
// exposing their contents. It is per lease, not a new authentication credential or DB column.
async function retryTag(raw: string, lease: string): Promise<string> {
  if (knownCode(raw)) return raw;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(lease),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode("runner-fail-code-v1:" + raw));
  return (
    "opaque:" + Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("")
  );
}

function failReplay(
  job: JobRow | null,
  generation: number,
  code: string,
  outcomeUnknown: boolean,
  tag: string,
): Response | null {
  if (!job || job.attempt_generation !== generation) return null;
  const expected = classifyFailure(job, code, outcomeUnknown);
  if (job.status !== expected.status) return null;
  const oldCode = job.error_code === expected.code;
  if (!oldCode && job.error_code !== publicCode(expected.code)) return null;

  if (job.status === "running") {
    const marker = failurePrefix(tag);
    if (!knownCode(code) && !oldCode && !job.error_message?.startsWith(marker + " ")) return null;
    if (job.error_message?.startsWith('["opaque:') && !job.error_message.startsWith(marker + " "))
      return null;
    return job.lease_token === null
      ? Response.json({ status: job.status, retry_pending: true })
      : null;
  }
  if (job.ended_at === null) return null;
  if (
    expected.prefix !== null &&
    !job.error_message?.startsWith(failurePrefix(tag) + " ") &&
    job.error_message !== failurePrefix(expected.prefix).slice(0, 500) &&
    !job.error_message?.startsWith(`${failurePrefix(expected.prefix)} `)
  ) {
    return null;
  }
  return Response.json({ status: job.status, retry_pending: false });
}

export function registerRunnerJobRoutes(
  app: Hono<AppEnv>,
  { now = Date.now, budget }: RouteOptions = {},
): void {
  app.post(`${path}/claim`, async (c) => {
    const input = await readInput(c.req.raw);
    const runnerId = requiredString(input, "runner_id");
    const runtimeEnvId = nullableString(input, "runtime_env_id") ?? null;
    const eligible = input.eligible_provider_ids;
    if (
      eligible !== undefined &&
      (!Array.isArray(eligible) || eligible.some((id: unknown) => typeof id !== "string"))
    ) {
      return invalid("eligible_provider_ids", "expected_string_array");
    }
    if (Array.isArray(eligible) && eligible.length === 0) return c.body(null, 204);

    const db = c.env.APP_DB;

    // I-04: handoff 状態のジョブ（未記録を優先して最大5件）を自動確定してから claim 候補を探索する。
    // リース期限の計算前に実行して前処理時間でリースを消費させず、前処理の例外は claim 本体から隔離する。
    try {
      await processPendingHandoffs(c.env, now());
    } catch {
      // 前処理の失敗で claim 全体を失敗させない（handoff は次回 claim で再試行される）。
    }

    const timestamp = now();
    const nowIso = new Date(timestamp).toISOString();
    const expiresAt = new Date(timestamp + leaseMs).toISOString();

    // eligible_provider_ids はワイヤ名を維持し、値は Runner の provider key として扱う。
    // 省略時は従来の候補探索のまま（結合による除外を追加しない）。
    const eligibleProviderJoin =
      eligible === undefined ? "" : "JOIN ai_providers p ON p.id = j.provider_id";
    const eligibleProviderFilter =
      eligible === undefined ? "" : "AND p.provider_key IN (SELECT value FROM json_each(?))";
    const { results } = await db
      .prepare(
        `SELECT j.* FROM ai_jobs j
       ${eligibleProviderJoin}
       WHERE ${claimable}
       AND NOT EXISTS (SELECT 1 FROM ai_providers p WHERE p.id = j.provider_id AND p.provider_key = 'muse_gadget')
       ${eligibleProviderFilter}
       ORDER BY j.turn_seq, j.created_at, j.id LIMIT 20`,
      )
      .bind(nowIso, nowIso, ...(eligible === undefined ? [] : [JSON.stringify(eligible)]))
      .all<JobRow>();

    const repairBudget = { remaining: SUMMARY_REPAIR_MAX_PER_CLAIM };
    const scheduleRepairs = (task: () => Promise<void>) => {
      // A direct Hono caller may have no Worker execution context. Finish
      // best-effort work inline there; the Worker response never awaits D1 maintenance.
      let execution: typeof c.executionCtx;
      try {
        execution = c.executionCtx;
      } catch {
        return task();
      }
      execution.waitUntil(task());
    };
    let hadConflict = false;
    for (const job of results) {
      const response = await claimCandidate(
        c.env,
        db,
        job,
        runnerId,
        runtimeEnvId,
        nowIso,
        expiresAt,
        resolveClaimGates(input.capabilities, c.env),
        repairBudget,
        scheduleRepairs,
      );
      if (response instanceof Response) return response;
      if (response === null) hadConflict = true;
    }
    return hadConflict ? c.json({ error: "conflict" }, 409) : c.body(null, 204);
  });

  app.post(`${path}/:id/context`, async (c) => {
    const input = await readInput(c.req.raw);
    const owner = readOwnership(input);
    const id = c.req.param("id");
    if (!owner.leaseToken.startsWith("ctx1:")) return conflict("already_disposed");
    const db = c.env.APP_DB;
    const stamp = () => new Date(now()).toISOString();
    if (input.kind === "document")
      return readClaimDocument(db, id, owner, stamp(), requiredString(input, "document_id"));
    if (input.kind !== "history_full") return invalid("kind", "invalid_kind");
    const cursor = optionalString(input, "cursor");
    const owned = () =>
      db
        .prepare(`SELECT * FROM ai_jobs WHERE ${contextOwner}`)
        .bind(id, owner.leaseToken, owner.generation, stamp())
        .first<JobRow>();
    const job = await owned();
    if (!job) return conflict("already_disposed");
    if (job.history_cutoff_turn_seq === null || job.history_cutoff_server_seq === null)
      throw new Error("Claimed job history cutoff is missing");
    const selection = selectConfirmedHistoryMessages(
      await readHistory(db, job),
      job.history_cutoff_turn_seq,
      job.history_cutoff_server_seq,
      job.message_id,
    );
    const page = pageClaimHistory(
      await claimDisplayHistory(db, job, selection),
      id,
      owner.generation,
      cursor,
    );
    // A lease can be lost while reading/assembling a long history.
    if (
      !(await db
        .prepare(`SELECT 1 FROM ai_jobs WHERE ${contextOwner}`)
        .bind(id, owner.leaseToken, owner.generation, stamp())
        .first())
    )
      return conflict("already_disposed");
    return page ? Response.json(page) : invalid("cursor", "invalid_cursor");
  });

  app.post(`${path}/:id/started`, async (c) => {
    const ownership = readOwnership(await readInput(c.req.raw));
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const nowIso = new Date(now()).toISOString();
    const [startedRecord, snapshot] = await db.batch<JobRow>([
      db
        .prepare(
          `UPDATE ai_jobs SET started_at = ?, updated_at = ${nextUpdatedAtSql}
         WHERE ${ownedRunning} AND started_at IS NULL
           AND cancel_requested = 0 AND lease_expires_at > ?`,
        )
        .bind(nowIso, nowIso, id, ownership.leaseToken, ownership.generation, nowIso),
      db.prepare("SELECT * FROM ai_jobs WHERE id = ?").bind(id),
    ]);

    const job = snapshot?.results[0] ?? null;
    const status = job?.status;
    if (ownsRunning(job, ownership)) {
      if (job.started_at !== null) {
        // B2: 開始の記録が実際に適用された（1件を変更した）時だけ、その会話を通知する。
        if (startedRecord?.meta.changes === 1) {
          try {
            await notifyConversationTargets(c.env, db, [job.conversation_id]);
          } catch {
            // 通知経路の失敗は確定済みの業務応答へ波及させない。
          }
        }
        return c.json({ started_at: job.started_at });
      }
      if (job.cancel_requested === 1) return conflict("cancel_requested");
      return conflict("generation_superseded");
    }
    if (status !== undefined && isTerminalJobStatus(status)) return conflict("already_disposed");
    return reportConflict(job, ownership);
  });

  // 単一 Runner 運用では、経路②の Bearer 認証（B7）に加え、試行ごとの
  // lease_token の所持を現 Runner の証明とする。claimed_by_runner_id は
  // claim 時の記録であり、報告系では token と世代を照合する。
  app.post(`${path}/:id/heartbeat`, async (c) => {
    const ownership = readOwnership(await readInput(c.req.raw));
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const timestamp = now();
    const nowIso = new Date(timestamp).toISOString();
    const expiresAt = new Date(timestamp + leaseMs).toISOString();
    const [, snapshot] = await db.batch<JobRow>([
      db
        .prepare(
          `UPDATE ai_jobs SET lease_expires_at = max(lease_expires_at, ?), updated_at = ${nextUpdatedAtSql}
         WHERE ${ownedRunning} AND cancel_requested = 0 AND lease_expires_at > ?`,
        )
        .bind(expiresAt, nowIso, id, ownership.leaseToken, ownership.generation, nowIso),
      db.prepare("SELECT * FROM ai_jobs WHERE id = ?").bind(id),
    ]);
    const job = snapshot?.results[0] ?? null;
    if (
      ownsRunning(job, ownership) &&
      job.lease_expires_at !== null &&
      job.lease_expires_at > nowIso
    ) {
      return c.json({
        cancel_requested: job.cancel_requested === 1,
        lease_expires_at: job.lease_expires_at,
      });
    }
    return reportConflict(job, ownership, "generation_superseded");
  });

  app.post(`${path}/:id/complete`, async (c) => {
    const input = await readInput(c.req.raw);
    const ownership = readOwnership(input);
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const resultId = `${id}:${ownership.generation}`;
    const payloadObj = asInput(input.payload, "payload");
    const content = payloadObj.content_md;
    if (typeof content !== "string") return invalid("payload.content_md", "expected_string");
    const artifact = readCompleteArtifact(payloadObj.artifact);
    const rawStructuredActions = payloadObj.structured_actions;
    const rawPublicSteps = payloadObj.public_steps;
    const publicStepItems = readPublicSteps(rawPublicSteps);
    const outcome = readSessionOutcome(input.session_outcome);
    const runtimeEnvId = nullableString(input, "runtime_env_id") ?? null;
    const hashInput: Record<string, unknown> = {
      content_md: content,
      runtime_env_id: runtimeEnvId,
      session_outcome: outcome,
    };
    if (artifact !== null) {
      hashInput.artifact = artifact;
    }
    if (rawStructuredActions !== undefined && rawStructuredActions !== null) {
      hashInput.structured_actions = rawStructuredActions;
    }
    // ステップありの場合だけ、受信したオブジェクトそのままを末尾に含める（契約 §3）。
    if (publicStepItems !== null && publicStepItems.length > 0) {
      hashInput.public_steps = rawPublicSteps;
    }
    const payloadHash = await defaultWebCryptoSha256Hex(JSON.stringify(hashInput));
    if (input.result_id !== resultId || input.payload_hash !== payloadHash) {
      return conflict("result_mismatch");
    }

    const replayOrConflict = (job: JobRow | null) => {
      if (job?.status === "completed" && job.attempt_generation === ownership.generation) {
        if (
          job.result_id === resultId &&
          job.result_payload_hash === payloadHash &&
          job.result_message_id
        ) {
          return completeAck(db, resultId, job.result_message_id, { fresh: false, job }, budget);
        }
        if (job.lease_token === ownership.leaseToken) return conflict("result_mismatch");
      }
      return reportConflict(job, ownership);
    };

    const nowIso = new Date(now()).toISOString();
    const job = await countedJob(db, id, budget);
    if (!ownsRunning(job, ownership) || job.cancel_requested !== 0) {
      return replayOrConflict(job);
    }

    // 予算保留（D-06）は所有権と冪等 ACK の判定後、履歴読み取りと指紋計算の前に判定する。
    // 保留時は D1 書き込みを行わず、ジョブは running のまま残る。
    if (budget?.level("result_commit") === "exhausted") {
      return c.json(
        {
          error: "budget_exhausted",
          retry_after_sec: Math.ceil(budget.msUntilReset() / 1000),
        },
        503,
      );
    }

    if (artifact !== null) {
      const validation = await validateArtifactBase(db, job, artifact);
      if (!validation.ok) {
        return c.json({ error: validation.error }, 409);
      }
    }

    let structuredActionsJson: string | null = null;
    if (job.job_type === "task_organize") {
      if (rawStructuredActions === undefined || rawStructuredActions === null) {
        return c.json(
          {
            error: "validation_error",
            details: [
              { field: "payload.structured_actions", reason: "required_for_task_organize" },
            ],
          },
          400,
        );
      }
      let originActionsRaw: string | null;
      if (budget) {
        const [res] = await db.batch<{ structured_actions_json: string | null }>([
          db
            .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
            .bind(job.message_id),
        ]);
        budget.recordD1("result_commit", res?.meta.rows_read ?? 0, res?.meta.rows_written ?? 0);
        originActionsRaw = res?.results[0]?.structured_actions_json ?? null;
      } else {
        const originMsg = await db
          .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
          .bind(job.message_id)
          .first<{ structured_actions_json: string | null }>();
        originActionsRaw = originMsg?.structured_actions_json ?? null;
      }
      const requestActions = parseTaskOrganizeRequest(originActionsRaw);
      if (!requestActions?.snapshot) {
        return c.json({ error: "invalid_task_organize_snapshot" }, 409);
      }
      const validated = validateAndNormalizeProposal(
        rawStructuredActions,
        requestActions.target_date,
        requestActions.snapshot,
      );
      if (!validated.ok) {
        return c.json({ error: "validation_error", details: validated.details }, 400);
      }
      structuredActionsJson = JSON.stringify(validated.proposal);
    }

    const provider = await countedProvider(db, job.provider_id, budget);
    const handler = getJobCommitHandler(job.job_type);
    if (!provider || !handler) throw new Error("Job provider or commit handler is missing");
    if (job.history_cutoff_turn_seq === null || job.history_cutoff_server_seq === null) {
      throw new Error("Claimed job history cutoff is missing");
    }

    const messageId = newId(Date.parse(nowIso));
    const artifactDocumentId = artifact !== null ? newId(Date.parse(nowIso)) : null;
    const history = selectConfirmedHistoryMessages(
      await readHistory(db, job, (rowsRead, rowsWritten) =>
        budget?.recordD1("result_commit", rowsRead, rowsWritten),
      ),
      job.history_cutoff_turn_seq,
      job.history_cutoff_server_seq,
      job.message_id,
    );
    const origin = history.find((message) => message.id === job.message_id);
    if (origin && !isHistoryEligible(origin)) {
      return c.json({ error: "origin_message_ineligible" }, 409);
    }
    // 応答はこのターンの最後尾。バッチで採番する server_seq は指紋入力に含まれない。
    const fingerprint = await computeHistoryFingerprint([
      ...history,
      {
        id: messageId,
        turn_seq: job.turn_seq,
        sender_type: "ai_member",
        sender_member_id: job.target_member_id,
        delivery_status: "completed",
        content_md: content,
      },
    ]);
    const publicStepsForm =
      publicStepItems !== null && publicStepItems.length > 0
        ? normalizePublicSteps(publicStepItems)
        : null;
    const publicStepsJson = publicStepsForm ? serializePublicSteps(publicStepsForm) : null;
    const statements = await buildCompleteBatch(
      db,
      job,
      {
        ownership,
        resultId,
        payloadHash,
        content,
        outcome,
        runtimeEnvId,
        artifact,
        structuredActionsJson,
        publicStepsJson,
      },
      {
        provider,
        handler,
        messageId,
        newSessionId: newId(Date.parse(nowIso)),
        fingerprint,
        nowIso,
        artifactDocumentId,
      },
    );
    const results = await db.batch(statements);

    // 実績計上は成否と分離する：競合で全更新が0件でも、実行したバッチの meta は計上する。
    if (budget) {
      let rowsRead = 0;
      let rowsWritten = 0;
      for (const { meta } of results) {
        rowsRead += meta?.rows_read ?? 0;
        rowsWritten += meta?.rows_written ?? 0;
      }
      budget.recordD1("result_commit", rowsRead, rowsWritten);
    }

    if (results.at(-1)?.meta.changes === 1) {
      // A2: 返信文の確定が結果メタで確かめられた時だけ、その会話を通知する（再生では通知しない）。
      if (replyMessageCommitted(results)) {
        try {
          await notifyConversationTargets(c.env, db, [job.conversation_id]);
        } catch {
          // 通知経路の失敗は確定済みの業務応答へ波及させない。
        }
      }
      await clearLiveProgress(c.env, id);
      return completeAck(
        db,
        resultId,
        messageId,
        { fresh: true, fingerprint, turnSeq: job.turn_seq },
        budget,
      );
    }

    const latestJob = await countedJob(db, id, budget);
    if (
      artifact !== null &&
      ownsRunning(latestJob, ownership) &&
      latestJob.cancel_requested === 0
    ) {
      return c.json({ error: "artifact_base_invalid" }, 409);
    }
    return replayOrConflict(latestJob);
  });

  app.post(`${path}/:id/fail`, async (c) => {
    const input = await readInput(c.req.raw);
    const ownership = readOwnership(input);
    const code = requiredString(input, "error_code");
    const message = nullableString(input, "error_message");
    const tag = await retryTag(code, ownership.leaseToken);
    optionalBoolean(input, "session_dirty");
    const outcomeUnknown = optionalBoolean(input, "outcome_unknown") ?? false;
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const timestamp = now();
    const nowIso = new Date(timestamp).toISOString();
    let job = await getJob(db, id);
    if (ownsRunning(job, ownership) && job.cancel_requested === 0) {
      const disposition = classifyFailure(job, code, outcomeUnknown);
      const retry = disposition.status === "running";
      const unresumable = disposition.status === "unresumable";
      const prefix =
        !knownCode(code) || disposition.prefix !== null ? failurePrefix(tag) + " " : "";
      const diagnostic = prefix + explanation(code);
      const projected = safeFailureDiagnostic(message);
      const nextLease = retry
        ? new Date(
            timestamp + (job.attempt_generation === 1 ? firstFailureDelayMs : laterFailureDelayMs),
          ).toISOString()
        : null;
      const limitBreakdown = extractLimitBreakdown(input, message);
      const guard = generationGuardNoCancel(id, ownership.leaseToken, ownership.generation);
      const results = await db.batch([
        invalidateAttemptSessions(
          db,
          job,
          guard,
          nowIso,
          unresumable ? "unresumable" : "dirty_uncommitted",
          unresumable ? "local_state_missing" : "attempt_failed",
        ),
        ...(retry
          ? []
          : [
              ...arrivalRecordStatement(db, {
                conversationId: job.conversation_id,
                job,
                status: disposition.status,
                errorCode: publicCode(disposition.code),
                nowIso,
                newMessageId: newId(Date.parse(nowIso)),
                guard,
                ...(limitBreakdown ? { extraActions: { limit_breakdown: limitBreakdown } } : {}),
              }),
              addTotalActiveSecStatement(db, job, nowIso, guard),
            ]),
        db
          .prepare(
            `UPDATE ai_jobs
           SET status = ?, error_code = ?, error_message = ?, failure_diagnostic = ?, ended_at = ?,
               actual_sec = CASE WHEN ? = 1 THEN actual_sec ELSE ${actualSecExprSql} END,
               session_recovery_mode = CASE WHEN ? = 1 THEN 'unresumable' ELSE session_recovery_mode END,
               lease_token = CASE WHEN ? = 1 THEN NULL ELSE lease_token END,
               lease_expires_at = CASE WHEN ? = 1 THEN ? ELSE lease_expires_at END,
               claimed_by_runner_id = CASE WHEN ? = 1 THEN NULL ELSE claimed_by_runner_id END,
               execution_session_id = CASE WHEN ? = 1 THEN NULL ELSE execution_session_id END,
               updated_at = ${nextUpdatedAtSql}
           WHERE ${ownedRunning} AND cancel_requested = 0`,
          )
          .bind(
            disposition.status,
            publicCode(disposition.code),
            diagnostic,
            projected ? JSON.stringify(projected) : null,
            retry ? null : nowIso,
            Number(retry),
            nowIso,
            Number(unresumable),
            Number(retry),
            Number(retry),
            nextLease,
            Number(retry),
            Number(retry),
            nowIso,
            ...guard.binds,
          ),
      ]);
      if (results.at(-1)?.meta.changes === 1) {
        // 非リトライ処分では到達記録（system 発言）も確定しているので、その会話を通知する。
        if (!retry) {
          try {
            await notifyConversationChanged(c.env, [job.conversation_id]);
          } catch {
            // 通知経路の失敗は確定済みの業務応答へ波及させない。
          }
          await clearLiveProgress(c.env, id);
        }
        // B6: 再試行を続ける時（状態は running のまま）のエラー表示の変化を通知する。
        if (retry) {
          try {
            await notifyConversationTargets(c.env, db, [job.conversation_id]);
          } catch {
            // 通知経路の失敗は確定済みの業務応答へ波及させない。
          }
        }
        return c.json({ status: disposition.status, retry_pending: retry });
      }
      job = await getJob(db, id);
    }
    return (
      failReplay(job, ownership.generation, code, outcomeUnknown, tag) ??
      reportConflict(job, ownership)
    );
  });

  app.post(`${path}/:id/cancelled`, async (c) => {
    const input = await readInput(c.req.raw);
    const ownership = readOwnership(input);
    const partial = nullableString(input, "partial_content_md") ?? null;
    const outcomeUnknown = optionalBoolean(input, "outcome_unknown") ?? false;
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const resultId = `${id}:${ownership.generation}`;
    const payloadHash = await defaultWebCryptoSha256Hex(
      JSON.stringify({ outcome_unknown: outcomeUnknown, partial_content_md: partial }),
    );
    const nowIso = new Date(now()).toISOString();
    let job = await getJob(db, id);

    if (ownsRunning(job, ownership)) {
      const manual = outcomeUnknown && job.retry_policy === "manual_review_on_unknown";
      const status = manual ? "manual_review" : "cancelled";
      const errorCode = manual ? "EXECUTION_OUTCOME_UNKNOWN" : null;
      const guard = generationGuard(id, ownership.leaseToken, ownership.generation);
      const messageId = partial !== null && partial.length > 0 ? newId(Date.parse(nowIso)) : null;
      const arrivalRecordWritten = manual || messageId === null;
      const results = await db.batch([
        ...(messageId !== null && partial !== null
          ? replyStatements(db, job, messageId, partial, "cancelled", nowIso, guard)
          : []),
        ...(arrivalRecordWritten
          ? arrivalRecordStatement(db, {
              conversationId: job.conversation_id,
              job,
              status,
              errorCode,
              nowIso,
              newMessageId: newId(Date.parse(nowIso)),
              guard,
            })
          : []),
        invalidateAttemptSessions(db, job, guard, nowIso, "dirty_uncommitted", "cancelled"),
        ...(status === "cancelled"
          ? [
              db
                .prepare(
                  `UPDATE tasks
                   SET status = 'cancelled', revision = revision + 1, updated_at = ${nextUpdatedAtSql}
                   WHERE linked_job_id = ? AND owner_type = 'ai_member'
                     AND status IN ('todo', 'in_progress') AND (${guard.sql})`,
                )
                .bind(nowIso, job.id, ...guard.binds),
            ]
          : []),
        addTotalActiveSecStatement(db, job, nowIso, guard),
        db
          .prepare(
            `UPDATE ai_jobs SET status = ?, error_code = ?, error_message = NULL, result_id = ?,
             result_payload_hash = ?, result_message_id = ?, ended_at = ?,
             actual_sec = ${actualSecExprSql}, updated_at = ${nextUpdatedAtSql}
           WHERE ${ownedRunning}`,
          )
          .bind(
            status,
            errorCode,
            resultId,
            payloadHash,
            messageId,
            nowIso,
            nowIso,
            nowIso,
            ...guard.binds,
          ),
      ]);
      if (results.at(-1)?.meta.changes === 1) {
        // 到達記録（system 発言）が確定した経路だけ、その会話の変更を通知する。
        if (arrivalRecordWritten) {
          try {
            await notifyConversationChanged(c.env, [job.conversation_id]);
          } catch {
            // 通知経路の失敗は確定済みの業務応答へ波及させない。
          }
        }
        // A2: 部分本文つきの cancelled は返信文が確定した時だけ、その会話を通知する。
        if (messageId !== null && replyMessageCommitted(results)) {
          try {
            await notifyConversationTargets(c.env, db, [job.conversation_id]);
          } catch {
            // 通知経路の失敗は確定済みの業務応答へ波及させない。
          }
        }
        await clearLiveProgress(c.env, id);
        return c.json({ status });
      }
      job = await getJob(db, id);
    }

    if (job?.status === "completed") return c.json({ status: job.status });
    if (
      job &&
      (job.status === "cancelled" || job.status === "manual_review") &&
      job.result_id === resultId
    ) {
      if (job.result_payload_hash !== payloadHash) return conflict("result_mismatch");
      return c.json({ status: job.status });
    }
    if (job && (isTerminalJobStatus(job.status) || job.status === "manual_review")) {
      return c.json({ status: job.status });
    }
    return reportConflict(job, ownership, "generation_superseded");
  });
}
