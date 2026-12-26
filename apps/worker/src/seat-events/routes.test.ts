import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv, WorkerEnv } from "../env";
import { registerSeatEventRoutes } from "./routes";

/**
 * outbox.ts は別作業単位で実装される。ここでは契約（3関数）だけを差し替え、
 * ルート側の認証・射影・状態碼の対応だけを試験する。
 */
const outbox = vi.hoisted(() => ({
  listPendingSeatEvents: vi.fn(),
  markSeatEventDelivered: vi.fn(),
  markSeatEventUnknown: vi.fn(),
}));

vi.mock("./outbox", () => outbox);

const NOW_ISO = "2026-12-23T00:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const RELAY_TOKEN = "relay-secret-token";
const OTHER_TOKEN = "other-secret-token";
const EXPIRED_AT = "2026-12-22T00:00:00.000Z";
const FUTURE_AT = "2027-01-01T00:00:00.000Z";
const SIGNAL_KEYS = [
  "event_id",
  "generation",
  "issued_at",
  "job_id",
  "kind",
  "member_id",
  "request_sha256",
];

type ConnectionRow = {
  id: string;
  member_id: string;
  qualification: string;
  status: string;
  include_main: number;
  secret_hash_current: string;
  secret_hash_next: string | null;
  expires_at: string | null;
  member_name: string;
  member_is_archived: number;
};

type Fixture = {
  connections: ConnectionRow[];
  providerKey: string | null;
};

type SeatEventRowLike = {
  id: string;
  event_id: string;
  job_id: string;
  generation: number;
  request_sha256: string;
  kind: string;
  member_id: string;
  status: string;
  issued_at: string;
  delivered_at: string | null;
};

function connectionRow(overrides: Partial<ConnectionRow> & { secretHash: string }): ConnectionRow {
  const { secretHash, ...rest } = overrides;
  return {
    id: "conn-1",
    member_id: "member-relay",
    qualification: "actor",
    status: "active",
    include_main: 0,
    secret_hash_current: secretHash,
    secret_hash_next: null,
    expires_at: FUTURE_AT,
    member_name: "Seat Relay",
    member_is_archived: 0,
    ...rest,
  };
}

/** 3種の問い合わせ（接続・付与・プロバイダ）だけを答える最小の D1 代用。 */
function fakeDb(fixture: Fixture): D1Database {
  const rowsFor = (sql: string, params: readonly unknown[]): unknown[] => {
    if (sql.includes("FROM mcp_connection_project_grants")) {
      return [];
    }
    if (sql.includes("FROM mcp_connections")) {
      return fixture.connections.filter(
        (row) =>
          row.secret_hash_current === params[0] ||
          (row.secret_hash_next !== null && row.secret_hash_next === params[0]),
      );
    }
    if (sql.includes("JOIN ai_providers")) {
      return fixture.providerKey === null ? [] : [{ provider_key: fixture.providerKey }];
    }
    throw new Error(`unexpected query in test: ${sql}`);
  };

  return {
    prepare(sql: string) {
      let params: readonly unknown[] = [];
      const statement = {
        bind(...bound: unknown[]) {
          params = bound;
          return statement;
        },
        async all() {
          return { results: rowsFor(sql, params), success: true, meta: {} };
        },
        async first() {
          return rowsFor(sql, params)[0] ?? null;
        },
      };
      return statement;
    },
  } as unknown as D1Database;
}

async function relayFixture(overrides: Partial<ConnectionRow> = {}): Promise<Fixture> {
  const secretHash = await defaultWebCryptoSha256Hex(RELAY_TOKEN);
  return {
    connections: [connectionRow({ secretHash, ...overrides })],
    providerKey: "seat_relay",
  };
}

function createApp(fixture: Fixture) {
  const worker = new Hono<AppEnv>();
  registerSeatEventRoutes(worker, { now: () => NOW_MS });
  const env = { APP_DB: fakeDb(fixture) } as unknown as WorkerEnv;
  return {
    pending: (query = "", authorization?: string) =>
      worker.request(
        `https://worker.internal/api/v1/seat-events/pending${query}`,
        {
          method: "GET",
          headers: authorization === undefined ? {} : { Authorization: authorization },
        },
        env,
      ),
    delivered: (eventId: string, body: unknown, authorization?: string) =>
      worker.request(
        `https://worker.internal/api/v1/seat-events/${eventId}/delivered`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(authorization === undefined ? {} : { Authorization: authorization }),
          },
          body: JSON.stringify(body),
        },
        env,
      ),
    unknown: (eventId: string, authorization?: string) =>
      worker.request(
        `https://worker.internal/api/v1/seat-events/${eventId}/unknown`,
        {
          method: "POST",
          headers: authorization === undefined ? {} : { Authorization: authorization },
        },
        env,
      ),
  };
}

