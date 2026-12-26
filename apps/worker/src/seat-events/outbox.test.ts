import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  enqueueSeatEvent,
  listPendingSeatEvents,
  markSeatEventDelivered,
  markSeatEventUnknown,
  type SeatEventInput,
  type SeatEventRow,
} from "./outbox";

// マイグレーションの DDL をそのまま当てる。表の定義と module の SQL が食い違えばここで落ちる。
const DDL = readFileSync(
  new URL("../../../../migrations/app/0026_seat_event_outbox.sql", import.meta.url).pathname,
  "utf8",
);

type SqlValue = string | number | null;

/**
 * 実 D1 の代わりに node:sqlite を使う最小の D1 互換アダプタ。
 * module が使う prepare / bind / run / first / all だけを実装する。
 */
function createTestDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(DDL);

  const statement = (sql: string, values: SqlValue[]) => ({
    async run() {
      const result = sqlite.prepare(sql).run(...values);
      return { meta: { changes: Number(result.changes) } };
    },
    async first<T>(): Promise<T | null> {
      return (sqlite.prepare(sql).get(...values) ?? null) as T | null;
    },
    async all<T>(): Promise<{ results: T[] }> {
      return { results: sqlite.prepare(sql).all(...values) as unknown as T[] };
    },
  });

  const db = {
    prepare(sql: string) {
      const bound = (values: SqlValue[]) => ({
        ...statement(sql, values),
        bind: (...next: unknown[]) => bound(next as SqlValue[]),
      });
      return bound([]);
    },
  };

  return {
    db: db as unknown as D1Database,
    rows: () =>
      sqlite
        .prepare("SELECT * FROM seat_event_outbox ORDER BY issued_at ASC, id ASC")
        .all() as unknown as SeatEventRow[],
  };
}

const baseInput: SeatEventInput = {
  jobId: "job-1",
  generation: 1,
  requestSha256: "a".repeat(64),
  kind: "job_assigned",
  memberId: "member-1",
  now: "2026-01-01T00:00:00.000Z",
};

describe("enqueueSeatEvent", () => {
  it("keeps one row for the same job and generation and returns the first event_id", async () => {
    const { db, rows } = createTestDb();

    const first = await enqueueSeatEvent(db, baseInput);
    const second = await enqueueSeatEvent(db, baseInput);

    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.eventId).toBe(first.eventId);
    expect(first.eventId).toMatch(
      /^evt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.event_id).toBe(first.eventId);
  });

  it("gives each generation of the same job its own row", async () => {
    const { db, rows } = createTestDb();

    const first = await enqueueSeatEvent(db, baseInput);
    // issued_at をずらして、行の並び（issued_at, id）が採番の揺れで変わらないようにする。
    const second = await enqueueSeatEvent(db, {
      ...baseInput,
      generation: 2,
      now: "2026-01-01T00:00:01.000Z",
    });

    expect(second.inserted).toBe(true);
    expect(second.eventId).not.toBe(first.eventId);
    expect(rows().map((row) => row.generation)).toEqual([1, 2]);
  });
});

describe("stored row shape", () => {
  it("stores only the signal fields, pending and undelivered", async () => {
    const { db, rows } = createTestDb();

    const { eventId } = await enqueueSeatEvent(db, baseInput);
    const [row] = rows();

    expect(Object.keys(row ?? {}).sort()).toEqual([
      "delivered_at",
      "event_id",
      "generation",
      "id",
      "issued_at",
      "job_id",
      "kind",
      "member_id",
      "request_sha256",
      "status",
    ]);
    expect(row).toEqual({
      id: expect.any(String),
      event_id: eventId,
      job_id: "job-1",
      generation: 1,
      request_sha256: "a".repeat(64),
      kind: "job_assigned",
      member_id: "member-1",
      status: "pending",
      issued_at: "2026-01-01T00:00:00.000Z",
      delivered_at: null,
    });
    // 行の主キーは event_id とは別に採番する。
    expect(row?.id).not.toBe(eventId);
  });
});

