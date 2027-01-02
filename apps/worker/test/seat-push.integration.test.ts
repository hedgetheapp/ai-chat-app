import { createHash } from "node:crypto";
import type { Response, WebSocket } from "miniflare";
import { describe, expect, test } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const seatUrl = PUBLIC_ORIGIN + "/api/v1/seat/ws";
const seatName = "seat-hub:muse_gadget";
const secret = "seat-integration-fixture-only";
const connectionId = "seat-acceptance-connection";
const member = "seat-acceptance-member";
const period = 5_000;
const timeout = 120_000;
const hex = (s: string) => createHash("sha256").update(s).digest("hex");

// Each test gets a new pair of D1 databases, DO namespace, grid and socket set.
async function isolated(
  run: (h: Harness) => Promise<void>,
  providerKey = "muse_gadget",
  maxConnectionMs?: number,
) {
  const h = await createHarness({
    runnerHub: maxConnectionMs === undefined ? {} : { maxConnectionMs },
  });
  try {
    // Migrations may already supply the built-in provider. Use that row if present.
    const now = new Date().toISOString();
    const existing = await h.appDb
      .prepare("SELECT id FROM ai_providers WHERE provider_key = ?")
      .bind(providerKey)
      .first<{ id: string }>();
    const provider = existing?.id ?? "seat-acceptance-provider";
    if (!existing) {
      await h.appDb
        .prepare(
          "INSERT INTO ai_providers (id, provider_key, display_name, adapter_type, supports_server_session, " +
            "supports_model_selection, supports_effort_selection, supports_custom_prompt, created_at, updated_at) " +
            "VALUES (?, ?, 'Fixture', 'codex_exec', 1, 0, 0, 0, ?, ?)",
        )
        .bind(provider, providerKey, now, now)
        .run();
    }
    await h.appDb
      .prepare(
        "INSERT INTO ai_members (id, name, provider_id, is_archived, created_at, updated_at) " +
          "VALUES (?, 'Fixture', ?, 0, ?, ?)",
      )
      .bind(member, provider, now, now)
      .run();
    await h.appDb
      .prepare(
        "INSERT INTO mcp_connections (id, display_name, member_id, qualification, status, include_main, " +
          "secret_hash_current, created_at, updated_at) VALUES (?, 'Fixture', ?, 'viewer', 'active', 0, ?, ?, ?)",
      )
      .bind(connectionId, member, hex(secret), now, now)
      .run();
    await run(h);
  } finally {
    await h.dispose();
  }
}

function upgrade(h: Harness, headers: Record<string, string> = {}) {
  return h.dispatchFetch(seatUrl, {
    method: "GET",
    headers: { Upgrade: "websocket", Authorization: "Bearer " + secret, ...headers },
  });
}
async function rejected(r: Response, status: number, code: string) {
  expect(r.status).toBe(status);
  expect(r.webSocket).toBeFalsy();
  expect(await r.json()).toEqual({ error: code });
}
async function connect(h: Harness): Promise<WebSocket> {
  const r = await upgrade(h); // Deliberately no Cookie or Origin.
  expect(r.status).toBe(101);
  if (!r.webSocket) throw new Error("Missing seat WebSocket");
  return r.webSocket;
}
function nextFrame(s: WebSocket): Promise<unknown> {
  return new Promise((resolve) =>
    s.addEventListener("message", (e) => resolve(e.data), { once: true }),
  );
}
function closeEvent(s: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) =>
    s.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason }), { once: true }),
  );
}
async function within<T>(promise: Promise<T>, label: string, budgetMs = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out: " + label)), budgetMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function hub(h: Harness) {
  const ns = h.runnerHub;
  if (!ns) throw new Error("Missing RunnerHub binding");
  return ns.get(ns.idFromName(seatName));
}

