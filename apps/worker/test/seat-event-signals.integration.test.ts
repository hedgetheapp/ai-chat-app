import { createHash } from "node:crypto";
import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import type { WebSocket } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import type { WorkerEnv } from "../src/env";
import { createApp } from "../src/index";
import { newId } from "../src/settings/members";
import { createHarness, type Harness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

// U1＋U2 設計書（第5版）の受け入れ試験。
// 席（SeatHub）へ即時に届く合図（起床・取消）を、門番・行読み・送信契約・呼び出し地点の
// 側から固定する。観点番号は設計書 §4 の番号に対応する。

const hookTimeout = 120_000;
const testTimeout = 120_000;
const seatUrl = `${PUBLIC_ORIGIN}/api/v1/seat/ws`;
const seatInstanceName = "seat-hub:muse_gadget";
const wsPath = "/api/v1/runner/ws";
const runnerHeaders = { Authorization: `Bearer ${RUNNER_AUTH_TOKEN}` };

const hex = (value: string) => createHash("sha256").update(value).digest("hex");

type Fixture = { providerId: string; memberId: string; conversationId: string };
type Signal = Record<string, unknown>;

// tick は既存のまま（U3 の対象）なので、合図だけを見分ける。
function signals(frames: unknown[]): Signal[] {
  return frames.filter((frame): frame is Signal => typeof frame === "object" && frame !== null);
}

function collect(socket: WebSocket): unknown[] {
  const frames: unknown[] = [];
  socket.addEventListener("message", (event) => {
    const data = event.data;
    if (typeof data !== "string") return;
    frames.push(data === "tick" ? "tick" : JSON.parse(data));
  });
  return frames;
}

async function signInOwner(harness: Harness): Promise<string> {
  const email = "seat-event-signals-owner@example.com";
  const password = "owner-test-password-1234";
  const auth = createAuth(harness.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
  const now = Date.now();
  const iso = new Date(now).toISOString();
  await harness.appDb
    .prepare(
      `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, 'Owner', ?, ?)`,
    )
    .bind(newId(now), user.id, iso, iso)
    .run();

  const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  const session = response.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Secure-better-auth.session_token="));
  if (!session) throw new Error("Missing Better Auth session cookie");
  return session.split(";", 1).join("");
}

// 受付（checkMemberAcceptance）を通る最小のプロバイダ・メンバー・会話を作る。
async function seedProvider(db: D1Database, providerKey: string): Promise<Fixture> {
  const providerId = newId(Date.now());
  const memberId = newId(Date.now());
  const conversationId = newId(Date.now());
  const iso = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, is_enabled, supports_model_selection,
           supports_effort_selection, supports_custom_prompt, created_at, updated_at
         ) VALUES (?, ?, 'Seat', 'mcp_events', 1, 1, 1, 1, ?, ?)`,
      )
      .bind(providerId, providerKey, iso, iso),
    db
      .prepare(
        `INSERT INTO ai_provider_models (
           id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled
         ) VALUES (?, ?, 'model-a', 'Model A', ?, 1, 1)`,
      )
      .bind(newId(Date.now()), providerId, '["low","high"]'),
    db
      .prepare(
        `INSERT INTO ai_members (
           id, name, provider_id, default_model, default_effort, default_custom_prompt,
           created_at, updated_at
         ) VALUES (?, 'Member', ?, 'model-a', 'high', 'Member prompt', ?, ?)`,
      )
      .bind(memberId, providerId, iso, iso),
    db
      .prepare(
        `INSERT INTO conversations (id, scope_type, project_id, created_at, updated_at)
         VALUES (?, 'main', NULL, ?, ?)`,
      )
      .bind(conversationId, iso, iso),
  ]);
  return { providerId, memberId, conversationId };
}

async function seedSeatConnection(
  db: D1Database,
  memberId: string,
  secret: string,
): Promise<string> {
  const id = newId(Date.now());
  const iso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO mcp_connections (
         id, display_name, member_id, qualification, status, include_main,
         secret_hash_current, created_at, updated_at
       ) VALUES (?, 'Fixture', ?, 'viewer', 'active', 0, ?, ?, ?)`,
    )
    .bind(id, memberId, hex(secret), iso, iso)
    .run();
  return id;
}

