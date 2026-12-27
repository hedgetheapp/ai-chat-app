import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { WorkerEnv } from "./env";
import { LIVE_PROGRESS_INTERVAL_MS, resolveLiveProgressMode } from "./live-progress";
import { notifyLiveClear, notifyLiveProgress } from "./web-sync-notify";

const resolveWebSyncSessionMock = vi.fn();

vi.mock("./web-sync-session", () => ({
  resolveWebSyncSession: (...args: unknown[]) => resolveWebSyncSessionMock(...args),
}));

import { WebSyncHub } from "./web-sync-hub";

type FakeSocket = {
  readyState: number;
  sent: string[];
  closedWith: number | null;
  attachment: unknown;
  send(data: string): void;
  close(code?: number): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
};

function createFakeSocket(
  subscriptions: string[],
  expiresAtMs: number,
  overrides: { appUserId?: string; connectionId?: string; sessionHash?: string } = {},
): FakeSocket {
  const socket: FakeSocket = {
    readyState: 1,
    sent: [],
    closedWith: null,
    attachment: {
      kind: "web-sync",
      appUserId: overrides.appUserId ?? "user-1",
      connectionId: overrides.connectionId ?? "conn-1",
      sessionHash: overrides.sessionHash ?? "a".repeat(64),
      sessionExpiresAtMs: expiresAtMs,
      connectedAt: Date.now(),
      expiresAtMs,
      subscriptions,
      epochs: {},
      pending: {},
      rateWindowStartMs: Date.now(),
      rateCount: 0,
    },
    send(data: string) {
      socket.sent.push(data);
    },
    close(code = 1000) {
      socket.closedWith = code;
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

function createHub(sockets: FakeSocket[]) {
  let scheduledAlarm: number | null = null;
  const ctx = {
    setWebSocketAutoResponse: vi.fn(),
    getWebSockets: () => sockets as unknown as WebSocket[],
    acceptWebSocket: vi.fn(),
    storage: {
      setAlarm: vi.fn(async (ts: number) => {
        scheduledAlarm = ts;
      }),
      deleteAlarm: vi.fn(async () => {
        scheduledAlarm = null;
      }),
    },
  };
  const env = {} as WorkerEnv;
  const hub = new WebSyncHub(ctx as unknown as DurableObjectState, env);
  // vitest.config.ts の cloudflare:workers スタブ（空の DurableObject）は ctx/env を代入しないため補う。
  (hub as unknown as { ctx: unknown; env: unknown }).ctx = ctx;
  (hub as unknown as { ctx: unknown; env: unknown }).env = env;
  return {
    hub,
    ctx,
    getScheduledAlarm: () => scheduledAlarm,
  };
}

function liveRequest(body: unknown): Request {
  return new Request("https://web-sync-hub.internal/live", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function clearRequest(body: unknown): Request {
  return new Request("https://web-sync-hub.internal/live-clear", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function validPhase(overrides: Record<string, unknown> = {}) {
  return {
    conversation_id: "conv-1",
    job_id: "job-1",
    attempt_generation: 1,
    seq: 1,
    kind: "phase",
    phase: "thinking",
    live_text: null,
    updated_at: new Date(Date.now()).toISOString(),
    deliver: true,
    ...overrides,
  };
}

function sentJson(socket: FakeSocket, index: number) {
  const raw = socket.sent[index];
  expect(raw).toBeDefined();
  if (raw === undefined) {
    throw new Error(`missing sent frame at index ${index}`);
  }
  return JSON.parse(raw);
}

function validSummary(overrides: Record<string, unknown> = {}) {
  return {
    conversation_id: "conv-1",
    job_id: "job-1",
    attempt_generation: 1,
    seq: 1,
    kind: "public_summary",
    phase: null,
    live_text: "checking",
    updated_at: new Date(Date.now()).toISOString(),
    deliver: true,
    ...overrides,
  };
}

describe("live-progress mode resolution", () => {
  test("LIVE_PROGRESS_INTERVAL_MS は 900", () => {
    expect(LIVE_PROGRESS_INTERVAL_MS).toBe(900);
  });

  test("on は WEB_SYNC_MODE=primary の時だけ有効、それ以外は shadow、未設定・不正値は off", () => {
    expect(resolveLiveProgressMode({ LIVE_PROGRESS_MODE: "on", WEB_SYNC_MODE: "primary" })).toBe(
      "on",
    );
    expect(resolveLiveProgressMode({ LIVE_PROGRESS_MODE: "on", WEB_SYNC_MODE: "shadow" })).toBe(
      "shadow",
    );
    expect(resolveLiveProgressMode({ LIVE_PROGRESS_MODE: "on", WEB_SYNC_MODE: "off" })).toBe(
      "shadow",
    );
    expect(resolveLiveProgressMode({ LIVE_PROGRESS_MODE: "on" })).toBe("shadow");
    expect(resolveLiveProgressMode({ LIVE_PROGRESS_MODE: "shadow", WEB_SYNC_MODE: "off" })).toBe(
      "shadow",
    );
    expect(resolveLiveProgressMode({ LIVE_PROGRESS_MODE: "off", WEB_SYNC_MODE: "primary" })).toBe(
      "off",
    );
    expect(resolveLiveProgressMode({ WEB_SYNC_MODE: "primary" })).toBe("off");
    expect(resolveLiveProgressMode({ LIVE_PROGRESS_MODE: "bogus", WEB_SYNC_MODE: "primary" })).toBe(
      "off",
    );
  });
});

describe("web-sync-notify live helpers", () => {
  test("notifyLiveProgress と notifyLiveClear は /live・/live-clear へ宛先確認後に送る", async () => {
    const calls: Array<{ name: string; url: string; body: unknown }> = [];
    const env = {
      WEB_SYNC_MODE: "primary",
      APP_DB: {
        prepare() {
          return {
            bind() {
              return this;
            },
            async all() {
              return { results: [{ id: "user-1" }] };
            },
          };
        },
      },
      WEB_SYNC_HUB: {
        idFromName: (name: string) => name,
        get: (name: string) => ({
          async fetch(url: string, init?: { body?: string }) {
            calls.push({ name, url, body: init?.body ? JSON.parse(init.body) : null });
            return new Response(null, { status: 200 });
          },
        }),
      },
    } as unknown as WorkerEnv;

    const payload = validPhase({ deliver: false });
    await notifyLiveProgress(env, payload as Parameters<typeof notifyLiveProgress>[1]);
    await notifyLiveClear(env, "job-1");

    expect(calls).toEqual([
      { name: "web-sync:user-1", url: "https://web-sync-hub.internal/live", body: payload },
      {
        name: "web-sync:user-1",
        url: "https://web-sync-hub.internal/live-clear",
        body: { job_id: "job-1" },
      },
    ]);
  });

  test("notifyLiveProgress / notifyLiveClear の失敗は握りつぶされて観測ログへ記録される", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const env = {
        WEB_SYNC_MODE: "primary",
        APP_DB: {
          prepare() {
            return {
              bind() {
                return this;
              },
              async all() {
                return { results: [{ id: "user-1" }] };
              },
            };
          },
        },
        WEB_SYNC_HUB: {
          idFromName: (name: string) => name,
          get: () => ({
            async fetch() {
              throw new Error("secret-failure-detail");
            },
          }),
        },
      } as unknown as WorkerEnv;

      await expect(
        notifyLiveProgress(env, validPhase() as Parameters<typeof notifyLiveProgress>[1]),
      ).resolves.toBeUndefined();
      await expect(notifyLiveClear(env, "job-1")).resolves.toBeUndefined();

      expect(spy).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(spy.mock.calls)).not.toContain("secret-failure-detail");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("WebSyncHub /live and /live-clear", () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalPair = (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T00:00:00.000Z"));
    resolveWebSyncSessionMock.mockReset();
    resolveWebSyncSessionMock.mockResolvedValue({
      expiresAtMs: Date.now() + 60 * 60_000,
    });
    if (!(globalThis as Record<string, unknown>).WebSocket) {
      (globalThis as Record<string, unknown>).WebSocket = { OPEN: 1 };
    }
    (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = class {
      constructor(
        public request: string,
        public response: string,
      ) {}
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as Record<string, unknown>).WebSocket = originalWebSocket;
    (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = originalPair;
  });

  test("/live はキー不一致・型不正・上限超過・kind とフィールドの対応違反を 400 で拒否する", async () => {
    const socket = createFakeSocket(["conv-1"], Date.now() + 60 * 60_000);
    const { hub } = createHub([socket]);

    const missingKey = validPhase();
    delete (missingKey as Record<string, unknown>).deliver;

    const invalidCases: unknown[] = [
      missingKey,
      validPhase({ extra: 1 }),
      validPhase({ conversation_id: "" }),
      validPhase({ job_id: 123 }),
      validPhase({ attempt_generation: 0 }),
      validPhase({ attempt_generation: 1.5 }),
      validPhase({ seq: 0 }),
      validPhase({ seq: -1 }),
      validPhase({ seq: Number.MAX_SAFE_INTEGER + 1 }),
      validPhase({ kind: "other" }),
      validPhase({ deliver: "yes" }),
      validPhase({ updated_at: "not-a-date" }),
      // kind とフィールドの対応違反
      validPhase({ live_text: "should-be-null" }),
      validPhase({ phase: "" }),
      validPhase({ phase: null }),
      validSummary({ phase: "should-be-null" }),
      validSummary({ live_text: null }),
      // バイト上限超過（UTF-8）
      validPhase({ phase: "a".repeat(129) }),
      validPhase({ phase: "あ".repeat(43) }), // 129B
      validSummary({ live_text: "a".repeat(385) }),
      validSummary({ live_text: "あ".repeat(129) }), // 387B
    ];

    for (const payload of invalidCases) {
      const res = await hub.fetch(liveRequest(payload));
      expect(res.status, `expected 400 for ${JSON.stringify(payload)}`).toBe(400);
    }

    // 境界値（ちょうど上限）は受理される
    expect(
      (await hub.fetch(liveRequest(validPhase({ seq: 1, phase: "a".repeat(128) })))).status,
    ).toBe(200);
    expect(
      (await hub.fetch(liveRequest(validSummary({ seq: 2, live_text: "a".repeat(384) })))).status,
    ).toBe(200);
    expect((await hub.fetch(liveRequest(validSummary({ seq: 3, live_text: "" })))).status).toBe(
      200,
    );
  });

  test("更新規則：旧世代破棄・同世代の逆行/重複破棄・新世代無条件置換", async () => {
    const socket = createFakeSocket(["conv-1"], Date.now() + 60 * 60_000);
    const { hub } = createHub([socket]);

    await hub.fetch(
      liveRequest(validSummary({ attempt_generation: 2, seq: 5, live_text: "g2s5" })),
    );
    // 旧世代（gen 1, seq 99）は破棄
    await hub.fetch(
      liveRequest(validSummary({ attempt_generation: 1, seq: 99, live_text: "g1s99" })),
    );
    // 同世代の重複・逆行は破棄
    await hub.fetch(liveRequest(validSummary({ attempt_generation: 2, seq: 5, live_text: "dup" })));
    await hub.fetch(liveRequest(validSummary({ attempt_generation: 2, seq: 4, live_text: "old" })));

    vi.advanceTimersByTime(200);
    await hub.alarm();

    expect(socket.sent).toHaveLength(1);
    const frame1 = sentJson(socket, 0);
    expect(frame1).toEqual({
      v: 1,
      type: "live_progress",
      conversation_id: "conv-1",
      job_id: "job-1",
      attempt_generation: 2,
      seq: 5,
      kind: "public_summary",
      phase: null,
      live_text: "g2s5",
      updated_at: "2026-12-27T00:00:00.000Z",
    });
    expect("deliver" in frame1).toBe(false);

    // 新世代（gen 3, seq 1）は seq が小さくても無条件に置換される
    await hub.fetch(liveRequest(validPhase({ attempt_generation: 3, seq: 1, phase: "retry" })));
    vi.advanceTimersByTime(200);
    await hub.alarm();

    expect(socket.sent).toHaveLength(2);
    const frame2 = sentJson(socket, 1);
    expect(frame2.attempt_generation).toBe(3);
    expect(frame2.seq).toBe(1);
    expect(frame2.phase).toBe("retry");
  });

  test("deliver:false では配信されず、保持状態だけ更新される", async () => {
    const socket = createFakeSocket(["conv-1"], Date.now() + 60 * 60_000);
    const { hub } = createHub([socket]);

    const res = await hub.fetch(
      liveRequest(
        validSummary({ attempt_generation: 1, seq: 5, live_text: "shadow", deliver: false }),
      ),
    );
    expect(res.status).toBe(200);

    vi.advanceTimersByTime(500);
    await hub.alarm();
    expect(socket.sent).toHaveLength(0);

    // 保持済みなので同世代 seq=4 は破棄されて配信されない
    await hub.fetch(
      liveRequest(
        validSummary({ attempt_generation: 1, seq: 4, live_text: "older", deliver: true }),
      ),
    );
    vi.advanceTimersByTime(500);
    await hub.alarm();
    expect(socket.sent).toHaveLength(0);
  });

  test("200ms 集約で最新だけが届き、複数ジョブのフラッシュでセッション検証は接続ごとに1回だけ", async () => {
    const subscribed = createFakeSocket(["conv-1"], Date.now() + 60 * 60_000, {
      connectionId: "conn-sub",
    });
    const other = createFakeSocket(["conv-2"], Date.now() + 60 * 60_000, {
      connectionId: "conn-other",
    });
    const { hub } = createHub([subscribed, other]);

    await hub.fetch(liveRequest(validSummary({ job_id: "job-1", seq: 1, live_text: "one" })));
    vi.advanceTimersByTime(100);
    await hub.fetch(liveRequest(validSummary({ job_id: "job-1", seq: 2, live_text: "two" })));
    await hub.fetch(liveRequest(validSummary({ job_id: "job-1", seq: 3, live_text: "three" })));
    await hub.fetch(liveRequest(validSummary({ job_id: "job-2", seq: 1, live_text: "j2" })));

    // まだ 200ms 未満
    await hub.alarm();
    expect(subscribed.sent).toHaveLength(0);
    expect(resolveWebSyncSessionMock).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(100);
    await hub.alarm();

    expect(other.sent).toHaveLength(0);
    expect(subscribed.sent).toHaveLength(2);
    const frames = subscribed.sent.map((s) => JSON.parse(s));
    const j1 = frames.find((f) => f.job_id === "job-1");
    const j2 = frames.find((f) => f.job_id === "job-2");
    expect(j1.seq).toBe(3);
    expect(j1.live_text).toBe("three");
    expect(j2.seq).toBe(1);
    expect(j2.live_text).toBe("j2");
    // フラッシュ単位で接続ごとに1回だけ検証
    expect(resolveWebSyncSessionMock).toHaveBeenCalledTimes(1);
    // serializeAttachment にはライブ状態を入れない
    expect(JSON.stringify(subscribed.attachment)).not.toContain("three");
  });

  test("/live-clear は不正入力を 400、有効入力で保持状態と未配信保留値を消す", async () => {
    const socket = createFakeSocket(["conv-1"], Date.now() + 60 * 60_000);
    const { hub } = createHub([socket]);

    expect((await hub.fetch(clearRequest({}))).status).toBe(400);
    expect((await hub.fetch(clearRequest({ job_id: "job-1", extra: 1 }))).status).toBe(400);
    expect((await hub.fetch(clearRequest({ job_id: "" }))).status).toBe(400);

    await hub.fetch(liveRequest(validSummary({ job_id: "job-1", attempt_generation: 2, seq: 10 })));
    expect((await hub.fetch(clearRequest({ job_id: "job-1" }))).status).toBe(200);

    vi.advanceTimersByTime(200);
    await hub.alarm();
    expect(socket.sent).toHaveLength(0);

    // 消えているので旧世代・小さい seq も新規として受理・配信される
    await hub.fetch(
      liveRequest(
        validSummary({ job_id: "job-1", attempt_generation: 1, seq: 1, live_text: "fresh" }),
      ),
    );
    vi.advanceTimersByTime(200);
    await hub.alarm();
    expect(socket.sent).toHaveLength(1);
    expect(sentJson(socket, 0).live_text).toBe("fresh");
  });

  test("TTL（120秒）超過後に alarm 掃除で保持状態が破棄される", async () => {
    const socket = createFakeSocket(["conv-1"], Date.now() + 60 * 60_000);
    const { hub, getScheduledAlarm } = createHub([socket]);

    await hub.fetch(
      liveRequest(
        validSummary({ attempt_generation: 5, seq: 10, live_text: "stale", deliver: false }),
      ),
    );
    const alarmAt = getScheduledAlarm();
    expect(alarmAt).toBe(Date.now() + 120_000);

    // 119秒時点ではまだ残っている（同世代 seq=1 は破棄）
    vi.advanceTimersByTime(119_000);
    await hub.alarm();
    await hub.fetch(
      liveRequest(validSummary({ attempt_generation: 5, seq: 1, live_text: "still-blocked" })),
    );
    vi.advanceTimersByTime(200);
    await hub.alarm();
    expect(socket.sent).toHaveLength(0);

    // 最終更新から120秒経過 → alarm 掃除で破棄される
    vi.advanceTimersByTime(1_000);
    await hub.alarm();

    await hub.fetch(
      liveRequest(validSummary({ attempt_generation: 1, seq: 1, live_text: "after-ttl" })),
    );
    vi.advanceTimersByTime(200);
    await hub.alarm();
    expect(socket.sent).toHaveLength(1);
    expect(sentJson(socket, 0).live_text).toBe("after-ttl");
  });

  test("保持件数上限64件を超えると updated_at が最も古いエントリから落ちる", async () => {
    const socket = createFakeSocket(["conv-1"], Date.now() + 60 * 60_000);
    const { hub } = createHub([socket]);

    const baseMs = Date.parse("2026-12-27T00:00:00.000Z");
    for (let i = 0; i < 65; i += 1) {
      await hub.fetch(
        liveRequest(
          validSummary({
            job_id: `job-${i}`,
            attempt_generation: 2,
            seq: 5,
            live_text: `t-${i}`,
            updated_at: new Date(baseMs + i * 1_000).toISOString(),
            deliver: false,
          }),
        ),
      );
    }

    // job-1 はまだ保持されているので旧世代 seq=1 は破棄される（再挿入で上限超過させないよう先に検証）
    await hub.fetch(
      liveRequest(
        validSummary({
          job_id: "job-1",
          attempt_generation: 1,
          seq: 1,
          live_text: "job1-kept",
          updated_at: new Date(baseMs + 70_000).toISOString(),
          deliver: true,
        }),
      ),
    );
    // job-0 は落ちているので旧世代 seq=1 が受理される
    await hub.fetch(
      liveRequest(
        validSummary({
          job_id: "job-0",
          attempt_generation: 1,
          seq: 1,
          live_text: "job0-evicted",
          updated_at: new Date(baseMs + 71_000).toISOString(),
          deliver: true,
        }),
      ),
    );

    vi.advanceTimersByTime(200);
    await hub.alarm();

    expect(socket.sent).toHaveLength(1);
    expect(sentJson(socket, 0).live_text).toBe("job0-evicted");
  });
});
