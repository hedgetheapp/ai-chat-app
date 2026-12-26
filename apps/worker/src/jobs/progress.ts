import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { asInput, invalid, requiredString } from "../settings/members";
import { notifyConversationChanged } from "../web-sync-notify";
import type { RouteOptions } from "./acceptance";

// 考え中表示の進捗専用口（impl-contract-20261224 §4）。
// POST /api/v1/runner/jobs/:id/progress
// 既存の runner-api.ts のハンドラは変更せず、ここに独立して置く。
// 進捗の失敗がジョブの状態に影響してはならない：形の不正だけ 400、
// それ以外は常に 200 で { accepted } を返す。

const path = "/api/v1/runner/jobs";
const MAX_BODY_BYTES = 1024;
const MAX_TEXT_BYTES = 384;
const MAX_PHASE_BYTES = 128;
const MAX_UPSERT_ATTEMPTS = 3;

const textEncoder = new TextEncoder();

function utf8Length(value: string): number {
  return textEncoder.encode(value).length;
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

    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const nowIso = new Date(now()).toISOString();
    type LiveProgressRow = {
      attempt_generation: number;
      kind: string;
      phase: string | null;
      live_text: string | null;
    };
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

    let previousKnown = false;
    let previous: LiveProgressRow | null = null;
    let accepted = false;
    for (let attempt = 0; attempt < MAX_UPSERT_ATTEMPTS; attempt += 1) {
      previousKnown = false;
      previous = null;
      try {
        previous = await db
          .prepare(
            `SELECT attempt_generation, kind, phase, live_text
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
        break;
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
        break;
      }
    }
    // 進捗の反映が確定し、かつ公開表示内容（または世代）が実際に変わった時だけ通知する。
    const shouldNotify =
      accepted &&
      previousKnown &&
      (previous === null ||
        previous.attempt_generation !== generation ||
        previous.kind !== kind ||
        previous.phase !== phase ||
        previous.live_text !== text);
    if (shouldNotify) {
      try {
        const job = await db
          .prepare("SELECT conversation_id FROM ai_jobs WHERE id = ?")
          .bind(id)
          .first<{ conversation_id: string }>();
        if (job) await notifyConversationChanged(c.env, [job.conversation_id]);
      } catch {
        // 通知経路の失敗は進捗の受理応答へ波及させない。
      }
    }
    return c.json({ accepted });
  });
}
