import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { WorkerEnv } from "./env";
import { SeatHub } from "./seat-hub";

// U1＋U2 設計書 §2.2（SeatHub の送信契約）の単体試験。
// 実物の DO alarm は 5 秒ごとに走るため、検証と送信の間で期限が到来する場合分け
// （§4 観点7(b)(c)）と、検証の読み取りが途中で失敗する場合（§4 観点2・7(a)）は
// ここで時刻と D1 を直接おさえて固定する。

type SeatRowFixture = {
  member_id: string;
  status: string;
  expires_at: string | null;
  secret_hash_current: string;
  secret_hash_next: string | null;
  qualification: string;
  member_is_archived: number;
  provider_key: string;
};

type FakeSocket = {
  readyState: number;
  sent: string[];
  closedWith: string | null;
  attachment: unknown;
  failSend: boolean;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
};

const SEAT_SECRET_HASH = "a".repeat(64);
const MEMBER_ID = "seat-member";
const CONNECTION_ID = "seat-connection";

function createFakeSocket(
  connectionId: string,
  expiresAt: number,
  options: { secretHash?: string; failSend?: boolean; attachment?: unknown } = {},
): FakeSocket {
  const socket: FakeSocket = {
    readyState: 1,
    sent: [],
    closedWith: null,
    failSend: options.failSend ?? false,
    attachment:
      options.attachment === undefined
        ? {
            kind: "seat",
            connectionId,
            memberId: MEMBER_ID,
            secretHash: options.secretHash ?? SEAT_SECRET_HASH,
            connectedAt: Date.now(),
            expiresAt,
          }
        : options.attachment,
    send(data: string) {
      if (socket.failSend) throw new Error("socket send failed");
      socket.sent.push(data);
    },
    close(_code = 1000, reason = "") {
      socket.closedWith = reason;
      socket.readyState = 3;
    },
    serializeAttachment(value: unknown) {
      socket.attachment = structuredClone(value);
    },
    deserializeAttachment() {
      return structuredClone(socket.attachment);
    },
  };
  return socket;
}

function seatRow(overrides: Partial<SeatRowFixture> = {}): SeatRowFixture {
  return {
    member_id: MEMBER_ID,
    status: "active",
    expires_at: null,
    secret_hash_current: SEAT_SECRET_HASH,
    secret_hash_next: null,
    qualification: "viewer",
    member_is_archived: 0,
    provider_key: "muse_gadget",
    ...overrides,
  };
}

type DbHandler = (connectionId: string, callIndex: number) => SeatRowFixture | null;

function createDb(handler: DbHandler) {
  const readConnectionIds: string[] = [];
  const db = {
    prepare(_sql: string) {
      return {
        bind(connectionId: string) {
          return {
            async first() {
              readConnectionIds.push(connectionId);
              return handler(connectionId, readConnectionIds.length);
            },
          };
        },
      };
    },
  };
  return { db, readConnectionIds };
}

function createHub(sockets: FakeSocket[], db: unknown) {
  const storage = {
    get: vi.fn(async () => undefined),
    put: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    setAlarm: vi.fn(async () => undefined),
    deleteAlarm: vi.fn(async () => undefined),
  };
  const ctx = {
    getWebSockets: () => sockets as unknown as WebSocket[],
    acceptWebSocket: vi.fn(),
    setWebSocketAutoResponse: vi.fn(),
    storage,
  };
  const env = { APP_DB: db } as unknown as WorkerEnv;
  const hub = new SeatHub(ctx as unknown as DurableObjectState, env);
  return { hub, storage };
}

function wakeup(
  overrides: Partial<{ job_id: string; generation: number; request_sha256: string | null }> = {},
) {
  return {
    job_id: "job-1",
    generation: 2,
    request_sha256: "b".repeat(64),
    ...overrides,
  };
}