function eventRow(index: number): SeatEventRowLike {
  return {
    id: `row-${index}`,
    event_id: `evt-${index}`,
    job_id: `job-${index}`,
    generation: index,
    request_sha256: `sha-${index}`,
    kind: "job_completed",
    member_id: "member-1",
    status: "pending",
    issued_at: `2026-12-23T00:00:0${index}.000Z`,
    delivered_at: null,
  };
}

const BEARER = `Bearer ${RELAY_TOKEN}`;

beforeEach(() => {
  vi.clearAllMocks();
  outbox.listPendingSeatEvents.mockResolvedValue([]);
  outbox.markSeatEventDelivered.mockResolvedValue("updated");
  outbox.markSeatEventUnknown.mockResolvedValue("updated");
});

describe("seat-events relay authentication", () => {
  it("rejects a request without a Bearer token and reveals nothing", async () => {
    const app = createApp(await relayFixture());

    const response = await app.pending();

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(outbox.listPendingSeatEvents).not.toHaveBeenCalled();
  });

  it("rejects an unknown Bearer token", async () => {
    const app = createApp(await relayFixture());

    const response = await app.pending("", `Bearer ${OTHER_TOKEN}`);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("rejects an expired connection", async () => {
    const app = createApp(await relayFixture({ expires_at: EXPIRED_AT }));

    const response = await app.pending("", BEARER);
    const body = await response.text();

    expect(response.status).toBe(403);
    expect(JSON.parse(body)).toEqual({ error: "connection_inactive" });
    expect(body).not.toContain(RELAY_TOKEN);
    expect(body).not.toContain("expired");
    expect(outbox.listPendingSeatEvents).not.toHaveBeenCalled();
  });

  it("rejects a revoked connection", async () => {
    const app = createApp(await relayFixture({ status: "revoked" }));

    const response = await app.pending("", BEARER);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "connection_inactive" });
  });

  it("rejects a viewer connection (qualification mismatch)", async () => {
    const app = createApp(await relayFixture({ qualification: "viewer" }));

    const response = await app.pending("", BEARER);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "connection_inactive" });
    expect(outbox.listPendingSeatEvents).not.toHaveBeenCalled();
  });

  it("rejects a connection whose member is not provided by seat_relay", async () => {
    const fixture = await relayFixture();
    const app = createApp({ ...fixture, providerKey: "muse_gadget" });

    const response = await app.pending("", BEARER);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "connection_inactive" });
    expect(outbox.listPendingSeatEvents).not.toHaveBeenCalled();
  });

  it("rejects a connection whose provider row is missing", async () => {
    const fixture = await relayFixture();
    const app = createApp({ ...fixture, providerKey: null });

    const response = await app.pending("", BEARER);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "connection_inactive" });
  });

  it.each([
    [
      "delivered",
      (app: ReturnType<typeof createApp>) => app.delivered("evt-1", { delivered_at: NOW_ISO }),
    ],
    ["unknown", (app: ReturnType<typeof createApp>) => app.unknown("evt-1")],
  ])("rejects %s without a Bearer token", async (_name, call) => {
    const app = createApp(await relayFixture());

    const response = await call(app);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(outbox.markSeatEventDelivered).not.toHaveBeenCalled();
    expect(outbox.markSeatEventUnknown).not.toHaveBeenCalled();
  });

  it("rejects the write endpoints for a non-seat_relay provider", async () => {
    const fixture = await relayFixture();
    const app = createApp({ ...fixture, providerKey: "muse_gadget" });

    const delivered = await app.delivered("evt-1", { delivered_at: NOW_ISO }, BEARER);
    const unknown = await app.unknown("evt-1", BEARER);

    expect(delivered.status).toBe(403);
    expect(unknown.status).toBe(403);
    expect(outbox.markSeatEventDelivered).not.toHaveBeenCalled();
    expect(outbox.markSeatEventUnknown).not.toHaveBeenCalled();
  });
});