// Update immediately after a positive tick; an immediate rejection at initial connect
// or a broken alarm must not count as passing a negative revalidation test.
async function revalidate(h: Harness, change: () => Promise<unknown>) {
  const s = await connect(h);
  const closed = closeEvent(s);
  const frames: unknown[] = [];
  s.addEventListener("message", (e) => frames.push(e.data));
  const first = nextFrame(s);
  s.accept();
  expect(await within(first, "first seat tick")).toBe("tick");
  await change();
  expect(await within(closed, "revalidation close")).toEqual({ code: 1000, reason: "revoked" });
  expect(frames).toEqual(["tick"]);
}

describe("seat push / public Worker and real Miniflare DO alarms", () => {
  test(
    "01 GET without Upgrade returns 426",
    () =>
      isolated(async (h) => {
        await rejected(
          await h.dispatchFetch(seatUrl, { headers: { Authorization: "Bearer " + secret } }),
          426,
          "upgrade_required",
        );
      }),
    timeout,
  );

  test(
    "01b common security headers are set on a rejected handshake but not on a successful 101",
    () =>
      isolated(async (h) => {
        // Upgrade を要求したが認証で拒否された通常 HTTP 応答には付く。
        const denied = await h.dispatchFetch(seatUrl, { headers: { Upgrade: "websocket" } });
        expect(denied.status).toBe(401);
        expect(denied.headers.get("X-Content-Type-Options")).toBe("nosniff");
        expect(denied.headers.get("X-Frame-Options")).toBe("DENY");
        expect(denied.headers.get("Referrer-Policy")).toBe("no-referrer");
        // 実際に 101 へ切り替わった応答は加工しない。
        const ok = await upgrade(h);
        expect(ok.status).toBe(101);
        expect(ok.headers.get("X-Content-Type-Options")).toBeNull();
        expect(ok.headers.get("X-Frame-Options")).toBeNull();
        expect(ok.headers.get("Referrer-Policy")).toBeNull();
        ok.webSocket?.accept();
        ok.webSocket?.close();
      }),
    timeout,
  );

  test(
    "02 wrong Origin cannot replace an existing seat; no-Origin Bearer works",
    () =>
      isolated(async (h) => {
        const s = await connect(h);
        s.accept();
        await rejected(await upgrade(h, { Origin: "https://other.example" }), 403, "forbidden");
        // If the denied handshake was passed to seat-connect, this connection ID would be superseded.
        expect(await within(nextFrame(s), "incumbent tick after rejected origin")).toBe("tick");
        expect(s.readyState).toBe(1);
      }),
    timeout,
  );

  test(
    "03 missing and unknown Bearer are unauthorized",
    () =>
      isolated(async (h) => {
        await rejected(
          await h.dispatchFetch(seatUrl, { headers: { Upgrade: "websocket" } }),
          401,
          "unauthorized",
        );
        await rejected(
          await upgrade(h, { Authorization: "Bearer unregistered-fixture" }),
          401,
          "unauthorized",
        );
      }),
    timeout,
  );

  test(
    "04 an active connection for another provider cannot take the seat",
    () =>
      isolated(async (h) => {
        await rejected(await upgrade(h), 403, "connection_inactive");
      }, "fixture_other_provider"),
    timeout,
  );

  test(
    "05 valid MCP Bearer reaches the seat hub without human session",
    () =>
      isolated(async (h) => {
        const s = await connect(h);
        const first = nextFrame(s);
        s.accept();
        expect(await within(first, "registered seat receives tick")).toBe("tick");
      }),
    timeout,
  );

  test(
    "06 another API path still requires the human session",
    () =>
      isolated(async (h) => {
        const r = await h.dispatchFetch(PUBLIC_ORIGIN + "/api/v1/me", {
          headers: { Authorization: "Bearer " + secret, Origin: PUBLIC_ORIGIN },
        });
        expect(r.status).toBe(401);
        expect(r.webSocket).toBeFalsy();
      }),
    timeout,
  );

  test(
    "07 consecutive grid alarms send only literal text ticks",
    () =>
      isolated(async (h) => {
        const started = Date.now();
        const s = await connect(h);
        const first = nextFrame(s);
        s.accept();
        expect(await within(first, "first grid tick")).toBe("tick");
        expect(await within(nextFrame(s), "second grid tick")).toBe("tick");
        // No simulated clock/storage API: wait for real alarms as in runner-hub.integration.test.ts.
        // A fresh grid cannot produce its second scheduled tick before the second slot.
        expect(Date.now() - started).toBeGreaterThanOrEqual(2 * period - 250);
      }),
    timeout,
  );

  test(
    "08 suspended connection closes at revalidation with no extra frame",
    () =>
      isolated(async (h) => {
        await revalidate(h, () =>
          h.appDb
            .prepare("UPDATE mcp_connections SET status = 'suspended' WHERE id = ?")
            .bind(connectionId)
            .run(),
        );
      }),
    timeout,
  );

  test(
    "09 secret matching neither rotated hash closes with no extra frame",
    () =>
      isolated(async (h) => {
        await revalidate(h, () =>
          h.appDb
            .prepare(
              "UPDATE mcp_connections SET secret_hash_current = ?, secret_hash_next = NULL WHERE id = ?",
            )
            .bind(hex("new-current-fixture"), connectionId)
            .run(),
        );
      }),
    timeout,
  );

  test(
    "10 attachment lifetime ends before the first grid tick",
    () =>
      isolated(
        async (h) => {
          const s = await connect(h);
          const closed = closeEvent(s);
          const frames: unknown[] = [];
          s.addEventListener("message", (e) => frames.push(e.data));
          s.accept();
          expect(await within(closed, "attachment expiry alarm")).toEqual({
            code: 1000,
            reason: "expired",
          });
          expect(frames).toEqual([]);
        },
        "muse_gadget",
        250,
      ),
    timeout,
  );

  test(
    "11 same connectionId replaces the old socket only",
    () =>
      isolated(async (h) => {
        const old = await connect(h);
        const closed = closeEvent(old);
        old.accept();
        const fresh = await connect(h);
        const frame = nextFrame(fresh);
        fresh.accept();
        // Miniflare のテストブリッジでは、fetch 内で他ソケットを閉じた場合の
        // クライアント側 close 配送が約30秒遅れる（プローブ実測：接続+228ms で
        // 閉鎖実行、close 受信は +30,225ms。alarm 起因の閉鎖は即時配送で本問題なし）。
        // 製品側の閉鎖自体は同期的に行われるため、この待ちだけ予算を広げる。
        expect(await within(closed, "superseded socket", 90_000)).toEqual({
          code: 1000,
          reason: "superseded",
        });
        expect(await within(frame, "replacement still receiving ticks")).toBe("tick");
        expect(fresh.readyState).toBe(1);
      }),
    timeout,
  );

  test(
    "12 Runner notifications addressed to the seat instance never reach seat sockets",
    () =>
      isolated(async (h) => {
        const s = await connect(h);
        const frames: unknown[] = [];
        s.addEventListener("message", (e) => frames.push(e.data));
        const positive = nextFrame(s);
        s.accept();
        expect(await within(positive, "live seat before notify")).toBe("tick");
        // Same internal operation/fixture shape as the existing Runner test, but
        // deliberately use the SEAT instance. Testing only primary would miss cross-delivery here.
        const target = hub(h);
        for (const [path, payload] of [
          [
            "/notify-job-queued",
            {
              job_id: "fixture-job",
              provider_id: "fixture-provider",
              queued_at: new Date().toISOString(),
            },
          ],
          ["/notify-job-cancel", { job_id: "fixture-job" }],
        ] as const) {
          const r = await target.fetch("https://runner-hub.internal" + path, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          // Disallow a broken harness/internal error from masquerading as isolation.
          expect([200, 404, 405]).toContain(r.status);
        }
        expect(await within(nextFrame(s), "live seat after notify")).toBe("tick");
        expect(frames.filter((data) => data !== "tick")).toEqual([]);
      }),
    timeout,
  );
});
