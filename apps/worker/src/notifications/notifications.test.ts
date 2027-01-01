import {
  createDecipheriv,
  createECDH,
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
const event: OwnerNotification = {
  state: "awaiting_action",
  waiting_on: "self",
  title: "承認待ち",
  body: "確認してください",
  target_path: "/cases/1",
  dedupe_key: "case:1:2",
};
const fetchMock = vi.fn(
  async (_url: string, _init: RequestInit) => new Response(null, { status: 201 }),
);

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(migration);
  const db = {
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql);
      return {
        bind(...args: (string | number | null)[]) {
          return {
            async first() {
              return stmt.get(...args) ?? null;
            },
            async run() {
              return { meta: stmt.run(...args) };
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
  registerNotificationRoutes(app, { now: () => now });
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
    for (const state of [
      "working",
      "completed",
      "cancelled",
      "review",
      "manual_review",
      "failed",
    ] as const) {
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
    for (const state of ["waiting_approval", "unresumable"] as const) {
      expect(await dispatchOwnerNotification(env, owner, { ...event, state }, now)).toMatchObject({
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
      dispatchOwnerNotification(env, owner, { ...event, state: "waiting_approval" }, now);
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
      { kind: "approval_waiting", deliver_after: due, sent_at: null },
      { kind: "critical_error", deliver_after: due, sent_at: null },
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

  it("respects deliver_after and rechecks opt-out before draining", async () => {
    await subscribe(fcm);
    await request("preferences", "PUT", prefs);
    await dispatchOwnerNotification(env, owner, event, now);
    await request("preferences", "PUT", {
      ...prefs,
      quiet_hours_enabled: false,
      notify_approval_waiting: false,
    });
    expect((await deliverDueNotifications(env, owner, end - 1)).status).toBe("empty");
    expect((await deliverDueNotifications(env, owner, end)).status).toBe("disabled");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps failed pushes pending and retries only after the lease expires", async () => {
    configureFcm();
    await subscribe(fcm);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockRejectedValueOnce(new Error(fcm.endpoint));
    expect(
      (await dispatchOwnerNotification(env, owner, { ...event, state: "unresumable" }, now)).status,
    ).toBe("failed");
    expect(queue()[0]?.sent_at).toBeNull();
    expect(warn).toHaveBeenCalledWith("notification_delivery_failed", { failed: 1 });
    expect((await deliverDueNotifications(env, owner, now + 1)).status).toBe("empty");
    expect((await deliverDueNotifications(env, owner, now + 300_000)).status).toBe("sent");
  });
});