describe("listPendingSeatEvents", () => {
  it("returns pending rows oldest issued_at first and applies the limit", async () => {
    const { db } = createTestDb();
    await enqueueSeatEvent(db, { ...baseInput, jobId: "job-mid", now: "2026-01-01T00:00:02.000Z" });
    await enqueueSeatEvent(db, {
      ...baseInput,
      jobId: "job-late",
      now: "2026-01-01T00:00:03.000Z",
    });
    await enqueueSeatEvent(db, {
      ...baseInput,
      jobId: "job-early",
      now: "2026-01-01T00:00:01.000Z",
    });

    const limited = await listPendingSeatEvents(db, 2);

    expect(limited.map((row) => row.job_id)).toEqual(["job-early", "job-mid"]);
    expect(limited[0]).toEqual({
      id: expect.any(String),
      event_id: expect.stringMatching(/^evt_/),
      job_id: "job-early",
      generation: 1,
      request_sha256: "a".repeat(64),
      kind: "job_assigned",
      member_id: "member-1",
      status: "pending",
      issued_at: "2026-01-01T00:00:01.000Z",
      delivered_at: null,
    });
    expect(await listPendingSeatEvents(db, 10)).toHaveLength(3);
    expect(await listPendingSeatEvents(db, 0)).toEqual([]);
  });

  it("skips rows that are no longer pending", async () => {
    const { db } = createTestDb();
    const delivered = await enqueueSeatEvent(db, baseInput);
    const unknown = await enqueueSeatEvent(db, {
      ...baseInput,
      jobId: "job-2",
      now: "2026-01-01T00:00:01.000Z",
    });
    const pending = await enqueueSeatEvent(db, {
      ...baseInput,
      jobId: "job-3",
      now: "2026-01-01T00:00:02.000Z",
    });

    await markSeatEventDelivered(db, delivered.eventId, "2026-01-01T00:01:00.000Z");
    await markSeatEventUnknown(db, unknown.eventId);

    const rows = await listPendingSeatEvents(db, 10);

    expect(rows.map((row) => row.event_id)).toEqual([pending.eventId]);
  });
});

describe("markSeatEventDelivered", () => {
  it("moves a pending row to delivered and records delivered_at", async () => {
    const { db, rows } = createTestDb();
    const { eventId } = await enqueueSeatEvent(db, baseInput);

    const outcome = await markSeatEventDelivered(db, eventId, "2026-01-01T00:01:00.000Z");

    expect(outcome).toBe("updated");
    expect(rows()[0]?.status).toBe("delivered");
    expect(rows()[0]?.delivered_at).toBe("2026-01-01T00:01:00.000Z");
  });

  it("reports already for a delivered row without overwriting delivered_at", async () => {
    const { db, rows } = createTestDb();
    const { eventId } = await enqueueSeatEvent(db, baseInput);
    await markSeatEventDelivered(db, eventId, "2026-01-01T00:01:00.000Z");

    const outcome = await markSeatEventDelivered(db, eventId, "2026-01-01T00:02:00.000Z");

    expect(outcome).toBe("already");
    expect(rows()[0]?.delivered_at).toBe("2026-01-01T00:01:00.000Z");
  });

  it("reports conflict for an unknown row and leaves it unknown", async () => {
    const { db, rows } = createTestDb();
    const { eventId } = await enqueueSeatEvent(db, baseInput);
    await markSeatEventUnknown(db, eventId);

    const outcome = await markSeatEventDelivered(db, eventId, "2026-01-01T00:01:00.000Z");

    expect(outcome).toBe("conflict");
    expect(rows()[0]?.status).toBe("unknown");
    expect(rows()[0]?.delivered_at).toBeNull();
  });
});

describe("markSeatEventUnknown", () => {
  it("moves a pending row to unknown without recording delivery", async () => {
    const { db, rows } = createTestDb();
    const { eventId } = await enqueueSeatEvent(db, baseInput);

    const outcome = await markSeatEventUnknown(db, eventId);

    expect(outcome).toBe("updated");
    expect(rows()[0]?.status).toBe("unknown");
    expect(rows()[0]?.delivered_at).toBeNull();
  });

  it("reports already for an unknown row", async () => {
    const { db, rows } = createTestDb();
    const { eventId } = await enqueueSeatEvent(db, baseInput);
    await markSeatEventUnknown(db, eventId);

    const outcome = await markSeatEventUnknown(db, eventId);

    expect(outcome).toBe("already");
    expect(rows()[0]?.status).toBe("unknown");
  });

  it("reports conflict for a delivered row and leaves it delivered", async () => {
    const { db, rows } = createTestDb();
    const { eventId } = await enqueueSeatEvent(db, baseInput);
    await markSeatEventDelivered(db, eventId, "2026-01-01T00:01:00.000Z");

    const outcome = await markSeatEventUnknown(db, eventId);

    expect(outcome).toBe("conflict");
    expect(rows()[0]?.status).toBe("delivered");
    expect(rows()[0]?.delivered_at).toBe("2026-01-01T00:01:00.000Z");
  });
});
