import {
  createDecipheriv,
  createECDH,
  createHash,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../env";
import {
  deliverDueNotifications,
  dispatchOwnerNotification,
  type OwnerNotification,
} from "./dispatch";
import { quietUntil } from "./preferences";
import type { NotificationEnv } from "./providers";
import { registerNotificationRoutes } from "./routes";
import { type EndpointHash, sha256Hex } from "./subscription-fence";

// Same SQLite adapter pattern as seat-events/outbox.test.ts. Exercise the real
// 0039 constraints, RETURNING clauses and conflict handling without network I/O.
const migration = readFileSync(
  new URL("../../../../migrations/app/0039_command_center_mvp.sql", import.meta.url).pathname,
  "utf8",
);
let sqlite: DatabaseSync;
let env: NotificationEnv;
let app: Hono<AppEnv>;
let owner: string;
const now = Date.parse("2027-01-01T14:00:00Z"); // 23:00 Tokyo
const end = Date.parse("2027-01-01T22:00:00Z");
const stamp = new Date(now).toISOString();
const web = {
  channel: "web_push",
  endpoint: "https://push.example.invalid/key",
  p256dh: "dummy",
  auth: "auth",
};
const fcm = { channel: "fcm", endpoint: "dummy-registration", device_label: "mobile" };
const prefs = {
  quiet_hours_enabled: true,
  quiet_start_hhmm: "23:00",
  quiet_end_hhmm: "07:00",
  timezone: "Asia/Tokyo",
  notify_approval_waiting: true,
  notify_critical_error: true,
};
const payload = {
  title: "承認待ち",
  body: "確認してください",
  target_path: "/cases/1",
  dedupe_key: "case:1:2",
};
const event = {
  ...payload,
  source: "case",
  state: "awaiting_action",
  waiting_on: "self",
} satisfies OwnerNotification;
const job = { ...payload, source: "job" } as const;
const fetchMock = vi.fn(
  async (_url: string, _init: RequestInit) => new Response(null, { status: 201 }),
);

const afterPreferenceRead = vi.fn(async () => {});
const beforeRegistrationWrite = vi.fn(async () => {});
let testHash: EndpointHash | undefined;
const afterReservation = vi.fn(async () => {});
const afterQueueWrite = vi.fn(async () => {});
const afterSubscriptionDelete = vi.fn(async () => {});
const afterRetirementRead = vi.fn(async (_row: unknown) => {});

beforeEach(() => {
  afterPreferenceRead.mockReset();
  beforeRegistrationWrite.mockReset();
  testHash = undefined;
  afterReservation.mockReset();
  afterQueueWrite.mockReset();
  afterSubscriptionDelete.mockReset();
  afterRetirementRead.mockReset();
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(migration);
  const db = {
    async batch(statements: D1PreparedStatement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = await Promise.all(statements.map((statement) => statement.all()));
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql);
      return {
        bind(...args: (string | number | null)[]) {
          return {
            async first() {
              if (sql.startsWith("INSERT INTO push_subscriptions")) await beforeRegistrationWrite();
              const row = stmt.get(...args) ?? null;
              if (sql.startsWith("SELECT * FROM notification_preferences")) {
                await afterPreferenceRead();
              }
              if (sql.includes("AS same_generation")) await afterRetirementRead(row);
              return row;
            },
            async run() {
              const meta = stmt.run(...args);
              if (meta.changes && sql.startsWith("DELETE FROM push_subscriptions")) {
                await afterSubscriptionDelete();
              }
              if (
                meta.changes &&
                sql.startsWith("UPDATE push_subscriptions SET created_at") &&
                String(args[0]).includes("#posting:")
              ) {
                await afterReservation();
              }
              if (meta.changes && sql.startsWith("UPDATE notification_queue")) {
                await afterQueueWrite();
              }
              return { meta };
            },
            async all() {
              return { results: stmt.all(...args) };
            },
          };
        },
      };
    },
  };
  env = { APP_DB: db as unknown as D1Database };
  owner = "owner";
  app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("appUserId", owner);
    await next();
  });
  registerNotificationRoutes(app, {
    now: () => now,
    hashEndpoint: (endpoint) => (testHash ?? sha256Hex)(endpoint),
  });
  vi.stubGlobal("fetch", fetchMock.mockReset());
});