describe("SeatHub.notifyJob / notifyJobCancel の送信契約（§2.2）", () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    if (!(globalThis as Record<string, unknown>).WebSocket) {
      (globalThis as Record<string, unknown>).WebSocket = { OPEN: 1 };
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    (globalThis as Record<string, unknown>).WebSocket = originalWebSocket;
  });

  test("認可済みの接続にだけ合図を送り、配信できた接続数を返す", async () => {
    const now = Date.now();
    const authorized = createFakeSocket(CONNECTION_ID, now + 60_000);
    const revoked = createFakeSocket("connection-suspended", now + 60_000);
    const secretMismatch = createFakeSocket("connection-secret", now + 60_000, {
      secretHash: "c".repeat(64),
    });
    const { db } = createDb((connectionId) => {
      if (connectionId === "connection-suspended") return seatRow({ status: "suspended" });
      if (connectionId === "connection-secret") return seatRow();
      return seatRow();
    });
    const { hub, storage } = createHub([authorized, revoked, secretMismatch], db);

    const delivered = await hub.notifyJob(wakeup());

    expect(delivered).toBe(1);
    expect(authorized.sent).toEqual([
      JSON.stringify({
        type: "seat_job_wakeup",
        job_id: "job-1",
        generation: 2,
        request_sha256: "b".repeat(64),
      }),
    ]);
    expect(revoked.sent).toEqual([]);
    expect(secretMismatch.sent).toEqual([]);
    // notify は接続を閉じない（閉じる判断は alarm／connect の経路だけ）。
    expect(revoked.closedWith).toBeNull();
    expect(secretMismatch.closedWith).toBeNull();
    // 格子・alarm へ干渉しない。
    expect(storage.put).not.toHaveBeenCalled();
    expect(storage.setAlarm).not.toHaveBeenCalled();
  });

  test("取消合図は job_id だけを載せて送る", async () => {
    const socket = createFakeSocket(CONNECTION_ID, Date.now() + 60_000);
    const { db } = createDb(() => seatRow());
    const { hub } = createHub([socket], db);

    expect(await hub.notifyJobCancel({ job_id: "job-9" })).toBe(1);
    expect(socket.sent).toEqual([JSON.stringify({ type: "seat_job_cancel", job_id: "job-9" })]);
  });

  test("OPEN でない接続・attachment が読めない接続・期限切れの接続は送らず、閉じもしない", async () => {
    const now = Date.now();
    const notOpen = createFakeSocket(CONNECTION_ID, now + 60_000);
    notOpen.readyState = 2;
    const unreadable = createFakeSocket("connection-unreadable", now + 60_000, {
      attachment: { kind: "seat", connectionId: "connection-unreadable" },
    });
    const expired = createFakeSocket("connection-expired", now - 1);
    const { db, readConnectionIds } = createDb(() => seatRow());
    const { hub } = createHub([notOpen, unreadable, expired], db);

    expect(await hub.notifyJob(wakeup())).toBe(0);

    expect(notOpen.sent).toEqual([]);
    expect(unreadable.sent).toEqual([]);
    expect(expired.sent).toEqual([]);
    expect(notOpen.closedWith).toBeNull();
    expect(unreadable.closedWith).toBeNull();
    expect(expired.closedWith).toBeNull();
    // 期限内で attachment が読める接続だけが D1 の照合まで進む。
    expect(readConnectionIds).toEqual([]);
  });

  test("照合が undefined になる接続（行なし・別プロバイダ・アーカイブ済みメンバー）には送らない", async () => {
    const now = Date.now();
    const missingRow = createFakeSocket("connection-missing", now + 60_000);
    const otherProvider = createFakeSocket("connection-other-provider", now + 60_000);
    const archivedMember = createFakeSocket("connection-archived", now + 60_000);
    const { db } = createDb((connectionId) => {
      if (connectionId === "connection-missing") return null;
      if (connectionId === "connection-other-provider") {
        return seatRow({ provider_key: "dots" });
      }
      return seatRow({ member_is_archived: 1 });
    });
    const { hub } = createHub([missingRow, otherProvider, archivedMember], db);

    expect(await hub.notifyJob(wakeup())).toBe(0);
    expect(missingRow.sent).toEqual([]);
    expect(otherProvider.sent).toEqual([]);
    expect(archivedMember.sent).toEqual([]);
    expect(missingRow.closedWith).toBeNull();
    expect(otherProvider.closedWith).toBeNull();
    expect(archivedMember.closedWith).toBeNull();
  });

  test("先行照合中に期限が来た次の接続は D1 に触れず、有効な接続には送る", async () => {
    const start = 1_000_000;
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const first = createFakeSocket("first", start + 60_000);
    const second = createFakeSocket("second", start + 10);
    const { db, readConnectionIds } = createDb((id) => {
      if (id === "second") throw new Error("expired connection must not be looked up");
      now = start + 10;
      return seatRow();
    });
    const { hub } = createHub([first, second], db);
    const signal = wakeup();

    const delivered = await hub.notifyJob(signal);
    expect(readConnectionIds).toEqual(["first"]);
    expect(delivered).toBe(1);
    expect(first.sent).toEqual([JSON.stringify({ type: "seat_job_wakeup", ...signal })]);
    expect(second.sent).toEqual([]);
    expect(first.closedWith).toBeNull();
    expect(second.closedWith).toBeNull();
  });

  test("2本目の接続の D1 読み取りが失敗したら、全件送信ゼロ・切断ゼロ（§2.2 手順3）", async () => {
    const now = Date.now();
    const first = createFakeSocket("connection-1", now + 60_000);
    const second = createFakeSocket("connection-2", now + 60_000);
    const { db, readConnectionIds } = createDb((_connectionId, callIndex) => {
      if (callIndex === 2) throw new Error("D1 read failed");
      return seatRow();
    });
    const { hub } = createHub([first, second], db);

    expect(await hub.notifyJob(wakeup())).toBe(0);

    // 1本目の読み取りは成功しているが、その回は1件も送らない。
    expect(readConnectionIds).toEqual(["connection-1", "connection-2"]);
    expect(first.sent).toEqual([]);
    expect(second.sent).toEqual([]);
    expect(first.closedWith).toBeNull();
    expect(second.closedWith).toBeNull();
  });

  test("検証後に接続自身の expiresAt が到来したソケットだけを送らない（§2.2 手順4）", async () => {
    const clock = 1_000_000;
    let now = clock;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const expiring = createFakeSocket("connection-expiring", clock + 1_000);
    const healthy = createFakeSocket("connection-healthy", clock + 60_000);
    const { db } = createDb((_connectionId, callIndex) => {
      // 検証の読み取り中に時計を進める（検証は読み取り前の時刻で判定済み）。
      if (callIndex === 1) now = clock + 5_000;
      return seatRow();
    });
    const { hub } = createHub([expiring, healthy], db);

    expect(await hub.notifyJob(wakeup())).toBe(1);

    expect(expiring.sent).toEqual([]);
    expect(healthy.sent).toEqual([
      JSON.stringify({
        type: "seat_job_wakeup",
        job_id: "job-1",
        generation: 2,
        request_sha256: "b".repeat(64),
      }),
    ]);
    // 期限到来は「送らない」だけで、閉じない。
    expect(expiring.closedWith).toBeNull();
  });

  test("検証後に資格の authUntil が到来したソケットだけを送らない（§2.2 手順4）", async () => {
    const clock = 1_000_000;
    let now = clock;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const expiringAuth = createFakeSocket("connection-auth", clock + 60_000);
    const healthy = createFakeSocket("connection-healthy", clock + 60_000);
    const { db } = createDb((connectionId, callIndex) => {
      if (callIndex === 1) now = clock + 5_000;
      if (connectionId === "connection-auth") {
        // 資格の期限（接続寿命とは別物）だけが検証後に到来する。
        return seatRow({
          qualification: "actor",
          expires_at: new Date(clock + 1_000).toISOString(),
        });
      }
      return seatRow({ qualification: "viewer", expires_at: null });
    });
    const { hub } = createHub([expiringAuth, healthy], db);

    expect(await hub.notifyJob(wakeup())).toBe(1);

    expect(expiringAuth.sent).toEqual([]);
    expect(healthy.sent).toHaveLength(1);
    expect(expiringAuth.closedWith).toBeNull();
  });

  test("片方の送信が例外でも、もう片方には届く（§2.2 手順4）", async () => {
    const now = Date.now();
    const broken = createFakeSocket(CONNECTION_ID, now + 60_000, { failSend: true });
    const healthy = createFakeSocket("connection-healthy", now + 60_000);
    const { db } = createDb(() => seatRow());
    const { hub } = createHub([broken, healthy], db);

    expect(await hub.notifyJobCancel({ job_id: "job-2" })).toBe(1);
    expect(broken.sent).toEqual([]);
    expect(healthy.sent).toEqual([JSON.stringify({ type: "seat_job_cancel", job_id: "job-2" })]);
    expect(broken.closedWith).toBeNull();
  });
});
