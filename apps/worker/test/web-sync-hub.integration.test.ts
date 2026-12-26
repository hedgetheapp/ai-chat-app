import { createHash, randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { WorkerEnv } from "../src/env";
import { resolveWebSyncSession } from "../src/web-sync-session";
import { createHarness, type Harness } from "./harness";

// 束D P-1 実装 S1a（WebSyncHub＋セッション解決モジュール）の受け入れテスト。
// 実装より先に固定した（fail-before / pass-after の対照を取るため）。
// 接続は入口（S1b）を介さず、契約1の内部転送の形で DO へ直接張る。

const appUserId = "websync-acceptance-app-user";
const authUserId = "websync-acceptance-auth-user";
const sessionId = "websync-acceptance-session-id";
const sessionHash = createHash("sha256").update(sessionId).digest("hex");
const convA = "websync-acceptance-conv-a";
const convB = "websync-acceptance-conv-b";
const timeout = 120_000;

const future = () => new Date(Date.now() + 60 * 60_000).toISOString();
const nowIso = () => new Date().toISOString();

async function seed(h: Harness, sessionExpiresAt: string = future()) {
  await h.authDb
    .prepare(
      'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)',
    )
    .bind(authUserId, "Fixture", "fixture@example.com", nowIso(), nowIso())
    .run();
  await h.authDb
    .prepare(
      'INSERT INTO "session" (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind(sessionId, sessionExpiresAt, "fixture-token", nowIso(), nowIso(), authUserId)
    .run();
  await h.appDb
    .prepare(
      "INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(appUserId, authUserId, "Fixture", nowIso(), nowIso())
    .run();
  for (const id of [convA, convB]) {
    await h.appDb
      .prepare(
        "INSERT INTO conversations (id, scope_type, title, created_at, updated_at) VALUES (?, 'main', '', ?, ?)",
      )
      .bind(id, nowIso(), nowIso())
      .run();
  }
}

async function isolated(run: (h: Harness) => Promise<void>, sessionExpiresAt?: string) {
  const h = await createHarness({ webSyncHub: {} });
  try {
    await seed(h, sessionExpiresAt);
    await run(h);
  } finally {
    await h.dispose();
  }
}

type Stub = { fetch: (url: string, init?: unknown) => Promise<any> };

function stubFor(h: Harness): Stub {
  const ns = h.webSyncHub;
  if (!ns) throw new Error("webSyncHub namespace missing");
  return ns.get(ns.idFromName(`web-sync:${appUserId}`)) as unknown as Stub;
}

async function connectRaw(h: Harness, hash: string = sessionHash): Promise<any> {
  return stubFor(h).fetch("https://web-sync-hub.internal/connect", {
    headers: {
      Upgrade: "websocket",
      "X-WebSync-App-User-Id": appUserId,
      "X-WebSync-Connection-Id": randomUUID(),
      "X-WebSync-Session-Hash": hash,
    },
  });
}

async function notify(h: Harness, conversationId: string): Promise<void> {
  await stubFor(h).fetch("https://web-sync-hub.internal/notify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ conversation_id: conversationId }),
  });
}

type Collected = {
  frames: any[];
  closed: Promise<{ code: number; reason: string }>;
  waitFor: (pred: (f: any) => boolean, label: string, budgetMs?: number) => Promise<any>;
  count: (pred: (f: any) => boolean) => number;
};

function collect(ws: any): Collected {
  const frames: any[] = [];
  const listeners: Array<() => void> = [];
  ws.accept();
  ws.addEventListener("message", (e: any) => {
    let parsed: any = e.data;
    if (typeof e.data === "string") {
      try {
        parsed = JSON.parse(e.data);
      } catch {
        parsed = e.data;
      }
    }
    frames.push(parsed);
    for (const fn of [...listeners]) fn();
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.addEventListener("close", (e: any) => resolve({ code: e.code, reason: e.reason })),
  );
  const waitFor = async (pred: (f: any) => boolean, label: string, budgetMs = 15_000) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const hit = frames.find(pred);
      if (hit !== undefined) return hit;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for frame: ${label}; got ${JSON.stringify(frames)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50);
        listeners.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  return {
    frames,
    closed,
    waitFor,
    count: (pred) => frames.filter(pred).length,
  };
}

async function connect(h: Harness): Promise<{ ws: any; c: Collected }> {
  const r = await connectRaw(h);
  expect(r.status).toBe(101);
  if (!r.webSocket) throw new Error("Missing WebSocket");
  return { ws: r.webSocket, c: collect(r.webSocket) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isChanged = (id: string) => (f: any) =>
  typeof f === "object" && f !== null && f.type === "changed" && f.conversation_id === id;

describe("web-sync hub (S1a)", () => {
  test(
    "T8: セッションが無効な接続は受け付けない",
    async () => {
      await isolated(async (h) => {
        const r = await connectRaw(h, "0".repeat(64));
        expect(r.status).not.toBe(101);
        expect(r.webSocket).toBeFalsy();
      });
    },
    timeout,
  );

  test(
    "T1: 購読 ack に購読集合全体と subscription_epoch が含まれる",
    async () => {
      await isolated(async (h) => {
        const { ws, c } = await connect(h);
        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: convA,
          }),
        );
        const ackA = await c.waitFor(
          (f) => f?.type === "subscribed" && f.conversation_id === convA,
          "ack A",
        );
        expect(ackA.subscription_epoch).toBe(1);
        expect([...ackA.subscriptions].sort()).toEqual([convA]);

        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: convB,
          }),
        );
        const ackB = await c.waitFor(
          (f) => f?.type === "subscribed" && f.conversation_id === convB,
          "ack B",
        );
        expect([...ackB.subscriptions].sort()).toEqual([convA, convB].sort());

        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: convA,
          }),
        );
        const ackA2 = await c.waitFor(
          (f) =>
            f?.type === "subscribed" && f.conversation_id === convA && f.subscription_epoch === 2,
          "ack A2",
        );
        expect(ackA2.subscription_epoch).toBe(2);
        ws.close();
      });
    },
    timeout,
  );

  test(
    "T6: 存在しない会話への購読は not_found で、接続は維持される",
    async () => {
      await isolated(async (h) => {
        const { ws, c } = await connect(h);
        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: "websync-acceptance-missing",
          }),
        );
        const err = await c.waitFor((f) => f?.type === "error", "error frame");
        expect(err.code).toBe("not_found");
        // 接続が生きていることは ping/pong で確かめる。
        ws.send("ping");
        await c.waitFor((f) => f === "pong", "pong");
        ws.close();
      });
    },
    timeout,
  );

  test(
    "T9: ping に pong が返る",
    async () => {
      await isolated(async (h) => {
        const { ws, c } = await connect(h);
        ws.send("ping");
        await c.waitFor((f) => f === "pong", "pong");
        ws.close();
      });
    },
    timeout,
  );

  test(
    "T2: changed は {conversation_id} だけを含む形で届く",
    async () => {
      await isolated(async (h) => {
        const { ws, c } = await connect(h);
        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: convA,
          }),
        );
        await c.waitFor((f) => f?.type === "subscribed", "ack");
        await notify(h, convA);
        const changed = await c.waitFor(isChanged(convA), "changed");
        expect(Object.keys(changed).sort()).toEqual(["conversation_id", "type", "v"]);
        expect(changed.v).toBe(1);
        ws.close();
      });
    },
    timeout,
  );

  test(
    "T3: 同一（ソケット, 会話）の連続変化は250ms窓で末尾1回に集約される",
    async () => {
      await isolated(async (h) => {
        const { ws, c } = await connect(h);
        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: convA,
          }),
        );
        await c.waitFor((f) => f?.type === "subscribed", "ack");
        await notify(h, convA);
        await c.waitFor(isChanged(convA), "first changed");
        // 窓の内側で2回続けて合図する。即時分は出ず、末尾に1回だけ出るはず。
        await notify(h, convA);
        await notify(h, convA);
        await sleep(1_200);
        expect(c.count(isChanged(convA))).toBe(2);
        ws.close();
      });
    },
    timeout,
  );

  test(
    "T4: セッション失効後の合図は送られず、接続が閉じる",
    async () => {
      await isolated(async (h) => {
        const { ws, c } = await connect(h);
        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: convA,
          }),
        );
        await c.waitFor((f) => f?.type === "subscribed", "ack");
        await h.authDb.prepare('DELETE FROM "session" WHERE id = ?').bind(sessionId).run();
        await notify(h, convA);
        const close = await Promise.race([c.closed, sleep(15_000).then(() => null)]);
        expect(close).not.toBeNull();
        expect(c.count(isChanged(convA))).toBe(0);
        ws.close();
      });
    },
    timeout,
  );

  test(
    "T5: 不正フレーム（スキーマ不一致）で error の後に 1008 で閉じる",
    async () => {
      await isolated(async (h) => {
        const { ws, c } = await connect(h);
        ws.send(JSON.stringify({ v: 1, type: "bogus-type" }));
        await c.waitFor((f) => f?.type === "error", "error frame");
        const close = await Promise.race([c.closed, sleep(15_000).then(() => null)]);
        expect(close?.code).toBe(1008);
        ws.close();
      });
    },
    timeout,
  );

  test(
    "T11: 失効後の subscribe（不存在の会話）には error を含め何も返らず、接続が閉じる",
    async () => {
      await isolated(async (h) => {
        const { ws, c } = await connect(h);
        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: convA,
          }),
        );
        await c.waitFor((f) => f?.type === "subscribed", "ack");
        await h.authDb.prepare('DELETE FROM "session" WHERE id = ?').bind(sessionId).run();
        const framesBefore = c.frames.length;
        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: "websync-acceptance-missing",
          }),
        );
        const close = await Promise.race([c.closed, sleep(15_000).then(() => null)]);
        expect(close).not.toBeNull();
        expect(c.frames.length).toBe(framesBefore);
        ws.close();
      });
    },
    timeout,
  );

  test(
    "T12: 失効後の unsubscribe には応答が返らず、接続が閉じる",
    async () => {
      await isolated(async (h) => {
        const { ws, c } = await connect(h);
        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: convA,
          }),
        );
        await c.waitFor((f) => f?.type === "subscribed", "ack");
        await h.authDb.prepare('DELETE FROM "session" WHERE id = ?').bind(sessionId).run();
        const framesBefore = c.frames.length;
        ws.send(
          JSON.stringify({
            v: 1,
            type: "unsubscribe",
            request_id: randomUUID(),
            conversation_id: convA,
          }),
        );
        const close = await Promise.race([c.closed, sleep(15_000).then(() => null)]);
        expect(close).not.toBeNull();
        expect(c.frames.length).toBe(framesBefore);
        ws.close();
      });
    },
    timeout,
  );

  test(
    "T13: 集約の末尾送出も、失効が間に合えば送られず接続が閉じる",
    async () => {
      await isolated(async (h) => {
        const { ws, c } = await connect(h);
        ws.send(
          JSON.stringify({
            v: 1,
            type: "subscribe",
            request_id: randomUUID(),
            conversation_id: convA,
          }),
        );
        await c.waitFor((f) => f?.type === "subscribed", "ack");
        await notify(h, convA);
        await c.waitFor(isChanged(convA), "first changed");
        await notify(h, convA);
        await h.authDb.prepare('DELETE FROM "session" WHERE id = ?').bind(sessionId).run();
        await sleep(1_500);
        expect(c.count(isChanged(convA))).toBe(1);
        const close = await Promise.race([c.closed, sleep(5_000).then(() => null)]);
        expect(close).not.toBeNull();
        ws.close();
      });
    },
    timeout,
  );

  test(
    "T10: 購読上限（64会話）を超えると接続が閉じる",
    async () => {
      await isolated(async (h) => {
        const ids: string[] = [];
        for (let i = 0; i < 65; i++) {
          const id = `websync-acceptance-bulk-${i}`;
          ids.push(id);
          await h.appDb
            .prepare(
              "INSERT INTO conversations (id, scope_type, title, created_at, updated_at) VALUES (?, 'main', '', ?, ?)",
            )
            .bind(id, nowIso(), nowIso())
            .run();
        }
        const { ws, c } = await connect(h);
        for (const id of ids) {
          ws.send(
            JSON.stringify({
              v: 1,
              type: "subscribe",
              request_id: randomUUID(),
              conversation_id: id,
            }),
          );
        }
        const close = await Promise.race([c.closed, sleep(20_000).then(() => null)]);
        expect(close).not.toBeNull();
        ws.close();
      });
    },
    timeout,
  );
});

describe("web-sync session resolution (S1a1)", () => {
  test(
    "T7: 有効なセッションは expiresAtMs を返し、無効な条件では null を返す",
    async () => {
      await isolated(async (h) => {
        const env = { APP_DB: h.appDb, AUTH_DB: h.authDb } as unknown as WorkerEnv;
        const ok = await resolveWebSyncSession(env, appUserId, sessionHash);
        expect(ok).not.toBeNull();
        expect(ok?.expiresAtMs).toBeGreaterThan(Date.now());

        expect(await resolveWebSyncSession(env, appUserId, "0".repeat(64))).toBeNull();
        expect(await resolveWebSyncSession(env, "no-such-user", sessionHash)).toBeNull();

        await h.authDb
          .prepare('UPDATE "session" SET expiresAt = ? WHERE id = ?')
          .bind(new Date(Date.now() - 60_000).toISOString(), sessionId)
          .run();
        expect(await resolveWebSyncSession(env, appUserId, sessionHash)).toBeNull();
      });
    },
    timeout,
  );
});