afterEach(() => {
  sqlite.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function request(path: string, method = "GET", body?: unknown) {
  return app.request(
    `/api/v1/notifications/${path}`,
    {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env,
  );
}

const subscribe = (input: unknown) => request("subscriptions", "POST", input);
const queue = () => sqlite.prepare("SELECT * FROM notification_queue ORDER BY rowid").all();

const lookup = (fingerprint: string) => request("subscriptions/lookup", "POST", { fingerprint });
const fpOf = (endpoint: string) => createHash("sha256").update(endpoint, "utf8").digest("hex");
const guardFor = (fingerprint: string, token: string, generation = 1) => ({
  fingerprint,
  token,
  generation,
});
const begin = (fingerprint: string, token: string, expected_generation = 0) =>
  request("subscriptions/fence", "POST", { fingerprint, token, expected_generation });
const finish = (guard: ReturnType<typeof guardFor>) =>
  request("subscriptions/fence/complete", "POST", guard);
const resume = (fingerprint: string, generation: number, id: string) =>
  request("subscriptions/fence/resume", "POST", { fingerprint, generation, id });

describe("Web Push fingerprint recovery and persistent registration fence", () => {
  it("matches only the owner's Web Push row, exposes only the ID, and cleans it with guarded DELETE", async () => {
    const browser = (await (await subscribe(web)).json()) as { id: string };
    const mobile = (await (await subscribe(fcm)).json()) as { id: string };
    owner = "other";
    const strangerEndpoint = "https://push.example.invalid/other";
    const stranger = (await (await subscribe({ ...web, endpoint: strangerEndpoint })).json()) as {
      id: string;
    };
    const fingerprint = fpOf(web.endpoint);
    const token = crypto.randomUUID();
    expect(await (await lookup(fingerprint)).json()).toEqual({
      status: "missing",
      generation: 0,
      phase: "ready",
    });
    owner = "owner";
    expect(await (await lookup(fpOf(strangerEndpoint))).json()).toEqual({
      status: "missing",
      generation: 0,
      phase: "ready",
    });
    expect(await (await lookup(fpOf(fcm.endpoint))).json()).toEqual({
      status: "missing",
      generation: 0,
      phase: "ready",
    });
    expect(await (await lookup(fingerprint)).json()).toEqual({
      status: "matched",
      id: browser.id,
      generation: 0,
      phase: "ready",
    });
    expect((await lookup("not-a-fingerprint")).status).toBe(400);
    expect(await (await begin(fingerprint, token)).json()).toEqual({
      generation: 1,
      phase: "closing",
    });
    const guard = guardFor(fingerprint, token);
    for (const id of [mobile.id, stranger.id]) {
      expect((await request(`subscriptions/${id}`, "DELETE", guard)).status).toBe(409);
    }
    expect((await finish(guard)).status).toBe(409);
    expect((await request(`subscriptions/${browser.id}`, "DELETE", guard)).status).toBe(204);
    expect(await (await lookup(fingerprint)).json()).toEqual({
      status: "missing",
      generation: 1,
      phase: "closing",
    });
    expect(await (await finish(guard)).json()).toEqual({ generation: 1, phase: "ready" });
    expect(sqlite.prepare("SELECT id FROM push_subscriptions ORDER BY id").all()).toEqual(
      [mobile.id, stranger.id].sort().map((id) => ({ id })),
    );
    expect(queue()).toEqual([
      expect.objectContaining({
        deliver_after: "manual:push-fence",
        sent_at: stamp,
        title: "",
        body: "",
      }),
    ]);
    expect(await deliverDueNotifications(env, owner, now)).toEqual({ status: "empty" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("distinguishes a collision from absence and never chooses or deletes one candidate", async () => {
    await subscribe(web);
    await subscribe({ ...web, endpoint: "https://push.example.invalid/second" });
    const fingerprint = fpOf(web.endpoint);
    testHash = async () => fingerprint;
    expect(await (await lookup(fingerprint)).json()).toEqual({
      status: "ambiguous",
      generation: 0,
      phase: "ready",
    });
    const token = crypto.randomUUID();
    expect((await begin(fingerprint, token)).status).toBe(409);
    expect((await finish(guardFor(fingerprint, token))).status).toBe(409);
    expect(sqlite.prepare("SELECT id FROM push_subscriptions").all()).toHaveLength(2);
    expect(queue()).toHaveLength(0);
  });

  it("rejects a delayed old SQL write even when the handler read epoch zero before cleanup", async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => {
      enter = r;
    });
    const delayed = new Promise<void>((r) => {
      release = r;
    });
    beforeRegistrationWrite.mockImplementationOnce(async () => {
      enter();
      await delayed;
    });
    const original = subscribe({ ...web, fence_generation: 0 });
    await entered;
    const fingerprint = fpOf(web.endpoint);
    const token = crypto.randomUUID();
    const guard = guardFor(fingerprint, token);
    try {
      expect(await (await lookup(fingerprint)).json()).toEqual({
        status: "missing",
        generation: 0,
        phase: "ready",
      });
      expect(await (await begin(fingerprint, token)).json()).toEqual({
        generation: 1,
        phase: "closing",
      });
      expect((await subscribe({ ...web, fence_generation: 1 })).status).toBe(409);
      expect(await (await finish(guard)).json()).toEqual({ generation: 1, phase: "ready" });
    } finally {
      release();
    }
    expect((await original).status).toBe(409);
    expect(sqlite.prepare("SELECT id FROM push_subscriptions").all()).toEqual([]);
    expect((await subscribe(web)).status).toBe(409);
    const next = await subscribe({ ...web, fence_generation: 1 });
    expect(next.status).toBe(201);
    const receipt = (await next.json()) as { id: string };
    expect(await (await begin(fingerprint, token)).json()).toEqual({
      generation: 1,
      phase: "ready",
    });
    expect((await request(`subscriptions/${receipt.id}`, "DELETE", guard)).status).toBe(409);
    expect(await (await lookup(fingerprint)).json()).toEqual({
      status: "matched",
      id: receipt.id,
      generation: 1,
      phase: "ready",
    });
  });

  it("fences ID-only Web Push deletion atomically without changing its 204/404 API", async () => {
    const created = await subscribe(web);
    const row = (await created.json()) as { id: string };
    const path = `subscriptions/${row.id}`;
    expect((await request(path, "DELETE")).status).toBe(204);
    expect((await request(path, "DELETE")).status).toBe(404);
    const fingerprint = fpOf(web.endpoint);
    expect(await (await lookup(fingerprint)).json()).toEqual({
      status: "missing",
      generation: 1,
      phase: "ready",
    });
    expect((await subscribe(web)).status).toBe(409);
    expect((await subscribe({ ...web, fence_generation: 1 })).status).toBe(201);
    const [marker] = queue();
    expect(marker).toMatchObject({ sent_at: stamp, deliver_after: "manual:push-fence" });
    await expect(
      dispatchOwnerNotification(
        env,
        owner,
        { ...event, dedupe_key: String(marker?.dedupe_key) },
        now,
      ),
    ).rejects.toThrow("Reserved notification key");
  });

  it("G2: resumes only the exact owner's unique closing ID without changing the marker", async () => {
    const target = (await (await subscribe(web)).json()) as { id: string };
    const other = (await (
      await subscribe({ ...web, endpoint: "https://push.example.invalid/new" })
    ).json()) as { id: string };
    const mobile = (await (await subscribe(fcm)).json()) as { id: string };
    owner = "stranger";
    const stranger = (await (
      await subscribe({ ...web, endpoint: "https://push.example.invalid/stranger" })
    ).json()) as { id: string };
    owner = "owner";
    const fingerprint = fpOf(web.endpoint);
    const token = crypto.randomUUID();
    expect((await resume(fingerprint, 1, target.id)).status).toBe(409);
    await begin(fingerprint, token);
    const queueBefore = queue();
    const rowsBefore = sqlite.prepare("SELECT * FROM push_subscriptions ORDER BY id").all();
    expect(await (await lookup(fingerprint)).json()).toEqual({
      status: "matched",
      id: target.id,
      generation: 1,
      phase: "closing",
    });
    const list = await (await request("subscriptions")).json();
    expect(JSON.stringify(list)).not.toContain(token);
    expect((await request(`subscriptions/${target.id}`, "DELETE")).status).toBe(409);
    for (const id of [other.id, mobile.id, stranger.id, "unknown-id"]) {
      expect((await resume(fingerprint, 1, id)).status).toBe(409);
    }
    expect((await resume(fingerprint, 2, target.id)).status).toBe(409);
    expect((await resume(fpOf("https://push.example.invalid/missing"), 1, target.id)).status).toBe(
      409,
    );
    expect((await resume(fingerprint, 0, target.id)).status).toBe(400);
    owner = "stranger";
    expect((await resume(fingerprint, 1, target.id)).status).toBe(409);
    owner = "owner";
    testHash = async () => fingerprint;
    expect((await resume(fingerprint, 1, target.id)).status).toBe(409);
    testHash = undefined;
    const recovered = await resume(fingerprint, 1, target.id);
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("Cache-Control")).toBe("private, no-store");
    const guard = await recovered.json();
    expect(guard).toEqual(guardFor(fingerprint, token));
    expect(await (await resume(fingerprint, 1, target.id)).json()).toEqual(guard);
    expect(queue()).toEqual(queueBefore);
    expect(sqlite.prepare("SELECT * FROM push_subscriptions ORDER BY id").all()).toEqual(
      rowsBefore,
    );
    // Existing G3 paths and guard, not a new unguarded delete/reopen path.
    expect((await subscribe(web)).status).toBe(409);
    expect((await subscribe({ ...web, fence_generation: 1 })).status).toBe(409);
    expect((await request(`subscriptions/${target.id}`, "DELETE", guard)).status).toBe(204);
    expect((await resume(fingerprint, 1, target.id)).status).toBe(409);
    expect((await finish(guardFor(fingerprint, token))).status).toBe(200);
    expect((await subscribe(web)).status).toBe(409);
    const newRow = (await (await subscribe({ ...web, fence_generation: 1 })).json()) as {
      id: string;
    };
    expect((await resume(fingerprint, 1, newRow.id)).status).toBe(409);
    expect((await request(`subscriptions/${newRow.id}`, "DELETE", guard)).status).toBe(409);
    expect(sqlite.prepare("SELECT id FROM push_subscriptions ORDER BY id").all()).toEqual(
      [newRow.id, other.id, mobile.id, stranger.id].sort().map((id) => ({ id })),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("G2: does not return a closing guard if that epoch finished during the fingerprint read", async () => {
    const target = (await (await subscribe(web)).json()) as { id: string };
    const fingerprint = fpOf(web.endpoint);
    const token = crypto.randomUUID();
    const guard = guardFor(fingerprint, token);
    await begin(fingerprint, token);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    testHash = async (endpoint) => {
      testHash = undefined;
      enter();
      await delayed;
      return sha256Hex(endpoint);
    };
    const pending = resume(fingerprint, 1, target.id);
    await entered;
    try {
      expect((await request(`subscriptions/${target.id}`, "DELETE", guard)).status).toBe(204);
      expect((await finish(guard)).status).toBe(200);
    } finally {
      release();
    }
    expect((await pending).status).toBe(409);
    expect(await (await lookup(fingerprint)).json()).toEqual({
      status: "missing",
      generation: 1,
      phase: "ready",
    });
  });

  it("cannot rewind a completed epoch by replaying a prior fence request", async () => {
    const fingerprint = fpOf(web.endpoint);
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await begin(fingerprint, first);
    await finish(guardFor(fingerprint, first));
    await begin(fingerprint, second, 1);
    await finish(guardFor(fingerprint, second, 2));
    expect((await begin(fingerprint, first)).status).toBe(409);
    expect((await finish(guardFor(fingerprint, first))).status).toBe(409);
    expect((await subscribe({ ...web, fence_generation: 1 })).status).toBe(409);
    expect((await subscribe({ ...web, fence_generation: 2 })).status).toBe(201);
  });
});

async function configureWebPush() {
  const vapid = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y, d } = vapid.privateKey.export({ format: "jwk" });
  const raw = Buffer.concat([
    Buffer.of(4),
    Buffer.from(x ?? "", "base64url"),
    Buffer.from(y ?? "", "base64url"),
  ]);
  env.VAPID_PRIVATE_KEY = d;
  env.VAPID_PUBLIC_KEY = raw.toString("base64url");
  env.VAPID_SUBJECT = "mailto:fixture@example.invalid";
  env.WEB_PUSH_ORIGINS = "https://push.example.invalid";
  const receiver = createECDH("prime256v1");
  const publicKey = receiver.generateKeys();
  const auth = randomBytes(16);
  await subscribe({
    ...web,
    p256dh: publicKey.toString("base64url"),
    auth: auth.toString("base64url"),
  });
  return { vapid, receiver, auth, publicKey };
}

function configureFcm() {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  Object.assign(env, {
    FCM_PROJECT_ID: "test-project",
    FCM_CLIENT_EMAIL: "test@example.invalid",
    FCM_PRIVATE_KEY: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    FCM_TOKEN_URI: "https://auth.example.invalid/token",
    FCM_SCOPE: "https://scope.example.invalid/messaging",
    FCM_API_ORIGIN: "https://fcm.example.invalid",
  });
  fetchMock.mockImplementation(async (url) =>
    url === env.FCM_TOKEN_URI
      ? Response.json({ access_token: "dummy-access" })
      : Response.json({ name: "dummy" }),
  );
  return pair.publicKey;
}

describe("notification routes", () => {
  it("reads migration defaults, persists changes and scopes them to the session", async () => {
    const defaults = { ...prefs, quiet_hours_enabled: false, user_id: owner, updated_at: stamp };
    expect(await (await request("preferences")).json()).toEqual(defaults);
    const updated = {
      ...prefs,
      notify_critical_error: false,
      timezone: "UTC",
      quiet_end_hhmm: "08:15",
    };
    const saved = await request("preferences", "PUT", { ...updated, user_id: "other" });
    expect(await saved.json()).toEqual({ ...defaults, ...updated });
    expect(await (await request("preferences")).json()).toEqual({ ...defaults, ...updated });
    owner = "other";
    expect(await (await request("preferences")).json()).toEqual({ ...defaults, user_id: owner });
  });

  it("rejects invalid times, unknown zones and nonboolean switches", async () => {
    for (const change of [
      { quiet_start_hhmm: "24:00" },
      { timezone: "Invalid/Zone" },
      { notify_approval_waiting: 1 },
    ]) {
      expect((await request("preferences", "PUT", { ...prefs, ...change })).status).toBe(400);
    }
  });

  it("requires both Web Push keys, HTTPS and nonblank FCM tokens", async () => {
    for (const input of [
      { ...web, auth: "" },
      { ...web, p256dh: undefined },
      { ...web, endpoint: "http://push.example.invalid" },
      { ...fcm, endpoint: " " },
    ]) {
      expect((await subscribe(input)).status).toBe(400);
    }
  });

  it.each([web, fcm])(
    "registers, refreshes and deletes $channel without returning secrets",
    async (input) => {
      const created = await subscribe(input);
      expect(created.status).toBe(201);
      const receipt = (await created.json()) as { id: string };
      expect(receipt).toEqual({
        id: expect.any(String),
        channel: input.channel,
        device_label: "device_label" in input ? input.device_label : null,
        created_at: stamp,
        last_used_at: null,
      });
      const updated = await subscribe({ ...input, device_label: "new", auth: "rotated" });
      expect(updated.status).toBe(200);
      expect(await updated.json()).toEqual({ ...receipt, device_label: "new" });
      expect(sqlite.prepare("SELECT auth FROM push_subscriptions").get()?.auth).toBe(
        input.channel === "web_push" ? "rotated" : null,
      );
      owner = "other";
      expect((await subscribe(input)).status).toBe(409);
      const path = `subscriptions/${receipt.id}`;
      expect((await request(path, "DELETE")).status).toBe(404);
      owner = "owner";
      expect((await request(path, "DELETE")).status).toBe(204);
      expect((await request(path, "DELETE")).status).toBe(404);
    },
  );

  it("lists only the caller's subscription receipts in creation order without secrets", async () => {
    const browser = (await (await subscribe(web)).json()) as { id: string };
    const mobile = (await (await subscribe(fcm)).json()) as { id: string };
    // The test clock is fixed. Make the second registration older and guarded.
    const earlier = new Date(now - 1000).toISOString();
    sqlite
      .prepare("UPDATE push_subscriptions SET created_at = ?, last_used_at = ? WHERE id = ?")
      .run(`${earlier}#posting:private`, stamp, mobile.id);
    owner = "other";
    expect((await subscribe({ ...fcm, endpoint: "other-token" })).status).toBe(201);
    owner = "owner";

    const response = await request("subscriptions");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        id: mobile.id,
        channel: "fcm",
        device_label: fcm.device_label,
        created_at: earlier,
        last_used_at: stamp,
      },
      {
        id: browser.id,
        channel: "web_push",
        device_label: null,
        created_at: stamp,
        last_used_at: null,
      },
    ]);
  });

  it("returns an empty list when the caller has no subscriptions", async () => {
    await subscribe(web);
    owner = "other";
    const response = await request("subscriptions");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("records missing credentials as a safe no-op for tests and real dispatch", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await subscribe(web);
    await subscribe(fcm);
    const noop = { status: "noop", sent: 0, skipped: 2, failed: 0 };
    expect(await (await request("test", "POST")).json()).toEqual(noop);
    expect(await dispatchOwnerNotification(env, owner, event, now)).toEqual(noop);
    expect(queue()[0]?.sent_at).toBeNull();
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect((await dispatchOwnerNotification(env, owner, event, end)).status).toBe("duplicate");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("notification_noop", {
      reason: "missing_config",
      skipped: 2,
    });
  });

  it("blocks a Web Push endpoint outside the configured origins", async () => {
    await configureWebPush();
    env.WEB_PUSH_ORIGINS = "https://other.example.invalid";
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await (await request("test", "POST")).json()).toEqual({
      status: "failed",
      sent: 0,
      skipped: 0,
      failed: 1,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith("notification_delivery_failed", { failed: 1 });
  });

  it("signs a service account assertion and sends FCM HTTP v1 only to this owner", async () => {
    const publicKey = configureFcm();
    await subscribe(fcm);
    owner = "other";
    await subscribe({ ...fcm, endpoint: "another" });
    owner = "owner";
    expect(await (await request("test", "POST")).json()).toMatchObject({ sent: 1, status: "sent" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const assertion =
      new URLSearchParams(String(fetchMock.mock.calls[0]?.[1].body)).get("assertion") ?? "";
    const [header, claims, signature] = assertion.split(".");
    expect(
      verify(
        "sha256",
        Buffer.from(`${header}.${claims}`),
        publicKey,
        Buffer.from(signature ?? "", "base64url"),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(claims ?? "", "base64url").toString())).toMatchObject({
      aud: env.FCM_TOKEN_URI,
      iss: env.FCM_CLIENT_EMAIL,
      scope: env.FCM_SCOPE,
    });
    const send = fetchMock.mock.calls[1];
    expect(send?.[0]).toBe("https://fcm.example.invalid/v1/projects/test-project/messages:send");
    expect(send?.[1].headers).toMatchObject({ Authorization: "Bearer dummy-access" });
    expect(JSON.parse(String(send?.[1].body)).message.token).toBe(fcm.endpoint);
    expect(
      sqlite.prepare("SELECT last_used_at FROM push_subscriptions WHERE user_id = ?").get(owner)
        ?.last_used_at,
    ).toBe(stamp);
  });

  it("verifies VAPID and decrypts a test push using the receiver's ephemeral test keys", async () => {
    const { vapid, receiver, auth, publicKey } = await configureWebPush();
    expect(await (await request("test", "POST")).json()).toMatchObject({ sent: 1 });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("Content-Encoding")).toBe("aes128gcm");
    const token = headers.get("Authorization")?.match(/^vapid t=(.+), k=(.+)$/);
    expect(token?.[2]).toBe(env.VAPID_PUBLIC_KEY);
    const [header, claims, signature] = (token?.[1] ?? "").split(".");
    expect(
      verify(
        "sha256",
        Buffer.from(`${header}.${claims}`),
        { key: vapid.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature ?? "", "base64url"),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(claims ?? "", "base64url").toString()).aud).toBe(
      env.WEB_PUSH_ORIGINS,
    );
    const record = Buffer.from(init?.body as Uint8Array);
    const salt = record.subarray(0, 16);
    expect(record.readUInt32BE(16)).toBe(4096);
    const sender = record.subarray(21, 86);
    const ikm = hkdfSync(
      "sha256",
      receiver.computeSecret(sender),
      auth,
      Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, sender]),
      32,
    );
    const key = hkdfSync("sha256", Buffer.from(ikm), salt, "Content-Encoding: aes128gcm\0", 16);
    const nonce = hkdfSync("sha256", Buffer.from(ikm), salt, "Content-Encoding: nonce\0", 12);
    const decipher = createDecipheriv("aes-128-gcm", Buffer.from(key), Buffer.from(nonce));
    decipher.setAuthTag(record.subarray(-16));
    const plain = Buffer.concat([decipher.update(record.subarray(86, -16)), decipher.final()]);
    expect(plain.at(-1)).toBe(2);
    expect(JSON.parse(plain.subarray(0, -1).toString()).title).toBe("テスト通知");
  });
});

describe("quiet hours and owner dispatch", () => {
  it("uses local start-inclusive, end-exclusive boundaries across midnight", () => {
    expect(quietUntil(prefs, now - 1)).toBeNull();
    expect(quietUntil(prefs, now)).toBe(end);
    expect(quietUntil(prefs, end - 1)).toBe(end);
    expect(quietUntil(prefs, end)).toBeNull();
    expect(quietUntil({ ...prefs, quiet_hours_enabled: false }, now)).toBeNull();
    expect(quietUntil({ ...prefs, quiet_end_hhmm: "23:00" }, now)).toBeNull();
  });

  it("handles daytime intervals and a skipped DST end time", () => {
    const daytime = {
      ...prefs,
      timezone: "UTC",
      quiet_start_hhmm: "13:00",
      quiet_end_hhmm: "15:30",
    };
    expect(quietUntil(daytime, now + 1234)).toBe(now + 90 * 60_000);
    expect(quietUntil(daytime, end)).toBeNull();
    const dst = { ...prefs, timezone: "America/New_York", quiet_end_hhmm: "02:30" };
    expect(quietUntil(dst, Date.parse("2027-03-14T06:30:00Z"))).toBe(
      Date.parse("2027-03-14T07:00:00Z"),
    );
  });

  it("excludes ordinary failures, reviews, work, external waits and opted-out kinds", async () => {
    for (const state of ["working", "completed", "cancelled", "review", "failed"] as const) {
      expect(await dispatchOwnerNotification(env, owner, { ...event, state }, now)).toMatchObject({
        status: "ignored",
      });
    }
    expect(
      await dispatchOwnerNotification(env, owner, { ...event, waiting_on: "member" }, now),
    ).toMatchObject({ status: "ignored" });
    await request("preferences", "PUT", {
      ...prefs,
      notify_critical_error: false,
      notify_approval_waiting: false,
    });
    for (const status of ["waiting_approval", "unresumable"] as const) {
      expect(await dispatchOwnerNotification(env, owner, { ...job, status }, now)).toMatchObject({
        status: "disabled",
      });
    }
    expect(queue()).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("deduplicates simultaneous immediate notifications and ignores replays after success", async () => {
    configureFcm();
    await subscribe(fcm);
    const dispatch = () =>
      dispatchOwnerNotification(env, owner, { ...job, status: "waiting_approval" }, now);
    const results = await Promise.all([dispatch(), dispatch()]);
    expect(results.map((r) => r.status).sort()).toEqual(["duplicate", "sent"]);
    expect((await dispatch()).status).toBe("duplicate");
    expect(queue()).toMatchObject([{ kind: "approval_waiting", sent_at: stamp }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1].body)).message.data.target_path).toBe(
      event.target_path,
    );
  });

  it("holds overnight, then sends one summary even with competing drains", async () => {
    configureFcm();
    await subscribe(fcm);
    await request("preferences", "PUT", prefs);
    const due = new Date(end).toISOString();
    expect(await dispatchOwnerNotification(env, owner, event, now)).toEqual({
      status: "queued",
      deliver_after: due,
    });
    expect((await dispatchOwnerNotification(env, owner, event, end - 1)).status).toBe("duplicate");
    await dispatchOwnerNotification(
      env,
      owner,
      { ...event, state: "stopped", dedupe_key: "case:2:3" },
      end - 1,
    );
    expect(queue()).toMatchObject([
      { kind: "approval_waiting", deliver_after: `quiet:${due}`, sent_at: null },
      { kind: "critical_error", deliver_after: `quiet:${due}`, sent_at: null },
    ]);
    expect((await deliverDueNotifications(env, owner, end - 1)).status).toBe("quiet");
    expect((await deliverDueNotifications(env, "other", end)).status).toBe("empty");
    expect(fetchMock).not.toHaveBeenCalled();
    const flush = () => deliverDueNotifications(env, owner, end);
    const results = await Promise.all([flush(), flush()]);
    expect(results.map((r) => r.status).sort()).toEqual(["empty", "sent"]);
    expect((await flush()).status).toBe("empty");
    expect(queue().map((row) => row.sent_at)).toEqual([due, due]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      JSON.parse(String(fetchMock.mock.calls[1]?.[1].body)).message.notification.body,
    ).toContain("2件");
  });

  it("cancels held notifications when quiet hours and their kind are switched off", async () => {
    await subscribe(fcm);
    await request("preferences", "PUT", prefs);
    await dispatchOwnerNotification(env, owner, event, now);
    await request("preferences", "PUT", {
      ...prefs,
      quiet_hours_enabled: false,
      notify_approval_waiting: false,
    });
    expect((await deliverDueNotifications(env, owner, end - 1)).status).toBe("empty");
    expect(queue()).toMatchObject([{ deliver_after: "disabled", sent_at: null }]);
    await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries unsent pushes after an OAuth failure only after the wait expires", async () => {
    configureFcm();
    await subscribe(fcm);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error(fcm.endpoint));
    expect(
      (await dispatchOwnerNotification(env, owner, { ...job, status: "unresumable" }, now)).status,
    ).toBe("failed");
    expect(queue()).toMatchObject([
      { sent_at: null, deliver_after: expect.stringMatching(/^unsent:/) },
    ]);
    expect(warn).toHaveBeenCalledWith("notification_delivery_failed", { failed: 1 });
    expect((await deliverDueNotifications(env, owner, now + 1)).status).toBe("empty");
    expect((await deliverDueNotifications(env, owner, now + 300_000)).status).toBe("sent");
  });
});

describe("delivery ownership and receipts", () => {
  it("keeps acceptance when last_used_at cannot be recorded", async () => {
    await configureWebPush();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    sqlite.exec(`CREATE TRIGGER fail_usage BEFORE UPDATE OF last_used_at ON push_subscriptions
      BEGIN SELECT RAISE(ABORT, 'usage unavailable'); END`);
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "sent",
      sent: 1,
    });
    expect(warn).toHaveBeenCalledWith("notification_last_used_record_failed");
    expect(
      sqlite.prepare("SELECT last_used_at FROM push_subscriptions").get()?.last_used_at,
    ).toBeNull();
    expect(queue()).toMatchObject([{ sent_at: stamp }]);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retains an acceptance marker when sent_at fails", async () => {
    await configureWebPush();
    sqlite.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF sent_at ON notification_queue
      BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`);
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "record_failed",
      sent: 1,
    });
    expect(queue()).toMatchObject([{ deliver_after: `accepted:${stamp}`, sent_at: null }]);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the sending token if all queue writes fail after acceptance", async () => {
    await configureWebPush();
    fetchMock.mockImplementationOnce(async () => {
      sqlite.exec(`CREATE TRIGGER unavailable BEFORE UPDATE ON notification_queue
        BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`);
      return new Response(null, { status: 201 });
    });
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "record_failed",
      sent: 1,
    });
    sqlite.exec("DROP TRIGGER unavailable");
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(queue()).toMatchObject([
      { sent_at: null, deliver_after: expect.stringMatching(/^sending:/) },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never reclaims an unresolved POST after the preparation lease expires", async () => {
    await configureWebPush();
    let pending: unknown;
    let second: string | undefined;
    fetchMock.mockImplementationOnce(async () => {
      await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
      second = (await deliverDueNotifications(env, owner, now + 300_001)).status;
      pending = queue();
      return new Response(null, { status: 201 });
    });
    const first = await dispatchOwnerNotification(env, owner, event, now);
    expect(second).toBe("empty");
    expect(pending).toMatchObject([
      { deliver_after: expect.stringMatching(/^sending:/), sent_at: null },
    ]);
    expect(first.status).toBe("sent");
    expect(queue()).toMatchObject([{ sent_at: stamp }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops a stale OAuth preparation before it can POST", async () => {
    configureFcm();
    await subscribe(fcm);
    let second: string | undefined;
    fetchMock.mockImplementationOnce(async () => {
      second = (await deliverDueNotifications(env, owner, now + 300_000)).status;
      return Response.json({ access_token: "stale" });
    });
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("claim_lost");
    expect(second).toBe("sent");
    expect(fetchMock.mock.calls.filter(([url]) => url !== env.FCM_TOKEN_URI)).toHaveLength(1);
    expect(queue()).toMatchObject([{ sent_at: new Date(now + 300_000).toISOString() }]);
  });

  it("does not report sent when the completion update loses ownership", async () => {
    await configureWebPush();
    fetchMock.mockImplementationOnce(async () => {
      sqlite.exec("UPDATE notification_queue SET deliver_after = 'sending:another'");
      return new Response(null, { status: 201 });
    });
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("claim_lost");
    expect(queue()).toMatchObject([{ sent_at: null, deliver_after: "sending:another" }]);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("quarantines lost responses without exposing secrets or deleting subscriptions", async () => {
    await configureWebPush();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error(web.endpoint));
    const result = await dispatchOwnerNotification(env, owner, event, now);
    expect(result.status).toBe("unknown");
    expect(JSON.stringify([result, warn.mock.calls])).not.toContain(web.endpoint);
    expect(queue()).toMatchObject([{ sent_at: null, deliver_after: "unknown" }]);
    expect(sqlite.prepare("SELECT id FROM push_subscriptions").all()).toHaveLength(1);
    await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("quiet holds and event classification", () => {
  it.each([
    { change: "quiet OFF", settings: { quiet_hours_enabled: false }, due: now },
    { change: "earlier end", settings: { quiet_end_hhmm: "06:00" }, due: end - 3_600_000 },
    { change: "timezone", settings: { timezone: "UTC" }, due: now },
  ])("reschedules approval with kind ON after $change", async ({ settings, due }) => {
    await configureWebPush();
    await request("preferences", "PUT", prefs);
    await dispatchOwnerNotification(env, owner, event, now);
    await request("preferences", "PUT", { ...prefs, ...settings });
    const iso = new Date(due).toISOString();
    expect(queue()[0]?.deliver_after).toBe(due === now ? iso : `quiet:${iso}`);
    if (due > now)
      expect((await deliverDueNotifications(env, owner, due - 1)).status).toBe("quiet");
    expect((await deliverDueNotifications(env, owner, due)).status).toBe("sent");
    expect(queue()).toMatchObject([{ sent_at: iso }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not reopen a no-op after preference changes and registration", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("noop");
    await configureWebPush();
    await request("preferences", "PUT", prefs);
    await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(queue()).toMatchObject([{ deliver_after: "noop", sent_at: null }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects broad groups and distinguishes self approval, review and unresumable", async () => {
    await request("preferences", "PUT", prefs);
    // @ts-expect-error A group alone has neither a source nor a waiting party.
    const group: OwnerNotification = { ...payload, state: "awaiting_action" };
    // @ts-expect-error A case must identify the waiting party.
    const incomplete: OwnerNotification = { ...payload, source: "case", state: "awaiting_action" };
    // @ts-expect-error Broad groups are not raw job statuses.
    const invalidJob: OwnerNotification = { ...job, status: "awaiting_action" };
    for (const input of [
      group,
      incomplete,
      invalidJob,
      { ...job, status: "manual_review" } as const,
    ]) {
      expect((await dispatchOwnerNotification(env, owner, input, now)).status).toBe("ignored");
    }
    await dispatchOwnerNotification(env, owner, event, now);
    await dispatchOwnerNotification(
      env,
      owner,
      { ...job, status: "unresumable", dedupe_key: "job:1:3" },
      now,
    );
    expect(queue().map((row) => row.kind)).toEqual(["approval_waiting", "critical_error"]);
  });

  it("counts two distinct events for one case even after completion", async () => {
    configureFcm();
    await subscribe(fcm);
    await request("preferences", "PUT", prefs);
    await dispatchOwnerNotification(env, owner, event, now);
    const stopped = { ...event, state: "stopped", dedupe_key: "case:1:3" } as const;
    await dispatchOwnerNotification(env, owner, stopped, now + 1);
    expect((await dispatchOwnerNotification(env, owner, stopped, now + 2)).status).toBe(
      "duplicate",
    );
    const completed = { ...event, state: "completed", dedupe_key: "case:1:4" } as const;
    expect((await dispatchOwnerNotification(env, owner, completed, now + 3)).status).toBe(
      "ignored",
    );
    expect(await deliverDueNotifications(env, owner, end)).toMatchObject({
      status: "sent",
      notifications: 2,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1].body)).message.notification.body).toBe(
      "案件に関する通知が2件あります。",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("preference generations", () => {
  async function hold() {
    await request("preferences", "PUT", prefs);
    await dispatchOwnerNotification(env, owner, event, now);
  }

  // Return the old SELECT result only once the competing PUT has committed.
  // The route clock stays fixed so both saves have the same millisecond.
  function raceSave(change: Partial<typeof prefs>) {
    afterPreferenceRead.mockImplementationOnce(async () => {
      expect((await request("preferences", "PUT", { ...prefs, ...change })).status).toBe(200);
    });
  }

  it("rejects a stale claim after a same-millisecond quiet extension", async () => {
    await configureWebPush();
    await hold();
    const later = end + 3_600_000;
    const due = new Date(later).toISOString();
    raceSave({ quiet_end_hhmm: "08:00" });
    sqlite.exec(`CREATE TRIGGER reject_stale_claim BEFORE UPDATE ON notification_queue
      WHEN NEW.deliver_after GLOB 'lease:*'
      BEGIN SELECT RAISE(ABORT, 'stale claim'); END`);
    expect(await deliverDueNotifications(env, owner, end)).toEqual({
      status: "quiet",
      deliver_after: due,
    });
    expect(queue()).toMatchObject([{ deliver_after: `quiet:${due}`, sent_at: null }]);
    expect(fetchMock).not.toHaveBeenCalled();
    sqlite.exec("DROP TRIGGER reject_stale_claim");
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("sent");
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cancels a due ISO row when its kind turns OFF before claim", async () => {
    await configureWebPush();
    await hold();
    sqlite
      .prepare("UPDATE notification_queue SET deliver_after = ?")
      .run(new Date(end).toISOString());
    raceSave({ notify_approval_waiting: false });
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("disabled");
    expect(queue()).toMatchObject([{ deliver_after: "disabled" }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("distinguishes legacy ISO and tagged holds across kind OFF then ON", async () => {
    await configureWebPush();
    await hold();
    const due = new Date(end).toISOString();
    sqlite.prepare("UPDATE notification_queue SET deliver_after = ?").run(due);
    await dispatchOwnerNotification(env, owner, { ...event, dedupe_key: "another" }, now);
    await request("preferences", "PUT", { ...prefs, notify_approval_waiting: false });
    await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
    expect(queue().map((r) => r.deliver_after)).toEqual([due, "disabled"]);
    expect((await deliverDueNotifications(env, owner, end - 1)).status).toBe("empty");
    expect(await deliverDueNotifications(env, owner, end)).toMatchObject({
      status: "sent",
      notifications: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "shortened", change: { quiet_end_hhmm: "06:00" } },
    { name: "removed", change: { quiet_hours_enabled: false } },
  ])("rechecks a stale quiet exit after quiet is $name", async ({ change }) => {
    await configureWebPush();
    await hold();
    raceSave(change);
    expect((await deliverDueNotifications(env, owner, end - 3_600_000)).status).toBe("sent");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rechecks the lease after OAuth and before the first push", async () => {
    configureFcm();
    await subscribe(fcm);
    await hold();
    let duringSave: unknown;
    fetchMock.mockImplementationOnce(async () => {
      await request("preferences", "PUT", { ...prefs, quiet_end_hhmm: "08:00" });
      duringSave = queue()[0]?.deliver_after;
      return Response.json({ access_token: "dummy" });
    });
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("quiet");
    expect(duringSave).toMatch(/^lease:/);
    expect(queue()[0]?.deliver_after).toBe(`quiet:${new Date(end + 3_600_000).toISOString()}`);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([env.FCM_TOKEN_URI]);
    expect((await deliverDueNotifications(env, owner, end + 3_600_000)).status).toBe("sent");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("delivers once under unchanged preferences", async () => {
    await configureWebPush();
    await hold();
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("sent");
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never reopens unknown or accepted receipts on save", async () => {
    await configureWebPush();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error("lost"));
    await dispatchOwnerNotification(env, owner, event, now);
    sqlite.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF sent_at ON notification_queue
      BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`);
    await dispatchOwnerNotification(env, owner, { ...event, dedupe_key: "another" }, now);
    await request("preferences", "PUT", { ...prefs, notify_approval_waiting: false });
    await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(queue().map((r) => r.deliver_after)).toEqual(["unknown", `accepted:${stamp}`]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("subscription guard recovery", () => {
  const later = now + 300_000;
  const another = { ...event, dedupe_key: "case:1:3" };
  const guard = () => sqlite.prepare("SELECT created_at FROM push_subscriptions").get()?.created_at;

  function expectReceipt(outcome: "accepted" | "rejected" | "unsent") {
    const marker = guard();
    expect(marker).toContain("#posting:");
    expect(queue()[0]?.created_at).toContain(`${outcome}:${marker}`);
  }

  function failRelease() {
    sqlite.exec(`CREATE TRIGGER fail_release BEFORE UPDATE OF created_at ON push_subscriptions
      WHEN OLD.created_at GLOB '*#posting:*'
      BEGIN SELECT RAISE(ABORT, 'release unavailable'); END`);
  }

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await configureWebPush();
  });

  it("delivers a new queued event after a manual 201 with both releases down", async () => {
    failRelease();
    expect(await (await request("test", "POST")).json()).toMatchObject({ status: "sent", sent: 1 });
    expectReceipt("accepted");
    sqlite.exec("DROP TRIGGER fail_release");
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("empty");
    expect(await dispatchOwnerNotification(env, owner, event, later)).toMatchObject({
      status: "sent",
      notifications: 1,
    });
    expect(queue().find((row) => row.dedupe_key === event.dedupe_key)?.sent_at).toBe(
      new Date(later).toISOString(),
    );
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([web.endpoint, web.endpoint]);
    expect(guard()).toBe(stamp);
  });

  it("allows a fresh manual check after a manual 503 with both releases down", async () => {
    failRelease();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await (await request("test", "POST")).json()).toMatchObject({ status: "failed" });
    expectReceipt("rejected");
    sqlite.exec("DROP TRIGGER fail_release");
    let competing: unknown;
    fetchMock.mockImplementationOnce(async () => {
      competing = await (await request("test", "POST")).json();
      return new Response(null, { status: 201 });
    });
    expect(await (await request("test", "POST")).json()).toMatchObject({ status: "sent" });
    expect(competing).toMatchObject({ status: "failed", sent: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(guard()).toBe(stamp);
  });

  it("recovers a manual reservation lost before POST but keeps an unproven legacy guard", async () => {
    failRelease();
    afterReservation.mockRejectedValueOnce(new Error("lost"));
    expect(await (await request("test", "POST")).json()).toMatchObject({ status: "failed" });
    expect(fetchMock).not.toHaveBeenCalled();
    const marker = String(guard());
    expectReceipt("unsent");
    sqlite.exec("DROP TRIGGER fail_release");
    const replace = sqlite.prepare("UPDATE push_subscriptions SET created_at = ?");
    replace.run(marker.replace(/(#posting:[^:]+:[^:]+:).*$/, "$1"));
    expect(await (await request("test", "POST")).json()).toMatchObject({ status: "failed" });
    expect(fetchMock).not.toHaveBeenCalled();
    replace.run(marker);
    expect(await (await request("test", "POST")).json()).toMatchObject({ status: "sent" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps a later unknown manual POST blocked despite a previous acceptance", async () => {
    failRelease();
    await request("test", "POST");
    sqlite.exec("DROP TRIGGER fail_release");
    fetchMock.mockImplementationOnce(async () => {
      failRelease();
      throw new Error("lost");
    });
    expect(await (await request("test", "POST")).json()).toMatchObject({ status: "failed" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    sqlite.exec("DROP TRIGGER fail_release");
    expect(await dispatchOwnerNotification(env, owner, event, end)).toMatchObject({
      status: "failed",
      blocked: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sends only a new event after a 201 and a failed release", async () => {
    failRelease();
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("sent");
    expectReceipt("accepted");
    expect(queue()).toMatchObject([{ sent_at: stamp }]);
    sqlite.exec("DROP TRIGGER fail_release");
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("empty");
    expect(await dispatchOwnerNotification(env, owner, another, later)).toMatchObject({
      status: "sent",
      notifications: 1,
    });
    expect(queue().map((row) => row.sent_at)).toEqual([stamp, new Date(later).toISOString()]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([web.endpoint, web.endpoint]);
    expect(guard()).toBe(stamp);
  });

  it("retries the same event after backoff following a 503 and a failed release", async () => {
    failRelease();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("failed");
    expect(queue()[0]?.deliver_after).toBe(`retry:${new Date(later).toISOString()}`);
    expectReceipt("rejected");
    sqlite.exec("DROP TRIGGER fail_release");
    expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Same generation and queue row, different reservation. The first
    // rejection must not authorize another POST while the retry is in flight.
    let competing: unknown;
    fetchMock.mockImplementationOnce(async () => {
      competing = await (await request("test", "POST")).json();
      return new Response(null, { status: 201 });
    });
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("sent");
    expect(competing).toMatchObject({ status: "failed", sent: 0, failed: 1 });
    expect(queue()).toMatchObject([
      { dedupe_key: event.dedupe_key, sent_at: new Date(later).toISOString() },
    ]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([web.endpoint, web.endpoint]);
  });

  it("recovers a committed reservation whose response was lost before POST", async () => {
    afterReservation.mockRejectedValueOnce(new Error("lost reservation response"));
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("failed");
    expect(afterReservation).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(queue()[0]?.deliver_after).toBe(`unsent:${new Date(later).toISOString()}`);
    expect(guard()).toBe(stamp);
    expect((await dispatchOwnerNotification(env, owner, another, now + 1)).status).toBe("sent");
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("sent");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("recovers a failed release after a generation mismatch at the new quiet end", async () => {
    await request("preferences", "PUT", prefs);
    await dispatchOwnerNotification(env, owner, event, now);
    const extended = end + 3_600_000;
    afterReservation.mockImplementationOnce(async () => {
      await request("preferences", "PUT", { ...prefs, quiet_end_hhmm: "08:00" });
    });
    failRelease();
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("quiet");
    expectReceipt("unsent");
    expect(queue()[0]?.deliver_after).toBe(`quiet:${new Date(extended).toISOString()}`);
    sqlite.exec("DROP TRIGGER fail_release");
    expect((await deliverDueNotifications(env, owner, extended - 1)).status).toBe("quiet");
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await deliverDueNotifications(env, owner, extended)).status).toBe("sent");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("queue transition recovery", () => {
  const later = now + 300_000;
  const guard = () => sqlite.prepare("SELECT created_at FROM push_subscriptions").get()?.created_at;

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await configureWebPush();
  });

  function failRetry() {
    sqlite.exec(`CREATE TRIGGER fail_retry BEFORE UPDATE OF deliver_after ON notification_queue
      WHEN NEW.deliver_after GLOB 'retry:*'
      BEGIN SELECT RAISE(ABORT, 'retry unavailable'); END`);
  }

  it.each(["unapplied", "committed", "ignored"])(
    "rechecks quiet after a sending write error (%s)",
    async (mode) => {
      if (mode === "committed") {
        afterQueueWrite.mockRejectedValueOnce(new Error("lost sending response"));
      } else {
        sqlite.exec(`CREATE TRIGGER fail_sending BEFORE UPDATE OF deliver_after ON notification_queue
        WHEN NEW.deliver_after GLOB 'sending:*'
        BEGIN SELECT RAISE(${mode === "ignored" ? "IGNORE" : "ABORT, 'sending unavailable'"}); END`);
      }
      const result = await dispatchOwnerNotification(env, owner, event, now).catch(() => null);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(guard()).toBe(stamp);
      expect(queue()[0]?.deliver_after).toMatch(mode === "committed" ? /^sending:/ : /^lease:/);
      sqlite.exec("DROP TRIGGER IF EXISTS fail_sending");
      await request("preferences", "PUT", prefs);
      expect((await deliverDueNotifications(env, owner, now + 1)).status).toBe("quiet");
      expect(fetchMock).not.toHaveBeenCalled();
      await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
      expect((await deliverDueNotifications(env, owner, now + 2)).status).toBe("sent");
      expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ status: "failed" });
    },
  );

  it("reads back a lost recovery receipt and ignores another owner's sending row", async () => {
    afterQueueWrite
      .mockImplementationOnce(async () => {
        sqlite.exec(`INSERT INTO notification_queue
        SELECT 'other', user_id, kind, title, body, target_path, 'other', 'sending:other',
          NULL, created_at FROM notification_queue`);
        await request("preferences", "PUT", prefs);
        throw new Error("lost sending response");
      })
      .mockRejectedValueOnce(new Error("lost receipt response"));
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "failed",
    });
    expect(afterQueueWrite).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("quiet");
    expect(await deliverDueNotifications(env, owner, end)).toMatchObject({
      status: "sent",
      notifications: 1,
    });
    expect(queue()[1]).toMatchObject({
      deliver_after: "sending:other",
      created_at: stamp,
      sent_at: null,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not recover a replaced sending token or an unwritten receipt", async () => {
    afterQueueWrite.mockImplementationOnce(async () => {
      sqlite.exec("UPDATE notification_queue SET deliver_after = 'sending:other'");
      throw new Error("lost sending response");
    });
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("claim_lost");
    afterQueueWrite.mockImplementationOnce(async () => {
      sqlite.exec(`CREATE TRIGGER no_receipt BEFORE UPDATE OF created_at ON notification_queue
        BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`);
      throw new Error("lost sending response");
    });
    expect(
      (await dispatchOwnerNotification(env, owner, { ...event, dedupe_key: "next" }, now)).status,
    ).toBe("record_failed");
    sqlite.exec("DROP TRIGGER no_receipt");
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries a 503 only after backoff when the retry move fails", async () => {
    failRetry();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const result = await dispatchOwnerNotification(env, owner, event, now).catch(() => null);
    expect(guard()).toBe(stamp);
    expect(queue()[0]?.deliver_after).toMatch(/^sending:/);
    sqlite.exec("DROP TRIGGER fail_retry");
    await request("preferences", "PUT", prefs);
    await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
    expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("sent");
    expect(queue()).toMatchObject([
      { dedupe_key: event.dedupe_key, sent_at: new Date(later).toISOString() },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: "failed" });
  });

  it("preserves both receipts when a 503 retry changes zero rows and release fails", async () => {
    sqlite.exec(`CREATE TRIGGER ignore_retry BEFORE UPDATE OF deliver_after ON notification_queue
      WHEN NEW.deliver_after GLOB 'retry:*'
      BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER no_release BEFORE UPDATE OF created_at ON push_subscriptions
      WHEN OLD.created_at GLOB '*#posting:*'
      BEGIN SELECT RAISE(ABORT, 'release unavailable'); END`);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("failed");
    expect(queue()[0]?.created_at).toContain(`rejected:${guard()}`);
    sqlite.exec("DROP TRIGGER no_release; DROP TRIGGER ignore_retry");
    expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("sent");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(guard()).toBe(stamp);
  });

  it("binds a 503 receipt to its row and claim through a later unknown POST", async () => {
    failRetry();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("failed");
    sqlite.exec(`DROP TRIGGER fail_retry;
      INSERT INTO notification_queue
        SELECT 'copy', user_id, kind, title, body, target_path, 'copy', deliver_after,
          NULL, created_at FROM notification_queue`);
    fetchMock.mockImplementationOnce(async () => {
      sqlite.exec(`CREATE TRIGGER no_result BEFORE UPDATE ON notification_queue
        BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`);
      throw new Error("lost POST response");
    });
    await deliverDueNotifications(env, owner, later).catch(() => null);
    sqlite.exec("DROP TRIGGER no_result");
    expect(queue()[0]?.deliver_after).toMatch(/^sending:/);
    expect(queue()[1]?.deliver_after).not.toBe(queue()[0]?.deliver_after);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("recognizes an applied retry after response loss", async () => {
    afterQueueWrite
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error("lost retry response"));
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("failed");
    expect(queue()[0]?.deliver_after).toBe(`retry:${new Date(later).toISOString()}`);
    expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("sent");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("subscription expiry", () => {
  it("retires Web Push 410 and ends the queue without a retry", async () => {
    await configureWebPush();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(web.endpoint, { status: 410 }));
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("noop");
    expect(info).toHaveBeenCalledWith("notification_subscriptions_expired", { expired: 1 });
    expect(sqlite.prepare("SELECT id FROM push_subscriptions").all()).toHaveLength(0);
    expect(queue()).toMatchObject([{ deliver_after: "expired", sent_at: null }]);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    await dispatchOwnerNotification(env, owner, { ...event, dedupe_key: "case:1:3" }, end);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retains Web Push 503 and retries only after backoff despite preference changes", async () => {
    await configureWebPush();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("failed");
    await request("preferences", "PUT", prefs);
    await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
    expect(queue()).toMatchObject([
      { deliver_after: expect.stringMatching(/^retry:/), sent_at: null },
    ]);
    expect((await deliverDueNotifications(env, owner, now + 299_999)).status).toBe("empty");
    expect((await deliverDueNotifications(env, owner, now + 300_000)).status).toBe("sent");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("removes only the expired subscription when a second device is temporarily unavailable", async () => {
    await configureWebPush();
    const second = "https://push.example.invalid/second";
    sqlite
      .prepare(`INSERT INTO push_subscriptions (id,user_id,channel,endpoint,p256dh,auth,created_at)
      SELECT 'second',user_id,channel,?,p256dh,auth,created_at FROM push_subscriptions`)
      .run(second);
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockImplementation(
      async (url) => new Response(null, { status: url === second ? 503 : 410 }),
    );
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("failed");
    fetchMock.mockResolvedValue(new Response(null, { status: 201 }));
    expect((await deliverDueNotifications(env, owner, now + 300_000)).status).toBe("sent");
    const urls = fetchMock.mock.calls.map(([url]) => url);
    expect(urls.filter((url) => url === web.endpoint)).toHaveLength(1);
    expect(urls.filter((url) => url === second)).toHaveLength(2);
  });

  it("requires explicit FCM UNREGISTERED before retiring a token on 404", async () => {
    configureFcm();
    await subscribe(fcm);
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const auth = () => Response.json({ access_token: "dummy" });
    fetchMock
      .mockResolvedValueOnce(auth())
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect((await dispatchOwnerNotification(env, owner, event, now)).status).toBe("failed");
    expect(sqlite.prepare("SELECT id FROM push_subscriptions").all()).toHaveLength(1);
    const details = [
      { "@type": "test/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" },
    ];
    fetchMock
      .mockResolvedValueOnce(auth())
      .mockResolvedValueOnce(Response.json({ error: { details } }, { status: 404 }));
    expect((await deliverDueNotifications(env, owner, now + 300_000)).status).toBe("noop");
    expect(sqlite.prepare("SELECT id FROM push_subscriptions").all()).toHaveLength(0);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe("pending subscription retirement", () => {
  const second = "https://push.example.invalid/second";
  const later = now + 300_000;
  const another = { ...event, dedupe_key: "case:1:3" };

  function failDelete() {
    sqlite.exec(`CREATE TRIGGER fail_delete BEFORE DELETE ON push_subscriptions
      BEGIN SELECT RAISE(ABORT, 'delete unavailable'); END`);
  }

  function addSecond() {
    sqlite
      .prepare(`INSERT INTO push_subscriptions (id,user_id,channel,endpoint,p256dh,auth,created_at)
      SELECT 'second',user_id,channel,?,p256dh,auth,created_at FROM push_subscriptions`)
      .run(second);
  }

  function failRetryMove(mode: "exception" | "ignored" | "committed") {
    if (mode === "committed") {
      afterQueueWrite
        .mockImplementationOnce(async () => {})
        .mockRejectedValueOnce(new Error("lost retry response"));
    } else {
      sqlite.exec(`CREATE TRIGGER fail_retry BEFORE UPDATE OF deliver_after ON notification_queue
        WHEN NEW.deliver_after GLOB 'retry:*'
        BEGIN SELECT RAISE(${mode === "ignored" ? "IGNORE" : "ABORT, 'retry unavailable'"}); END`);
    }
  }

  function mixedRetryFailure(mode: "exception" | "ignored" | "committed") {
    addSecond();
    fetchMock.mockImplementation(
      async (url) => new Response(null, { status: url === second ? 503 : 410 }),
    );
    failRetryMove(mode);
  }

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    await configureWebPush();
  });

  const third = "https://push.example.invalid/third";

  function loseDeleteResponse(thirdOutcome?: "unknown" | "accepted") {
    addSecond();
    afterSubscriptionDelete.mockRejectedValue(new Error("lost DELETE response"));
    fetchMock.mockImplementation(async (url) => {
      if (url === third && thirdOutcome) {
        if (thirdOutcome === "unknown") throw new Error("lost POST response");
        return new Response(null, { status: 201 });
      }
      return new Response(null, { status: url === second ? 503 : 410 });
    });
  }

  function copySecond(id: string, endpoint: string) {
    sqlite
      .prepare(`INSERT INTO push_subscriptions (id,user_id,channel,endpoint,p256dh,auth,created_at)
        SELECT ?,user_id,channel,?,p256dh,auth,created_at FROM push_subscriptions WHERE id = 'second'`)
      .run(id, endpoint);
  }

  it("retries only the 503 device after a lost DELETE response and confirmed absence", async () => {
    loseDeleteResponse();
    const first = await dispatchOwnerNotification(env, owner, event, now);
    const [row] = queue();
    expect(afterSubscriptionDelete).toHaveBeenCalledTimes(1);
    expect(afterRetirementRead).toHaveBeenCalledExactlyOnceWith(null);
    expect(sqlite.prepare("SELECT endpoint FROM push_subscriptions").all()).toEqual([
      { endpoint: second },
    ]);
    expect(fetchMock.mock.calls.map(([url]) => url).sort()).toEqual([web.endpoint, second]);
    fetchMock.mockResolvedValue(new Response(null, { status: 201 }));
    expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await deliverDueNotifications(env, owner, later + 1)).toMatchObject({
      status: "sent",
      sent: 1,
    });
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock.mock.calls.slice(2).map(([url]) => url)).toEqual([second]);
    expect(row?.deliver_after).toBe(`retry:${new Date(later).toISOString()}`);
    expect(first).toEqual({ status: "failed", sent: 0, skipped: 0, failed: 1, expiryObserved: 1 });
  });

  it("holds a 503 when one lost DELETE response cannot be verified despite another absence", async () => {
    loseDeleteResponse();
    copySecond("third", third);
    afterRetirementRead.mockRejectedValueOnce(new Error("read unavailable"));
    const first = await dispatchOwnerNotification(env, owner, event, now);
    expect(afterSubscriptionDelete).toHaveBeenCalledTimes(2);
    expect(afterRetirementRead).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledWith("notification_expiry_record_failed");
    expect(queue()).toMatchObject([{ deliver_after: "unknown", sent_at: null }]);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(first).toMatchObject({ status: "unknown", expiryObserved: 2, retirementPending: 1 });
  });

  it("holds a 503 when the old id and endpoint match different rows after DELETE", async () => {
    sqlite.exec("UPDATE push_subscriptions SET id = 'first'");
    loseDeleteResponse();
    afterSubscriptionDelete.mockImplementationOnce(async () => {
      copySecond("first", third);
      copySecond("replacement", web.endpoint);
      throw new Error("lost DELETE response");
    });
    const first = await dispatchOwnerNotification(env, owner, event, now);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(first).toMatchObject({ status: "unknown", expiryObserved: 1, retirementPending: 1 });
  });

  it.each(["unknown", "accepted"] as const)(
    "does not replay a 503 after confirmed absence when another POST is %s",
    async (outcome) => {
      loseDeleteResponse(outcome);
      copySecond("third", third);
      const first = await dispatchOwnerNotification(env, owner, event, now);
      expect(afterRetirementRead).toHaveBeenCalledExactlyOnceWith(null);
      expect(first.status).toBe(outcome === "accepted" ? "sent" : "unknown");
      expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(first).toMatchObject({ expiryObserved: 1, failed: 1 });
      expect(first).not.toHaveProperty("retirementPending");
      expect(first).not.toHaveProperty("expired");
    },
  );

  it.each(["exception", "ignored", "committed"] as const)(
    "recovers only the 503 device after a deleted 410 and a lost retry move (%s)",
    async (mode) => {
      mixedRetryFailure(mode);
      const first = await dispatchOwnerNotification(env, owner, event, now).catch(() => null);
      const [row] = queue();
      const due = new Date(later).toISOString();
      expect(sqlite.prepare("SELECT endpoint FROM push_subscriptions").all()).toEqual([
        { endpoint: second },
      ]);
      expect(fetchMock.mock.calls.map(([url]) => url).sort()).toEqual([web.endpoint, second]);
      sqlite.exec("DROP TRIGGER IF EXISTS fail_retry");
      fetchMock.mockResolvedValue(new Response(null, { status: 201 }));
      expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
      await request("preferences", "PUT", prefs);
      expect((await deliverDueNotifications(env, owner, later)).status).toBe("quiet");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
      expect((await deliverDueNotifications(env, owner, later + 1)).status).toBe("sent");
      expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
      expect(fetchMock.mock.calls.slice(2).map(([url]) => url)).toEqual([second]);
      expect(queue()).toMatchObject([
        { id: row?.id, dedupe_key: event.dedupe_key, sent_at: new Date(later + 1).toISOString() },
      ]);
      expect(first).toMatchObject({ status: "failed", failed: 1, expiryObserved: 1, expired: 1 });
      if (mode === "committed") {
        expect(row).toMatchObject({ deliver_after: `retry:${due}`, created_at: stamp });
      } else {
        expect(row?.deliver_after).toMatch(/^sending:/);
        expect(JSON.parse(String(row?.created_at).slice(stamp.length + 1)).recovery).toEqual({
          owner: [row?.id, row?.deliver_after],
          outcome: "rejected",
          due,
        });
      }
    },
  );

  async function expireWebPushAndFailFirstAuthorization() {
    configureFcm();
    await subscribe(fcm);
    let authorizations = 0;
    fetchMock.mockImplementation(async (url) => {
      if (url === web.endpoint) return new Response(null, { status: 410 });
      if (url === env.FCM_TOKEN_URI) {
        return ++authorizations === 1
          ? new Response(null, { status: 503 })
          : Response.json({ access_token: "dummy-access" });
      }
      return Response.json({ name: "dummy" });
    });
  }

  it("holds an unsent FCM device when the 410 retirement is unconfirmed", async () => {
    await expireWebPushAndFailFirstAuthorization();
    afterSubscriptionDelete.mockRejectedValueOnce(new Error("lost DELETE response"));
    afterRetirementRead.mockRejectedValueOnce(new Error("read unavailable"));
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "unknown",
      expiryObserved: 1,
      retirementPending: 1,
    });
    expect(queue()).toMatchObject([{ deliver_after: "unknown", created_at: stamp, sent_at: null }]);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["exception", "ignored", "committed"] as const)(
    "recovers only the unsent FCM device after a deleted 410 and a lost retry move (%s)",
    async (mode) => {
      await expireWebPushAndFailFirstAuthorization();
      failRetryMove(mode);

      const first = await dispatchOwnerNotification(env, owner, event, now);
      expect(first).toEqual({
        status: "failed",
        sent: 0,
        skipped: 0,
        failed: 1,
        expiryObserved: 1,
        expired: 1,
      });
      expect(sqlite.prepare("SELECT endpoint FROM push_subscriptions").all()).toEqual([
        { endpoint: fcm.endpoint },
      ]);
      expect(fetchMock.mock.calls.map(([url]) => url).sort()).toEqual([
        env.FCM_TOKEN_URI,
        web.endpoint,
      ]);
      const [row] = queue();
      const due = new Date(later).toISOString();
      expect(row?.sent_at).toBeNull();
      if (mode === "committed") {
        expect(afterQueueWrite).toHaveBeenCalledTimes(2);
        expect(row).toMatchObject({ deliver_after: `retry:${due}`, created_at: stamp });
      } else {
        expect(row?.deliver_after).toMatch(/^sending:/);
        expect(JSON.parse(String(row?.created_at).slice(stamp.length + 1)).recovery).toEqual({
          owner: [row?.id, row?.deliver_after],
          outcome: "preparation_failed",
          due,
        });
      }

      sqlite.exec("DROP TRIGGER IF EXISTS fail_retry");
      expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
      await request("preferences", "PUT", prefs);
      expect((await deliverDueNotifications(env, owner, later)).status).toBe("quiet");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await request("preferences", "PUT", { ...prefs, quiet_hours_enabled: false });
      expect(await deliverDueNotifications(env, owner, later + 1)).toMatchObject({
        status: "sent",
        notifications: 1,
        sent: 1,
      });
      expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
      expect(fetchMock.mock.calls.slice(2).map(([url]) => url)).toEqual([
        env.FCM_TOKEN_URI,
        "https://fcm.example.invalid/v1/projects/test-project/messages:send",
      ]);
      expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1].body)).message.token).toBe(
        fcm.endpoint,
      );
      expect(queue()).toMatchObject([
        { id: row?.id, dedupe_key: event.dedupe_key, sent_at: new Date(later + 1).toISOString() },
      ]);
    },
  );

  const currentToken = "refreshed-registration";

  async function expireWebPushAndRotateFcmToken() {
    configureFcm();
    await subscribe(fcm);
    fetchMock.mockImplementation(async (url) => {
      if (url === web.endpoint) return new Response(null, { status: 410 });
      if (url === env.FCM_TOKEN_URI) {
        // Authorization runs between the subscription read and reserve in either device order.
        sqlite
          .prepare("UPDATE push_subscriptions SET endpoint = ? WHERE endpoint = ?")
          .run(currentToken, fcm.endpoint);
        return Response.json({ access_token: "dummy-access" });
      }
      return Response.json({ name: "dummy" });
    });
  }

  it.each(["exception", "ignored", "committed"] as const)(
    "recovers only the current FCM token after a deleted 410, failed reservation and lost retry move (%s)",
    async (mode) => {
      await expireWebPushAndRotateFcmToken();
      failRetryMove(mode);
      let original: ReturnType<typeof queue>[number] | undefined;
      afterSubscriptionDelete.mockImplementationOnce(async () => {
        [original] = queue();
      });

      const first = await dispatchOwnerNotification(env, owner, event, now);
      expect(first).toEqual({
        status: "failed",
        sent: 0,
        skipped: 0,
        failed: 1,
        expiryObserved: 1,
        expired: 1,
      });
      expect(sqlite.prepare("SELECT endpoint FROM push_subscriptions").all()).toEqual([
        { endpoint: currentToken },
      ]);
      expect(fetchMock.mock.calls.map(([url]) => url).sort()).toEqual([
        env.FCM_TOKEN_URI,
        web.endpoint,
      ]);
      const due = new Date(later).toISOString();
      const [row] = queue();
      expect(original?.deliver_after).toMatch(/^sending:/);
      expect(row).toMatchObject({ id: original?.id, sent_at: null });
      if (mode === "committed") {
        expect(afterQueueWrite).toHaveBeenCalledTimes(2);
        expect(row).toMatchObject({ deliver_after: `retry:${due}`, created_at: stamp });
      } else {
        expect(row?.deliver_after).toBe(original?.deliver_after);
        expect(JSON.parse(String(row?.created_at).slice(stamp.length + 1)).recovery).toEqual({
          owner: [original?.id, original?.deliver_after],
          outcome: "reservation_failed",
          due,
        });
      }

      sqlite.exec("DROP TRIGGER IF EXISTS fail_retry");
      expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(await deliverDueNotifications(env, owner, later + 1)).toMatchObject({
        status: "sent",
        notifications: 1,
        sent: 1,
      });
      expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
      expect(fetchMock.mock.calls.slice(2).map(([url]) => url)).toEqual([
        env.FCM_TOKEN_URI,
        "https://fcm.example.invalid/v1/projects/test-project/messages:send",
      ]);
      expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1].body)).message.token).toBe(
        currentToken,
      );
      expect(queue()).toMatchObject([
        {
          id: original?.id,
          dedupe_key: event.dedupe_key,
          sent_at: new Date(later + 1).toISOString(),
        },
      ]);
    },
  );

  it("holds a failed FCM reservation when the 410 retirement is unconfirmed", async () => {
    await expireWebPushAndRotateFcmToken();
    afterSubscriptionDelete.mockRejectedValueOnce(new Error("lost DELETE response"));
    afterRetirementRead.mockRejectedValueOnce(new Error("read unavailable"));
    expect(await dispatchOwnerNotification(env, owner, event, now)).toEqual({
      status: "unknown",
      sent: 0,
      skipped: 0,
      failed: 2,
      expiryObserved: 1,
      retirementPending: 1,
    });
    expect(queue()).toMatchObject([{ deliver_after: "unknown", created_at: stamp, sent_at: null }]);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock.mock.calls.map(([url]) => url).sort()).toEqual([
      env.FCM_TOKEN_URI,
      web.endpoint,
    ]);
  });

  function expectDeferredRetry(
    mode: "exception" | "ignored" | "committed",
    original: ReturnType<typeof queue>[number] | undefined,
  ) {
    const due = new Date(later).toISOString();
    const [row] = queue();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([web.endpoint]);
    expect(original?.deliver_after).toMatch(/^sending:/);
    expect(row).toMatchObject({ id: original?.id, sent_at: null });
    if (mode === "committed") {
      expect(afterQueueWrite).toHaveBeenCalledTimes(2);
      expect(row).toMatchObject({ deliver_after: `retry:${due}`, created_at: stamp });
    } else {
      expect(row?.deliver_after).toBe(original?.deliver_after);
      expect(JSON.parse(String(row?.created_at).slice(stamp.length + 1)).recovery).toEqual({
        owner: [original?.id, original?.deliver_after],
        outcome: "deferred",
        due,
      });
    }
  }

  async function expectDeferredDelivery(endpoint: string) {
    const [row] = queue();
    sqlite.exec("DROP TRIGGER IF EXISTS fail_retry");
    expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await deliverDueNotifications(env, owner, later + 1)).toMatchObject({
      status: "sent",
      notifications: 1,
      sent: 1,
    });
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([web.endpoint, endpoint]);
    expect(queue()).toMatchObject([
      { id: row?.id, dedupe_key: event.dedupe_key, sent_at: new Date(later + 1).toISOString() },
    ]);
  }

  it.each(["exception", "ignored", "committed"] as const)(
    "recovers only the refreshed web push registration after a 410 and a lost retry move (%s)",
    async (mode) => {
      const auth = randomBytes(16).toString("base64url");
      const p256dh = createECDH("prime256v1").generateKeys().toString("base64url");
      let receipt: unknown;
      fetchMock.mockImplementationOnce(async () => {
        receipt = await (await subscribe({ ...web, p256dh, auth })).json();
        return new Response(null, { status: 410 });
      });
      failRetryMove(mode);
      let original: ReturnType<typeof queue>[number] | undefined;
      afterRetirementRead.mockImplementationOnce(async () => {
        [original] = queue();
      });

      const first = await dispatchOwnerNotification(env, owner, event, now);
      expect(first).toEqual({
        status: "failed",
        sent: 0,
        skipped: 0,
        failed: 1,
        expiryObserved: 1,
        refreshed: 1,
      });
      expect(receipt).toMatchObject({ created_at: stamp, last_used_at: null });
      expect(sqlite.prepare("SELECT p256dh, auth FROM push_subscriptions").all()).toEqual([
        { p256dh, auth },
      ]);
      expectDeferredRetry(mode, original);
      await expectDeferredDelivery(web.endpoint);
    },
  );

  function expireWebPushWithBlockedSecond() {
    addSecond();
    const sub = sqlite.prepare("SELECT * FROM push_subscriptions WHERE id = 'second'").get();
    if (typeof sub?.created_at !== "string") throw new Error("Missing second subscription");
    const created = sub.created_at;
    const generation = createHash("sha256")
      .update(JSON.stringify([sub.user_id, sub.id, sub.endpoint, sub.p256dh, sub.auth]))
      .digest("base64");
    const posting = `${created}#posting:${generation}:${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const change = sqlite.prepare(
      "UPDATE push_subscriptions SET created_at = ? WHERE id = 'second' AND created_at = ?",
    );
    expect(change.run(posting, created).changes).toBe(1);
    fetchMock.mockImplementation(
      async (url) => new Response(null, { status: url === web.endpoint ? 410 : 201 }),
    );
    // Only the other owner can release its exact reservation.
    return () => expect(change.run(created, posting).changes).toBe(1);
  }

  it.each(["exception", "ignored", "committed"] as const)(
    "recovers only the blocked device after a deleted 410 and a lost retry move (%s)",
    async (mode) => {
      const releaseSecond = expireWebPushWithBlockedSecond();
      failRetryMove(mode);
      let original: ReturnType<typeof queue>[number] | undefined;
      afterSubscriptionDelete.mockImplementationOnce(async () => {
        [original] = queue();
      });

      const first = await dispatchOwnerNotification(env, owner, event, now);
      expect(first).toEqual({
        status: "failed",
        sent: 0,
        skipped: 0,
        failed: 1,
        expiryObserved: 1,
        expired: 1,
        blocked: 1,
      });
      expectDeferredRetry(mode, original);
      releaseSecond();
      await expectDeferredDelivery(second);
    },
  );

  it("keeps another owner's reservation intact when deferred recovery becomes due", async () => {
    const releaseSecond = expireWebPushWithBlockedSecond();
    failRetryMove("ignored");
    await dispatchOwnerNotification(env, owner, event, now);
    sqlite.exec("DROP TRIGGER fail_retry");
    expect(await deliverDueNotifications(env, owner, later)).toMatchObject({
      status: "failed",
      blocked: 1,
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([web.endpoint]);
    releaseSecond();
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("sent");
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([web.endpoint, second]);
  });

  it("holds a blocked device when the 410 retirement is unconfirmed", async () => {
    const releaseSecond = expireWebPushWithBlockedSecond();
    afterSubscriptionDelete.mockRejectedValueOnce(new Error("lost DELETE response"));
    afterRetirementRead.mockRejectedValueOnce(new Error("read unavailable"));
    expect(await dispatchOwnerNotification(env, owner, event, now)).toEqual({
      status: "unknown",
      sent: 0,
      skipped: 0,
      failed: 2,
      expiryObserved: 1,
      retirementPending: 1,
      blocked: 1,
    });
    expect(queue()).toMatchObject([{ deliver_after: "unknown", created_at: stamp, sent_at: null }]);
    releaseSecond();
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([web.endpoint]);
  });

  it("recovers a thrown reservation update after a deleted 410 and an ignored retry move", async () => {
    addSecond();
    sqlite.exec(`CREATE TRIGGER fail_reserve BEFORE UPDATE OF created_at ON push_subscriptions
      WHEN OLD.id = 'second' AND NEW.created_at GLOB '*#posting:*'
      BEGIN SELECT RAISE(ABORT, 'reservation unavailable'); END`);
    fetchMock.mockImplementation(
      async (url) => new Response(null, { status: url === web.endpoint ? 410 : 201 }),
    );
    failRetryMove("ignored");
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "failed",
      failed: 1,
      expired: 1,
    });
    sqlite.exec("DROP TRIGGER fail_retry; DROP TRIGGER fail_reserve");
    expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([web.endpoint]);
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("sent");
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([web.endpoint, second]);
  });

  it("recovers a 503 after a lost retry move while the 410 guard still requires DELETE", async () => {
    failDelete();
    mixedRetryFailure("ignored");
    const first = await dispatchOwnerNotification(env, owner, event, now);
    sqlite.exec("DROP TRIGGER fail_retry");
    fetchMock.mockResolvedValue(new Response(null, { status: 201 }));
    expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
    expect(await deliverDueNotifications(env, owner, later)).toMatchObject({
      status: "sent",
      sent: 1,
      retirementPending: 1,
    });
    expect(fetchMock.mock.calls.slice(2).map(([url]) => url)).toEqual([second]);
    expect(first).toMatchObject({ status: "failed", expiryObserved: 1, retirementPending: 1 });
  });

  it("recovers a 503 alongside refreshed keys after a lost retry move", async () => {
    mixedRetryFailure("ignored");
    const auth = randomBytes(16).toString("base64url");
    fetchMock.mockImplementation(async (url) => {
      if (url === second) return new Response(null, { status: 503 });
      sqlite.prepare("UPDATE push_subscriptions SET auth = ? WHERE endpoint = ?").run(auth, url);
      return new Response(null, { status: 410 });
    });
    const first = await dispatchOwnerNotification(env, owner, event, now);
    sqlite.exec("DROP TRIGGER fail_retry");
    fetchMock.mockResolvedValue(new Response(null, { status: 201 }));
    expect((await deliverDueNotifications(env, owner, later - 1)).status).toBe("empty");
    expect(await deliverDueNotifications(env, owner, later)).toMatchObject({
      status: "sent",
      sent: 2,
    });
    expect(
      fetchMock.mock.calls
        .slice(2)
        .map(([url]) => url)
        .sort(),
    ).toEqual([web.endpoint, second]);
    expect(
      sqlite.prepare("SELECT auth FROM push_subscriptions WHERE endpoint = ?").get(web.endpoint),
    ).toEqual({ auth });
    expect(first).toMatchObject({ status: "failed", expiryObserved: 1, refreshed: 1 });
  });

  it("holds a mixed rejection as unknown without proof of the 410 retirement", async () => {
    failDelete();
    mixedRetryFailure("ignored");
    sqlite.exec(`CREATE TRIGGER fail_retirement BEFORE UPDATE OF created_at ON push_subscriptions
      WHEN NEW.created_at GLOB '*#retiring:*'
      BEGIN SELECT RAISE(ABORT, 'retirement unavailable'); END`);
    const first = await dispatchOwnerNotification(env, owner, event, now);
    sqlite.exec("DROP TRIGGER fail_retry; DROP TRIGGER fail_retirement; DROP TRIGGER fail_delete");
    expect(queue()).toMatchObject([{ deliver_after: "unknown", sent_at: null }]);
    expect(first).toMatchObject({ status: "unknown", expiryObserved: 1, retirementPending: 1 });
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      sqlite
        .prepare("SELECT created_at FROM push_subscriptions WHERE endpoint = ?")
        .get(web.endpoint),
    ).toMatchObject({ created_at: expect.stringContaining("#posting:") });
  });

  it("retries DELETE before a drain or another event can reuse a 410 destination", async () => {
    failDelete();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 410 }));
    const first = await dispatchOwnerNotification(env, owner, event, now);
    expect(first).toMatchObject({ status: "failed", expiryObserved: 1, retirementPending: 1 });
    expect(first).not.toHaveProperty("expired");
    expect(console.warn).toHaveBeenCalledWith("notification_expiry_delete_failed");
    expect(queue()[0]?.deliver_after).toMatch(/^retry:/);
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("failed");
    expect(await dispatchOwnerNotification(env, owner, another, later + 1)).toMatchObject({
      status: "failed",
      retirementPending: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sqlite.prepare("SELECT id FROM push_subscriptions").all()).toHaveLength(1);
    sqlite.exec("DROP TRIGGER fail_delete");
    expect(await deliverDueNotifications(env, owner, end)).toMatchObject({ expired: 1 });
    expect(sqlite.prepare("SELECT id FROM push_subscriptions").all()).toHaveLength(0);
    expect(queue().map((row) => row.deliver_after)).toEqual(["expired", "expired"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries the 503 device while a 410 DELETE still fails", async () => {
    addSecond();
    failDelete();
    fetchMock.mockImplementation(
      async (url) => new Response(null, { status: url === second ? 503 : 410 }),
    );
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "failed",
      failed: 2,
      expiryObserved: 1,
      retirementPending: 1,
    });
    fetchMock.mockResolvedValue(new Response(null, { status: 201 }));
    expect(await deliverDueNotifications(env, owner, later)).toMatchObject({
      status: "sent",
      sent: 1,
      retirementPending: 1,
    });
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    const urls = fetchMock.mock.calls.map(([url]) => url);
    expect(urls.filter((url) => url === web.endpoint)).toHaveLength(1);
    expect(urls.filter((url) => url === second)).toHaveLength(2);
  });

  it("preserves refreshed keys and retries an explicitly rejected notification", async () => {
    const auth = randomBytes(16).toString("base64url");
    const p256dh = createECDH("prime256v1").generateKeys().toString("base64url");
    let receipt: unknown;
    fetchMock.mockImplementationOnce(async () => {
      receipt = await (await subscribe({ ...web, p256dh, auth })).json();
      return new Response(null, { status: 410 });
    });
    const first = await dispatchOwnerNotification(env, owner, event, now);
    expect(receipt).toMatchObject({ created_at: stamp, last_used_at: null });
    expect(first).toMatchObject({ status: "failed", expiryObserved: 1, refreshed: 1 });
    expect(first).not.toHaveProperty("expired");
    expect(console.warn).not.toHaveBeenCalledWith("notification_expiry_delete_failed");
    expect(sqlite.prepare("SELECT p256dh, auth FROM push_subscriptions").get()).toEqual({
      p256dh,
      auth,
    });
    expect(queue()[0]?.deliver_after).toMatch(/^retry:/);
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("sent");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not replay a partial acceptance after a key refresh", async () => {
    addSecond();
    fetchMock.mockImplementation(async (url) => {
      if (url === second) return new Response(null, { status: 201 });
      sqlite
        .prepare("UPDATE push_subscriptions SET auth = ? WHERE endpoint = ?")
        .run(randomBytes(16).toString("base64url"), web.endpoint);
      return new Response(null, { status: 410 });
    });
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "sent",
      sent: 1,
      refreshed: 1,
    });
    expect(queue()).toMatchObject([{ sent_at: stamp }]);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a zero-change DELETE with unchanged keys pending", async () => {
    sqlite.exec(`CREATE TRIGGER ignore_delete BEFORE DELETE ON push_subscriptions
      BEGIN SELECT RAISE(IGNORE); END`);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 410 }));
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "failed",
      retirementPending: 1,
    });
    expect(console.warn).not.toHaveBeenCalledWith("notification_expiry_delete_failed");
    expect((await request("test", "POST")).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    sqlite.exec("DROP TRIGGER ignore_delete");
    expect(await deliverDueNotifications(env, owner, later)).toMatchObject({ expired: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("holds FCM UNREGISTERED through a failed DELETE without repeating OAuth", async () => {
    sqlite.exec("DELETE FROM push_subscriptions");
    configureFcm();
    await subscribe(fcm);
    failDelete();
    const details = [
      { "@type": "test/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" },
    ];
    fetchMock
      .mockResolvedValueOnce(Response.json({ access_token: "dummy" }))
      .mockResolvedValueOnce(Response.json({ error: { details } }, { status: 404 }));
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "failed",
      retirementPending: 1,
      expiryObserved: 1,
    });
    expect((await deliverDueNotifications(env, owner, later)).status).toBe("failed");
    sqlite.exec("DROP TRIGGER fail_delete");
    expect(await deliverDueNotifications(env, owner, end)).toMatchObject({ expired: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retains both guards if all writes fail after 410", async () => {
    fetchMock.mockImplementationOnce(async () => {
      failDelete();
      sqlite.exec(`CREATE TRIGGER fail_guard BEFORE UPDATE ON push_subscriptions
        BEGIN SELECT RAISE(ABORT, 'writes unavailable'); END;
        CREATE TRIGGER fail_queue BEFORE UPDATE ON notification_queue
        BEGIN SELECT RAISE(ABORT, 'writes unavailable'); END`);
      return new Response(null, { status: 410 });
    });
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "record_failed",
      expiryObserved: 1,
      retirementPending: 1,
    });
    sqlite.exec("DROP TRIGGER fail_guard; DROP TRIGGER fail_delete; DROP TRIGGER fail_queue");
    expect(queue()[0]?.deliver_after).toMatch(/^sending:/);
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("empty");
    expect(await dispatchOwnerNotification(env, owner, another, end)).toMatchObject({
      status: "failed",
      blocked: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps an unresolved guard through an outage and allows a new generation", async () => {
    fetchMock.mockImplementationOnce(async () => {
      failDelete();
      sqlite.exec(`CREATE TRIGGER fail_guard BEFORE UPDATE ON push_subscriptions
        BEGIN SELECT RAISE(ABORT, 'writes unavailable'); END`);
      return new Response(null, { status: 410 });
    });
    expect(await dispatchOwnerNotification(env, owner, event, now)).toMatchObject({
      status: "failed",
      retirementPending: 1,
    });
    sqlite.exec("DROP TRIGGER fail_guard; DROP TRIGGER fail_delete");
    expect(await dispatchOwnerNotification(env, owner, another, now + 1)).toMatchObject({
      status: "failed",
      blocked: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await configureWebPush();
    expect(await deliverDueNotifications(env, owner, end)).toMatchObject({
      status: "sent",
      notifications: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
