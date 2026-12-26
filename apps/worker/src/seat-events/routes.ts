import type { Context, Hono } from "hono";
import type { AppEnv } from "../env";
import { resolveMcpPrincipal } from "../mcp/auth";
import { readInput, requiredString } from "../settings/members";
import {
  listPendingSeatEvents,
  markSeatEventDelivered,
  markSeatEventUnknown,
  type SeatEventRow,
} from "./outbox";

/**
 * リレー向けの内部エンドポイント（EV-1b）。
 *
 * 主体解決は MCP の口と同じ「接続レコード＋Bearer」の仕組みを通し、
 *   接続が有効（失効・期限切れでない）
 *   ∧ qualification が actor
 *   ∧ 接続が束縛するメンバーのプロバイダが seat_relay
 * の3条件をすべて満たすときだけ受け付ける。拒否の理由は本文に出さない
 * （どの条件で落ちたかを呼び出し側へ教えない）。
 *
 * 一覧が返すのは配信判定に必要な signal の列だけにして、本文・内容にあたる列は
 * どれだけ行に増えても外へ出さない（列は明示的に射影する）。
 */

export type SeatEventRouteOptions = {
  now?: () => number;
};

const PENDING_PATH = "/api/v1/seat-events/pending";
const DELIVERED_PATH = "/api/v1/seat-events/:eventId/delivered";
const UNKNOWN_PATH = "/api/v1/seat-events/:eventId/unknown";

/** `limit` の既定値と上限。範囲外の値は既定へ戻さず、範囲へ丸める。 */
const PENDING_DEFAULT_LIMIT = 50;
const PENDING_MAX_LIMIT = 200;

/** リレーとして扱うプロバイダ。 */
const SEAT_RELAY_PROVIDER_KEY = "seat_relay";

/**
 * 一覧に載せる signal。本文・内容は含めない。
 * 応答の形をこの型で固定し、outbox 側の列が増えても漏れないようにする。
 */
export type SeatEventSignal = {
  event_id: string;
  job_id: string;
  generation: number;
  request_sha256: string;
  kind: string;
  member_id: string;
  issued_at: string;
};

/**
 * 配信結果の記録。outbox の戻り値は updated / already / conflict の3つで、
 * 対象の行が無い場合は missing として扱う（404 へ対応づける）。
 */
type MarkOutcome = "updated" | "already" | "conflict" | "missing";

const SELECT_MEMBER_PROVIDER_KEY = `
  SELECT p.provider_key AS provider_key
  FROM ai_members m JOIN ai_providers p ON p.id = m.provider_id
  WHERE m.id = ?1
`;

/** signal の射影。ここに無い列は応答へ出さない。 */
function toSignal(row: SeatEventRow): SeatEventSignal {
  return {
    event_id: row.event_id,
    job_id: row.job_id,
    generation: row.generation,
    request_sha256: row.request_sha256,
    kind: row.kind,
    member_id: row.member_id,
    issued_at: row.issued_at,
  };
}

/**
 * `limit` を [1, PENDING_MAX_LIMIT] へ丸める。
 * 数値として読めない値（空・非数値）は既定値に倒す。桁あふれは上限で止まる。
 */
function clampPendingLimit(raw: string | undefined): number {
  if (raw === undefined) {
    return PENDING_DEFAULT_LIMIT;
  }
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    return PENDING_DEFAULT_LIMIT;
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    return PENDING_MAX_LIMIT;
  }
  return Math.min(Math.max(Math.trunc(value), 1), PENDING_MAX_LIMIT);
}

/**
 * リレー接続の検査。通してよければ null、拒否なら応答を返す。
 * 拒否の本文は「認証が通らない」「接続が使えない」の2種だけにし、
 * トークン・ハッシュ・どの条件で落ちたかは一切含めない。
 */
async function denyUnlessSeatRelay(
  c: Context<AppEnv>,
  now: () => number,
): Promise<Response | null> {
  const outcome = await resolveMcpPrincipal(
    c.env.APP_DB,
    c.req.header("Authorization"),
    new Date(now()).toISOString(),
  );
  if (!outcome.ok) {
    return c.json({ error: outcome.failure.code }, outcome.failure.status);
  }

  // 資格は actor だけ。viewer 接続は読み取り専用なので、ここでは使えない。
  if (outcome.principal.qualification !== "actor") {
    return c.json({ error: "connection_inactive" }, 403);
  }

  // 接続レコードの付与だけを信じず、メンバーのプロバイダを毎回引き直す。
  const provider = await c.env.APP_DB.prepare(SELECT_MEMBER_PROVIDER_KEY)
    .bind(outcome.principal.member_id)
    .first<{ provider_key: string }>();
  if (provider?.provider_key !== SEAT_RELAY_PROVIDER_KEY) {
    return c.json({ error: "connection_inactive" }, 403);
  }

  return null;
}

/** 記録結果の対応づけ。updated / already は同じ 200 にまとめる。 */
function markStatus(outcome: MarkOutcome): 200 | 404 | 409 {
  if (outcome === "conflict") {
    return 409;
  }
  if (outcome === "missing") {
    return 404;
  }
  return 200;
}

/** 記録結果の応答。内部の状態や対象の有無を本文で説明しない。 */
function markResponse(c: Context<AppEnv>, outcome: MarkOutcome): Response {
  const status = markStatus(outcome);
  if (status === 409) {
    return c.json({ error: "conflict" }, 409);
  }
  if (status === 404) {
    return c.json({ error: "not_found" }, 404);
  }
  return c.json({ ok: true }, 200);
}

export function registerSeatEventRoutes(
  worker: Hono<AppEnv>,
  { now = Date.now }: SeatEventRouteOptions = {},
): void {
  // GET /api/v1/seat-events/pending — 未配信の signal を古い順に返す。
  worker.get(PENDING_PATH, async (c) => {
    // Hono は HEAD を GET のルートへディスパッチするため、実際のメソッドを確認する。
    if (c.req.raw.method !== "GET") {
      return c.notFound();
    }
    c.header("Cache-Control", "private, no-store");

    const denied = await denyUnlessSeatRelay(c, now);
    if (denied !== null) {
      return denied;
    }

    const rows = await listPendingSeatEvents(c.env.APP_DB, clampPendingLimit(c.req.query("limit")));
    return c.json({ events: rows.map(toSignal) });
  });

  // POST /api/v1/seat-events/:eventId/delivered — 配信済みの記録。
  worker.post(DELIVERED_PATH, async (c) => {
    c.header("Cache-Control", "private, no-store");

    const denied = await denyUnlessSeatRelay(c, now);
    if (denied !== null) {
      return denied;
    }

    const input = await readInput(c.req.raw);
    const deliveredAt = requiredString(input, "delivered_at");
    const outcome: MarkOutcome = await markSeatEventDelivered(
      c.env.APP_DB,
      c.req.param("eventId"),
      deliveredAt,
    );
    return markResponse(c, outcome);
  });

  // POST /api/v1/seat-events/:eventId/unknown — 配信結果が不明であることの記録。
  worker.post(UNKNOWN_PATH, async (c) => {
    c.header("Cache-Control", "private, no-store");

    const denied = await denyUnlessSeatRelay(c, now);
    if (denied !== null) {
      return denied;
    }

    const outcome: MarkOutcome = await markSeatEventUnknown(c.env.APP_DB, c.req.param("eventId"));
    return markResponse(c, outcome);
  });
}