async function connectSeat(harness: Harness, secret: string) {
  const response = await harness.dispatchFetch(seatUrl, {
    method: "GET",
    headers: { Upgrade: "websocket", Authorization: `Bearer ${secret}` },
  });
  expect(response.status).toBe(101);
  if (!response.webSocket) throw new Error("Missing seat WebSocket");
  const socket = response.webSocket;
  const frames = collect(socket);
  socket.accept();
  return { socket, frames };
}

async function connectRunner(harness: Harness, runnerId: string) {
  const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}${wsPath}`, {
    headers: { Upgrade: "websocket", "X-Runner-Id": runnerId, ...runnerHeaders },
  });
  expect(response.status).toBe(101);
  if (!response.webSocket) throw new Error("Missing runner WebSocket");
  const socket = response.webSocket;
  const frames = collect(socket);
  socket.accept();
  return { socket, frames };
}

function seatStub(harness: Harness) {
  const namespace = harness.runnerHub;
  if (!namespace) throw new Error("Missing RunnerHub binding");
  return namespace.get(namespace.idFromName(seatInstanceName));
}

function postSignal(stub: DurableObjectStub, path: string, payload: unknown): Promise<Response> {
  return stub.fetch(`https://runner-hub.internal${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function postMessage(harness: Harness, cookie: string, fixture: Fixture, content: string) {
  const messageId = newId(Date.now());
  return harness.dispatchFetch(
    `${PUBLIC_ORIGIN}/api/v1/conversations/${fixture.conversationId}/messages`,
    {
      method: "POST",
      headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({
        message_id: messageId,
        content_md: content,
        recipients: [{ member_id: fixture.memberId }],
      }),
    },
  );
}

async function acceptJob(
  harness: Harness,
  cookie: string,
  fixture: Fixture,
  content: string,
): Promise<string> {
  const response = await postMessage(harness, cookie, fixture, content);
  expect(response.status).toBe(200);
  const ack = (await response.json()) as { ack: boolean; job_ids: string[] };
  expect(ack.ack).toBe(true);
  expect(ack.job_ids).toHaveLength(1);
  const jobId = ack.job_ids[0];
  if (!jobId) throw new Error("Missing job ID");
  return jobId;
}

