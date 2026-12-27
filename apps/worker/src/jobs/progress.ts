import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { resolveLiveProgressMode } from "../live-progress";
import { logFailure } from "../observability/diagnostics";
import { asInput, invalid, requiredString } from "../settings/members";
import { notifyConversationChanged, notifyLiveProgress } from "../web-sync-notify";
import type { RouteOptions } from "./acceptance";

// 考え中表示の進捗専用口（impl-contract-20261224 §4）。
// POST /api/v1/runner/jobs/:id/progress
// 既存の runner-api.ts のハンドラは変更せず、ここに独立して置く。
// 進捗の失敗がジョブの状態に影響してはならない：形の不正だけ 400、
// それ以外は常に 200 で { accepted }（mode="on" の時だけ snapshot 識別子も）を返す。

const path = "/api/v1/runner/jobs";
const MAX_BODY_BYTES = 1024;
const MAX_TEXT_BYTES = 384;
const MAX_PHASE_BYTES = 128;
const MAX_UPSERT_ATTEMPTS = 3;
const SNAPSHOT_MIN_INTERVAL_MS = 4_000;

const textEncoder = new TextEncoder();

function utf8Length(value: string): number {
  return textEncoder.encode(value).length;
}

type LiveProgressRow = {
  attempt_generation: number;
  accepted_seq: number;
  kind: string;
  phase: string | null;
  live_text: string | null;
  updated_at: string;
};

type ShadowProgressRow = {
  attempt_generation: number;
  accepted_seq: number;
  kind: string;
  phase: string | null;
  live_text: string | null;
};

function reportShadowParity(jobId: string, message: string): void {
  try {
    logFailure("request", jobId, new Error(message));
  } catch {
    // 計測ログの失敗は進捗の受理応答へ波及させない。
  }
}

