/**
 * EV-1a: 議席イベント outbox。
 *
 * 議席（dots 接続）へ配るイベントを、配信を試みる前に D1 へ固定する。
 * ここに置くのは「積む」「拾う」「確定する」の3つだけで、配送そのものは行わない。
 *
 * 積むときに預かるのは信号（ジョブ・世代・指紋・種別・メンバー）だけ。
 * 本文やメッセージ内容は受け取らない（引数にも持たない）。
 */

/** 表の status に載る値。この3つ以外は使わない。 */
export type SeatEventStatus = "pending" | "delivered" | "unknown";

/** `seat_event_outbox` の1行。列名は表の列名のまま返す。 */
export type SeatEventRow = {
  id: string;
  event_id: string;
  job_id: string;
  generation: number;
  request_sha256: string;
  kind: string;
  member_id: string;
  status: SeatEventStatus;
  issued_at: string;
  delivered_at: string | null;
};

/**
 * 積むときに渡す信号。本文・内容を運ぶ項目は意図的に持たない。
 * 増やしたくなったら、まず表の列を増やしてよいかを設計へ戻して確認する。
 */
export type SeatEventInput = {
  jobId: string;
  generation: number;
  requestSha256: string;
  kind: string;
  memberId: string;
  now: string;
};

export type EnqueueSeatEventResult = {
  eventId: string;
  inserted: boolean;
};

/**
 * 状態遷移の結果。
 * - 'updated': この呼び出しで状態を変えた
 * - 'already': 既に目的の状態だった（先に別の呼び出しが確定させた）
 * - 'conflict': 反対側の状態に落ちている（配信済みを unknown へ、unknown を配信済みへ動かさない）
 */
export type SeatEventTransition = "updated" | "already" | "conflict";

const SEAT_EVENT_COLUMNS = `id, event_id, job_id, generation, request_sha256, kind, member_id,
  status, issued_at, delivered_at`;

const INSERT_SEAT_EVENT = `
  INSERT INTO seat_event_outbox (
    id, event_id, job_id, generation, request_sha256, kind, member_id, status, issued_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  ON CONFLICT (job_id, generation) DO NOTHING
`;

const SELECT_EVENT_ID_BY_KEY = `
  SELECT event_id FROM seat_event_outbox WHERE job_id = ? AND generation = ?
`;

const SELECT_PENDING_SEAT_EVENTS = `
  SELECT ${SEAT_EVENT_COLUMNS} FROM seat_event_outbox
  WHERE status = 'pending'
  ORDER BY issued_at ASC, id ASC
  LIMIT ?
`;

const MARK_DELIVERED = `
  UPDATE seat_event_outbox
  SET status = 'delivered', delivered_at = ?
  WHERE event_id = ? AND status = 'pending'
`;

const MARK_UNKNOWN = `
  UPDATE seat_event_outbox
  SET status = 'unknown'
  WHERE event_id = ? AND status = 'pending'
`;

const SELECT_STATUS = "SELECT status FROM seat_event_outbox WHERE event_id = ?";

/**
 * 1件積む。(job_id, generation) が同じ行が既にあれば何も入れず、
 * 先に入った行の event_id を返す（冪等）。呼び出し側は何度呼んでもよい。
 */
export async function enqueueSeatEvent(
  db: D1Database,
  input: SeatEventInput,
): Promise<EnqueueSeatEventResult> {
  const eventId = `evt_${crypto.randomUUID()}`;
  const result = await db
    .prepare(INSERT_SEAT_EVENT)
    .bind(
      // 行の主キーは event_id とは別に採番する（event_id は配信先へ渡す公開識別子）。
      crypto.randomUUID(),
      eventId,
      input.jobId,
      input.generation,
      input.requestSha256,
      input.kind,
      input.memberId,
      input.now,
    )
    .run();

  if (result.meta.changes === 1) {
    return { eventId, inserted: true };
  }

  const existing = await db
    .prepare(SELECT_EVENT_ID_BY_KEY)
    .bind(input.jobId, input.generation)
    .first<{ event_id: string }>();
  if (existing === null) {
    throw new Error("seat_event_outbox insert was skipped without an existing row");
  }
  return { eventId: existing.event_id, inserted: false };
}

/** status='pending' の行を古い順に最大 limit 件返す。 */
export async function listPendingSeatEvents(
  db: D1Database,
  limit: number,
): Promise<SeatEventRow[]> {
  const { results } = await db.prepare(SELECT_PENDING_SEAT_EVENTS).bind(limit).all<SeatEventRow>();
  return results;
}

async function readStatus(db: D1Database, eventId: string): Promise<SeatEventStatus> {
  const row = await db.prepare(SELECT_STATUS).bind(eventId).first<{ status: SeatEventStatus }>();
  if (row === null) {
    // 呼び出し側は outbox から読んだ event_id しか渡さない。行が消えているのは想定外。
    throw new Error("seat_event_outbox row is missing");
  }
  return row.status;
}

/** pending の行だけを delivered へ動かす。 */
export async function markSeatEventDelivered(
  db: D1Database,
  eventId: string,
  deliveredAt: string,
): Promise<SeatEventTransition> {
  const result = await db.prepare(MARK_DELIVERED).bind(deliveredAt, eventId).run();
  if (result.meta.changes === 1) {
    return "updated";
  }

  const status = await readStatus(db, eventId);
  if (status === "delivered") {
    return "already";
  }
  if (status === "unknown") {
    return "conflict";
  }
  // pending なら上の UPDATE が必ず1行更新する。ここへ来るのは想定外。
  throw new Error(`seat_event_outbox could not be marked delivered: status=${status}`);
}

/** pending の行だけを unknown へ動かす。 */
export async function markSeatEventUnknown(
  db: D1Database,
  eventId: string,
): Promise<SeatEventTransition> {
  const result = await db.prepare(MARK_UNKNOWN).bind(eventId).run();
  if (result.meta.changes === 1) {
    return "updated";
  }

  const status = await readStatus(db, eventId);
  if (status === "unknown") {
    return "already";
  }
  if (status === "delivered") {
    return "conflict";
  }
  throw new Error(`seat_event_outbox could not be marked unknown: status=${status}`);
}