function cancelJob(harness: Harness, cookie: string, jobId: string) {
  return harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/jobs/${jobId}/cancel`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN },
  });
}

type WrapOptions = {
  queries: string[];
  // first() の結果を差し替える／失敗させる（SQL で選ぶ）。
  overrideFirst?: (sql: string, binds: unknown[]) => (() => unknown) | undefined;
};

// D1 の呼び出しを記録し、指定した1文だけ結果を差し替える（門番・行読みの失敗を作る）。
function wrapDb(db: D1Database, { queries, overrideFirst }: WrapOptions): D1Database {
  const wrapped = {
    prepare(sql: string) {
      queries.push(sql);
      const statement = db.prepare(sql);
      const override = (binds: unknown[]) => overrideFirst?.(sql, binds);
      return {
        bind(...binds: unknown[]) {
          const bound = statement.bind(...binds);
          const hook = override(binds);
          if (!hook) return bound;
          return {
            first: async () => hook(),
            all: () => bound.all(),
            run: () => bound.run(),
            raw: () => bound.raw(),
          };
        },
        first: () => statement.first(),
        all: () => statement.all(),
        run: () => statement.run(),
        raw: () => statement.raw(),
      };
    },
    batch: (statements: D1PreparedStatement[]) => db.batch(statements),
    exec: (query: string) => db.exec(query),
    dump: () => db.dump(),
  };
  return wrapped as unknown as D1Database;
}

describe("U1/U2: route → RunnerHub.fetch → authorized seat sockets", () => {
  let h: Harness;
  let cookie: string;
  let seat: Fixture;
  let dots: Fixture;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    h = await createHarness({ runnerHub: {}, webSyncHub: { mode: "shadow" } });
    cookie = await signInOwner(h);
    seat = await seedProvider(h.appDb, "muse_gadget");
    dots = await seedProvider(h.appDb, "dots");
  }, hookTimeout);

  afterEach(() => {
    for (const s of sockets.splice(0)) if (s.readyState === 1) s.close(1000, "test ended");
  });
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  async function openSeat() {
    const secret = `fixture-${newId(Date.now())}`;
    const id = await seedSeatConnection(h.appDb, seat.memberId, secret);
    const stream = await connectSeat(h, secret);
    sockets.push(stream.socket);
    return { ...stream, id };
  }
  async function seen(frames: unknown[], expected: Signal) {
    await expect.poll(() => signals(frames), { timeout: 30_000 }).toContainEqual(expected);
  }
  function ordered(frames: unknown[], id: string) {
    return signals(frames).filter((f) => f.job_id === id);
  }
  // A later positive on this same socket is an ordered end marker, not a sleep.
  async function fence(frames: unknown[]) {
    const job_id = `barrier-${newId(Date.now())}`;
    const r = await postSignal(seatStub(h), "/notify-seat-job-cancel", { job_id });
    expect(r.status).toBe(200);
    await seen(frames, { type: "seat_job_cancel", job_id });
  }
  const wake = (job_id: string, generation: number, request_sha256: string | null) => ({
    type: "seat_job_wakeup",
    job_id,
    generation,
    request_sha256,
  });

  test(
    "受付から有効な席へ届き、同時に失効した席へは届かない",
    async () => {
      const good = await openSeat();
      const revoke = await openSeat();
      let revokedClose: { code: number; reason: string } | undefined;
      revoke.socket.addEventListener("close", (e) => {
        revokedClose = { code: e.code, reason: e.reason };
      });
      const control = await acceptJob(h, cookie, seat, "before revocation");
      const first = wake(control, 0, hex("before revocation"));
      await Promise.all([seen(good.frames, first), seen(revoke.frames, first)]);
      await h.appDb
        .prepare("UPDATE mcp_connections SET status = 'suspended' WHERE id = ?")
        .bind(revoke.id)
        .run();
      const content = "  authorized only\n";
      const id = await acceptJob(h, cookie, seat, content);
      await seen(good.frames, wake(id, 0, hex(content)));
      // Flush the negative observation on the very same socket: either alarm has
      // already closed it for revocation, or its next eligible frame is the barrier.
      await h.appDb
        .prepare("UPDATE mcp_connections SET status = 'active' WHERE id = ?")
        .bind(revoke.id)
        .run();
      const end = { type: "seat_job_cancel", job_id: `end-${newId(Date.now())}` };
      const r = await postSignal(seatStub(h), "/notify-seat-job-cancel", { job_id: end.job_id });
      expect(r.status).toBe(200);
      await seen(good.frames, end);
      await expect
        .poll(
          () =>
            signals(revoke.frames).some((f) => f.job_id === end.job_id) ||
            (revokedClose?.code === 1000 && revokedClose.reason === "revoked"),
          { timeout: 30_000 },
        )
        .toBe(true);
      expect(ordered(revoke.frames, id)).toEqual([]);
    },
    testTimeout,
  );

  test(
    "受付と即時取消は初回のみ送信し、同じ操作の再入では送らない",
    async () => {
      const { frames } = await openSeat();
      const content = "explicit replay";
      const body = JSON.stringify({
        message_id: newId(Date.now()),
        content_md: content,
        recipients: [{ member_id: seat.memberId }],
      });
      const post = () =>
        h.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/conversations/${seat.conversationId}/messages`, {
          method: "POST",
          headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
          body,
        });
      const a = await post();
      expect(a.status).toBe(200);
      const ack = (await a.json()) as { ack: boolean; job_ids: string[] };
      expect(ack.ack).toBe(true);
      expect(ack.job_ids).toHaveLength(1);
      const id = ack.job_ids[0];
      if (!id) throw new Error("missing job ID");
      const started = wake(id, 0, hex(content));
      await seen(frames, started);
      const replay = await post();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(ack);
      const cancelled = { type: "seat_job_cancel", job_id: id };
      for (let i = 0; i < 2; i++) {
        const r = await cancelJob(h, cookie, id);
        expect(r.status).toBe(200);
        expect(await r.json()).toEqual({ status: "cancelled" });
        if (i === 0) await seen(frames, cancelled);
      }
      await fence(frames);
      expect(ordered(frames, id)).toEqual([started, cancelled]);
    },
    testTimeout,
  );

  // Only the prepared input state is seeded. Confirm and creation of the child run
  // through the actual application route and the real seat DO handler.
  async function handoffParent(parentContent: string, childContent: string) {
    const parent = await acceptJob(h, cookie, seat, parentContent);
    const result = newId(Date.now());
    const iso = new Date().toISOString();
    await h.appDb.batch([
      h.appDb
        .prepare("UPDATE conversations SET last_server_seq=last_server_seq+1 WHERE id=?")
        .bind(seat.conversationId),
      h.appDb
        .prepare(`INSERT INTO messages (id, conversation_id, server_seq, turn_seq,
          sender_type, sender_member_id, content_md, delivery_status, job_id, structured_actions_json,
          created_at, updated_at) SELECT ?, id, last_server_seq, last_turn_seq, 'ai_member',
          ?, ?, 'completed', ?, ?, ?, ? FROM conversations WHERE id=?`)
        .bind(
          result,
          seat.memberId,
          childContent,
          parent,
          JSON.stringify({
            kind: "handoff_request",
            target_member_id: seat.memberId,
            successor_prompt: "continue",
          }),
          iso,
          iso,
          seat.conversationId,
        ),
      h.appDb
        .prepare(`UPDATE ai_jobs SET status='handoff', attempt_generation=7,
        result_message_id=?, baton_hop_count=0, baton_max_hops=3 WHERE id=?`)
        .bind(result, parent),
    ]);
    return parent;
  }
  async function confirm(parent: string, env: WorkerEnv) {
    const r = await createApp().request(
      `${PUBLIC_ORIGIN}/api/v1/jobs/${parent}/confirm-handoff`,
      { method: "POST", headers: { Origin: PUBLIC_ORIGIN, Cookie: cookie } },
      env,
    );
    expect(r.status).toBe(200);
    const body = (await r.json()) as { job_id: string; status: string; successor_job_id: string };
    expect(body).toMatchObject({ job_id: parent, status: "completed" });
    expect(body.successor_job_id).toBeTruthy();
    expect(body.successor_job_id).not.toBe(parent);
    return body.successor_job_id;
  }
  test(
    "baton の後継自身の行の世代・起点本文を配信する",
    async () => {
      const { frames } = await openSeat();
      const parentText = "origin A";
      const childText = "  引継ぎ B\n";
      const parent = await handoffParent(parentText, childText);
      const child = await confirm(parent, h.env);
      const row = (id: string) =>
        h.appDb
          .prepare(`SELECT j.attempt_generation AS g, m.content_md AS body
      FROM ai_jobs j JOIN messages m ON m.id=j.message_id WHERE j.id=?`)
          .bind(id)
          .first();
      expect(await row(parent)).toEqual({ g: 7, body: parentText });
      expect(await row(child)).toEqual({ g: 0, body: childText });
      await seen(frames, wake(child, 0, hex(childText)));
    },
    testTimeout,
  );

  test(
    "席DO例外・生成行なし・世代なしでも受付ACKとrunner実通知は維持",
    async () => {
      const { frames } = await openSeat();
      const runner = await connectRunner(h, "f693-runner");
      sockets.push(runner.socket);
      for (const fault of ["do-error", "no-row", "no-generation"] as const) {
        const touched: unknown[] = [];
        const queries: string[] = [];
        const webCalls: { destination: string; path: string; payload: unknown; status: number }[] =
          [];
        const webNs = h.webSyncHub;
        if (!webNs) throw new Error("no WebSync namespace");
        const env: WorkerEnv = {
          ...h.env,
          WEB_SYNC_MODE: "shadow",
          WEB_SYNC_HUB: {
            idFromName: (name: string) => webNs.idFromName(name),
            get: (id: DurableObjectId) => ({
              fetch: async (url: string, init: RequestInit) => {
                const response = await webNs.get(id).fetch(url, init);
                webCalls.push({
                  destination: id.toString(),
                  path: new URL(url).pathname,
                  payload: JSON.parse(String(init.body)),
                  status: response.status,
                });
                return response;
              },
            }),
          } as unknown as DurableObjectNamespace,
        };
        if (fault === "do-error") {
          // Only the seat stub throws; use the real namespace for the primary RunnerHub.
          const ns = h.runnerHub;
          if (!ns) throw new Error("no namespace");
          const seatId = ns.idFromName(seatInstanceName).toString();
          env.RUNNER_HUB = {
            idFromName: (name: string) => ns.idFromName(name),
            get: (id: DurableObjectId) =>
              id.toString() === seatId
                ? {
                    fetch: async (url: string, init: RequestInit) => {
                      touched.push({
                        path: new URL(url).pathname,
                        ...JSON.parse(String(init.body)),
                      });
                      throw new Error("injected seat DO failure");
                    },
                  }
                : ns.get(id),
          } as unknown as DurableObjectNamespace;
        } else {
          env.APP_DB = wrapDb(h.appDb, {
            queries,
            overrideFirst: (sql, binds) =>
              sql.includes("LEFT JOIN messages AS m ON m.id = j.message_id")
                ? () => {
                    touched.push(binds[0]);
                    return fault === "no-row"
                      ? null
                      : { attempt_generation: null, content_md: "x" };
                  }
                : undefined,
          });
        }
        const content = `preserve ACK: ${fault}`;
        const r = await createApp().request(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${seat.conversationId}/messages`,
          {
            method: "POST",
            headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
            body: JSON.stringify({
              message_id: newId(Date.now()),
              content_md: content,
              recipients: [{ member_id: seat.memberId }],
            }),
          },
          env,
        );
        expect(r.status).toBe(200);
        const ack = (await r.json()) as { ack: boolean; job_ids: string[] };
        expect(ack.ack).toBe(true);
        expect(ack.job_ids).toHaveLength(1);
        const id = ack.job_ids[0];
        if (!id) throw new Error("missing job ID");
        expect(touched).toEqual(
          fault === "do-error"
            ? [
                {
                  path: "/notify-seat-job",
                  job_id: id,
                  generation: 0,
                  request_sha256: hex(content),
                },
              ]
            : [id],
        );
        const owner = await h.appDb.prepare("SELECT id FROM app_users").first<{ id: string }>();
        if (!owner) throw new Error("missing owner");
        expect(webCalls).toContainEqual({
          destination: webNs.idFromName(`web-sync:${owner.id}`).toString(),
          path: "/notify",
          payload: { conversation_id: seat.conversationId },
          status: 200,
        });
        await seen(runner.frames, { type: "job_wakeup", job_id: id, provider_id: seat.providerId });
        await fence(frames);
        expect(ordered(frames, id)).toEqual([]);
      }
    },
    testTimeout,
  );

  test(
    "行の世代は有効で起点本文だけ取得できない場合、batonからnull指紋が届く",
    async () => {
      const { frames } = await openSeat();
      const parent = await handoffParent("parent", "child");
      const touched: unknown[] = [];
      const env = {
        ...h.env,
        APP_DB: wrapDb(h.appDb, {
          queries: [],
          overrideFirst: (sql, binds) =>
            sql.includes("LEFT JOIN messages AS m ON m.id = j.message_id")
              ? () => {
                  touched.push(binds[0]);
                  return { attempt_generation: 0, content_md: null };
                }
              : undefined,
        }),
      };
      const child = await confirm(parent, env);
      expect(touched).toEqual([child]);
      await seen(frames, wake(child, 0, null));
    },
    testTimeout,
  );

  test(
    "同一の未整形本文からEV-1aのoutboxと席の実フレームが同じ指紋を返す",
    async () => {
      const { frames } = await openSeat();
      const text = "  # 依頼\nDots 席への本文  \n";
      const dotsJob = await acceptJob(h, cookie, dots, text);
      const row = await h.appDb
        .prepare("SELECT request_sha256 FROM seat_event_outbox WHERE job_id=?")
        .bind(dotsJob)
        .first<{ request_sha256: string }>();
      if (!row) throw new Error("missing Dots outbox row");
      const seatJob = await acceptJob(h, cookie, seat, text);
      await seen(frames, wake(seatJob, 0, row.request_sha256));
      const signal = signals(frames).find((s) => s.job_id === seatJob);
      expect(signal?.request_sha256).toBe(row.request_sha256);
      expect(row.request_sha256).toBe(await defaultWebCryptoSha256Hex(text));
    },
    testTimeout,
  );
});