export function registerProgressRoutes(
  app: Hono<AppEnv>,
  { now = Date.now }: RouteOptions = {},
): void {
  app.post(`${path}/:id/progress`, async (c) => {
    const rawBody = await c.req.raw.clone().text();
    if (utf8Length(rawBody) > MAX_BODY_BYTES) {
      return invalid("body", "body_too_large");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return invalid("body", "expected_json_object");
    }
    const input = asInput(parsed);
    const leaseToken = requiredString(input, "lease_token");
    const generation = input.attempt_generation;
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
      return invalid("attempt_generation", "expected_positive_integer");
    }
    const seq = input.seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
      return invalid("seq", "expected_positive_integer");
    }
    const kind = input.kind;
    if (kind !== "phase" && kind !== "public_summary") {
      return invalid("kind", "invalid_kind");
    }
    let phase: string | null = null;
    if (kind === "phase") {
      if (typeof input.phase !== "string" || input.phase.length === 0) {
        return invalid("phase", "expected_nonempty_string");
      }
      if (utf8Length(input.phase) > MAX_PHASE_BYTES) {
        return invalid("phase", "too_long");
      }
      phase = input.phase;
    }
    let text: string | null = null;
    if (kind === "public_summary") {
      if (typeof input.text !== "string") {
        return invalid("text", "expected_string");
      }
      if (utf8Length(input.text) > MAX_TEXT_BYTES) {
        return invalid("text", "too_long");
      }
      text = input.text;
    }

    const mode = resolveLiveProgressMode(c.env);
    const isResend = mode === "on" && input.resend === true;
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();

    const hasDisplayChange = (prev: LiveProgressRow | null): boolean =>
      prev === null ||
      prev.attempt_generation !== generation ||
      prev.kind !== kind ||
      prev.phase !== phase ||
      prev.live_text !== text;

    // 通知の要否を「確定直前の公開表示内容との変化」に限定するため、楽観的並行制御つきで
    // 条件付き upsert を最大 3 回まで試みる。前行の取得に失敗した場合は未確認扱いで
    // 無条件 upsert を 1 回だけ行い通知しない。
    const upsertPrefix = `INSERT INTO job_live_progress (
         job_id, attempt_generation, accepted_seq, kind, phase, live_text, updated_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM ai_jobs
         WHERE id = ? AND status = 'running' AND lease_token = ? AND attempt_generation = ?
       )`;
    const updateSet = `SET
         attempt_generation = excluded.attempt_generation,
         accepted_seq = excluded.accepted_seq,
         kind = excluded.kind,
         phase = excluded.phase,
         live_text = excluded.live_text,
         updated_at = excluded.updated_at`;
    const baseValues = [id, generation, seq, kind, phase, text, nowIso, id, leaseToken, generation];

    const verifyOwnership = async (): Promise<string | null> => {
      try {
        const job = await db
          .prepare(
            `SELECT conversation_id FROM ai_jobs
             WHERE id = ? AND status = 'running' AND lease_token = ? AND attempt_generation = ?`,
          )
          .bind(id, leaseToken, generation)
          .first<{ conversation_id: string }>();
        return job ? job.conversation_id : null;
      } catch {
        return null;
      }
    };

    let previousKnown = false;
    let previous: LiveProgressRow | null = null;
    let accepted = false;
    let wroteSnapshot = false;
    let ownershipVerified = false;
    let verifiedConversationId: string | null = null;

    for (let attempt = 0; attempt < MAX_UPSERT_ATTEMPTS; attempt += 1) {
      previousKnown = false;
      previous = null;
      try {
        previous = await db
          .prepare(
            `SELECT attempt_generation, accepted_seq, kind, phase, live_text, updated_at
             FROM job_live_progress
             WHERE job_id = ?`,
          )
          .bind(id)
          .first<LiveProgressRow>();
        previousKnown = true;
      } catch {
        // 前行の取得失敗は進捗の受理応答へ波及させず、未確認扱いで通知だけ抑止する。
      }

      if (!previousKnown) {
        const result = await db
          .prepare(
            `${upsertPrefix}
             ON CONFLICT(job_id) DO UPDATE ${updateSet}
             WHERE job_live_progress.attempt_generation != excluded.attempt_generation
                OR job_live_progress.accepted_seq < excluded.accepted_seq`,
          )
          .bind(...baseValues)
          .run();
        accepted = result.meta.changes === 1;
        wroteSnapshot = accepted;
        if (accepted) {
          ownershipVerified = true;
        }
        break;
      }

      if (mode === "on") {
        const isFirstForGeneration =
          previous === null || previous.attempt_generation !== generation;
        if (
          previous !== null &&
          previous.attempt_generation === generation &&
          seq <= previous.accepted_seq
        ) {
          if ((await verifyOwnership()) !== null) {
            ownershipVerified = true;
          }
          accepted = false;
          wroteSnapshot = false;
          break;
        }

        const prevUpdatedAtMs = previous === null ? NaN : Date.parse(previous.updated_at);
        const elapsedEnough =
          !Number.isFinite(prevUpdatedAtMs) || nowMs - prevUpdatedAtMs >= SNAPSHOT_MIN_INTERVAL_MS;
        const isChangeAfterInterval = hasDisplayChange(previous) && elapsedEnough;
        const isResendNewer =
          isResend &&
          previous !== null &&
          previous.attempt_generation === generation &&
          previous.accepted_seq < seq;
        const shouldWrite = isFirstForGeneration || isChangeAfterInterval || isResendNewer;

        if (!shouldWrite) {
          const matchedConversationId = await verifyOwnership();
          if (matchedConversationId !== null) {
            accepted = true;
            ownershipVerified = true;
            verifiedConversationId = matchedConversationId;
          } else {
            accepted = false;
          }
          wroteSnapshot = false;
          break;
        }
      }

      // ジョブが running で所有権が一致し、かつ既存行が観測した前値と完全一致する場合だけ
      // 置き換える。前行なしと観測した場合は、行が出現していたら DO NOTHING で再試行へ回す。
      // 世代が変わっていたら accepted_seq はリセットしてよい（新規として扱う）。
      const result =
        previous === null
          ? await db
              .prepare(
                `${upsertPrefix}
                 ON CONFLICT(job_id) DO NOTHING`,
              )
              .bind(...baseValues)
              .run()
          : await db
              .prepare(
                `${upsertPrefix}
                 ON CONFLICT(job_id) DO UPDATE ${updateSet}
                 WHERE (job_live_progress.attempt_generation != excluded.attempt_generation
                    OR job_live_progress.accepted_seq < excluded.accepted_seq)
                   AND job_live_progress.attempt_generation IS ?
                   AND job_live_progress.kind IS ?
                   AND job_live_progress.phase IS ?
                   AND job_live_progress.live_text IS ?`,
              )
              .bind(
                ...baseValues,
                previous.attempt_generation,
                previous.kind,
                previous.phase,
                previous.live_text,
              )
              .run();
      if (result.meta.changes === 1) {
        accepted = true;
        wroteSnapshot = true;
        ownershipVerified = true;
        break;
      }
    }

    // 進捗の反映が確定し、かつ公開表示内容（または世代）が実際に変わった時だけ通知する。
    const shouldNotify = wroteSnapshot && previousKnown && hasDisplayChange(previous);
    let conversationId = verifiedConversationId;
    const ensureConversationId = async (): Promise<string | null> => {
      if (conversationId !== null) return conversationId;
      const job = await db
        .prepare("SELECT conversation_id FROM ai_jobs WHERE id = ?")
        .bind(id)
        .first<{ conversation_id: string }>();
      conversationId = job?.conversation_id ?? null;
      return conversationId;
    };

    if (shouldNotify) {
      try {
        const targetConversationId = await ensureConversationId();
        if (targetConversationId) {
          await notifyConversationChanged(c.env, [targetConversationId]);
        }
      } catch {
        // 通知経路の失敗は進捗の受理応答へ波及させない。
      }
    }

    if (accepted && (mode === "shadow" || mode === "on")) {
      try {
        const targetConversationId = await ensureConversationId();
        if (targetConversationId) {
          await notifyLiveProgress(c.env, {
            conversation_id: targetConversationId,
            job_id: id,
            attempt_generation: generation,
            seq,
            kind,
            phase,
            live_text: text,
            updated_at: nowIso,
            deliver: mode === "on",
          });
        }
      } catch {
        // 直通し通知の失敗は進捗の受理応答へ波及させない。
      }
    }

    if (accepted && mode === "shadow") {
      try {
        const row = await db
          .prepare(
            `SELECT attempt_generation, accepted_seq, kind, phase, live_text
             FROM job_live_progress
             WHERE job_id = ?`,
          )
          .bind(id)
          .first<ShadowProgressRow>();
        if (!row) {
          reportShadowParity(id, "live_progress_shadow_mismatch:row_missing");
        } else {
          const mismatches: string[] = [];
          if (row.attempt_generation !== generation) mismatches.push("attempt_generation");
          if (row.accepted_seq !== seq) mismatches.push("seq");
          if (row.kind !== kind) mismatches.push("kind");
          if (row.phase !== phase) mismatches.push("phase");
          if (row.live_text !== text) mismatches.push("live_text");
          reportShadowParity(
            id,
            mismatches.length === 0
              ? "live_progress_shadow_match"
              : `live_progress_shadow_mismatch:${mismatches.join(",")}`,
          );
        }
      } catch {
        reportShadowParity(id, "live_progress_shadow_read_failed");
      }
    }

    if (mode !== "on") {
      return c.json({ accepted });
    }

    let snapshotGeneration: number | null = null;
    let snapshotSeq: number | null = null;
    if (ownershipVerified) {
      try {
        // 返す行は、この要求で確認した世代に属する行に限る。世代が進んでいれば行は無く、両方 null。
        const snapshot = await db
          .prepare(
            "SELECT attempt_generation, accepted_seq FROM job_live_progress WHERE job_id = ? AND attempt_generation = ?",
          )
          .bind(id, generation)
          .first<{ attempt_generation: number; accepted_seq: number }>();
        if (
          snapshot &&
          typeof snapshot.attempt_generation === "number" &&
          typeof snapshot.accepted_seq === "number"
        ) {
          snapshotGeneration = snapshot.attempt_generation;
          snapshotSeq = snapshot.accepted_seq;
        }
      } catch {
        // 回復行が読めない場合は両方 null（未確認扱い）を返す。
      }
    }

    return c.json({
      accepted,
      snapshot_generation: snapshotGeneration,
      snapshot_seq: snapshotSeq,
    });
  });
}