describe("GET /api/v1/seat-events/pending", () => {
  it("returns pending signals in the outbox order (oldest issued_at first)", async () => {
    const rows = [eventRow(1), eventRow(2), eventRow(3)];
    outbox.listPendingSeatEvents.mockResolvedValue(rows);
    const app = createApp(await relayFixture());

    const response = await app.pending("", BEARER);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = (await response.json()) as { events: Array<{ event_id: string }> };
    expect(body.events.map((event) => event.event_id)).toEqual(["evt-1", "evt-2", "evt-3"]);
  });

  it("returns only the signal fields and drops anything else on the row", async () => {
    const row = {
      ...eventRow(1),
      body: "secret message body",
      content: "secret content",
      payload: { secret: true },
    };
    outbox.listPendingSeatEvents.mockResolvedValue([row]);
    const app = createApp(await relayFixture());

    const response = await app.pending("", BEARER);
    const body = (await response.json()) as { events: Array<Record<string, unknown>> };

    expect(Object.keys(body.events[0] ?? {}).sort()).toEqual(SIGNAL_KEYS);
    expect(body.events[0]).toEqual({
      event_id: "evt-1",
      job_id: "job-1",
      generation: 1,
      request_sha256: "sha-1",
      kind: "job_completed",
      member_id: "member-1",
      issued_at: "2026-12-23T00:00:01.000Z",
    });
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it.each([
    ["no limit", "", 50],
    ["limit=5", "?limit=5", 5],
    ["limit=200", "?limit=200", 200],
    ["limit=201", "?limit=201", 200],
    ["limit=1000", "?limit=1000", 200],
    ["limit=99999999999999999999999", "?limit=99999999999999999999999", 200],
    ["limit=0", "?limit=0", 1],
    ["limit=-3", "?limit=-3", 1],
    ["limit=abc", "?limit=abc", 50],
    ["limit=", "?limit=", 50],
    ["limit=1.5", "?limit=1.5", 50],
  ])("clamps the limit (%s)", async (_name, query, expected) => {
    const app = createApp(await relayFixture());

    const response = await app.pending(query, BEARER);

    expect(response.status).toBe(200);
    expect(outbox.listPendingSeatEvents).toHaveBeenCalledTimes(1);
    expect(outbox.listPendingSeatEvents.mock.calls[0]?.[1]).toBe(expected);
  });

  it("passes the APP_DB binding to the outbox", async () => {
    const app = createApp(await relayFixture());

    await app.pending("", BEARER);

    const db = outbox.listPendingSeatEvents.mock.calls[0]?.[0];
    expect(db).toBeDefined();
    expect(typeof db?.prepare).toBe("function");
  });
});

describe("POST /api/v1/seat-events/:eventId/delivered", () => {
  it.each([
    ["updated", 200],
    ["already", 200],
    ["conflict", 409],
    ["missing", 404],
  ])("maps %s to %i", async (outcome, status) => {
    outbox.markSeatEventDelivered.mockResolvedValue(outcome);
    const app = createApp(await relayFixture());

    const response = await app.delivered("evt-1", { delivered_at: NOW_ISO }, BEARER);

    expect(response.status).toBe(status);
    expect(outbox.markSeatEventDelivered).toHaveBeenCalledTimes(1);
    expect(outbox.markSeatEventDelivered.mock.calls[0]?.[1]).toBe("evt-1");
    expect(outbox.markSeatEventDelivered.mock.calls[0]?.[2]).toBe(NOW_ISO);
  });

  it("does not leak the internal outcome in the response body", async () => {
    outbox.markSeatEventDelivered.mockResolvedValue("conflict");
    const app = createApp(await relayFixture());

    const response = await app.delivered("evt-1", { delivered_at: NOW_ISO }, BEARER);
    const body = await response.text();

    expect(JSON.parse(body)).toEqual({ error: "conflict" });
    expect(body).not.toContain("updated");
  });

  it("requires delivered_at", async () => {
    const app = createApp(await relayFixture());

    const response = await app.delivered("evt-1", {}, BEARER);

    expect(response.status).toBe(400);
    expect(outbox.markSeatEventDelivered).not.toHaveBeenCalled();
  });
});

describe("POST /api/v1/seat-events/:eventId/unknown", () => {
  it.each([
    ["updated", 200],
    ["already", 200],
    ["conflict", 409],
    ["missing", 404],
  ])("maps %s to %i", async (outcome, status) => {
    outbox.markSeatEventUnknown.mockResolvedValue(outcome);
    const app = createApp(await relayFixture());

    const response = await app.unknown("evt-9", BEARER);

    expect(response.status).toBe(status);
    expect(outbox.markSeatEventUnknown).toHaveBeenCalledTimes(1);
    expect(outbox.markSeatEventUnknown.mock.calls[0]?.[1]).toBe("evt-9");
  });
});
