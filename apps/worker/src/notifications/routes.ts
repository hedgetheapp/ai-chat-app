import {
  NotificationPreferencesSchema,
  PushFenceBeginSchema,
  PushFenceGuardSchema,
  PushFenceResumeSchema,
  PushFingerprintLookupInputSchema,
  PushSubscriptionInputSchema,
  PushSubscriptionResponseSchema,
} from "@ai-chat-app/shared";
import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { getPreferences, savePreferences, validTimezone } from "./preferences";
import { sendPush } from "./providers";
import {
  beginFence,
  type EndpointHash,
  fenceGuard,
  findEndpoint,
  finishFence,
  legacyWebDelete,
  observation,
  ownsClosing,
  readFence,
  resumeFence,
  sha256Hex,
} from "./subscription-fence";

const base = "/api/v1/notifications";
const subscriptionColumns = `id, channel, device_label,
  substr(created_at, 1, instr(created_at || '#', '#') - 1) AS created_at, last_used_at`;

export function registerNotificationRoutes(
  app: Hono<AppEnv>,
  {
    now = Date.now,
    hashEndpoint = sha256Hex,
  }: { now?: () => number; hashEndpoint?: EndpointHash } = {},
): void {
  app.get(`${base}/preferences`, async (c) => {
    return c.json(await getPreferences(c.env.APP_DB, c.get("appUserId"), now()));
  });

  app.put(`${base}/preferences`, async (c) => {
    const parsed = NotificationPreferencesSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "validation_error" }, 400);
    if (!validTimezone(parsed.data.timezone)) {
      return c.json({ error: "validation_error", field: "timezone" }, 400);
    }
    return c.json(await savePreferences(c.env.APP_DB, c.get("appUserId"), parsed.data, now()));
  });

  app.get(`${base}/subscriptions`, async (c) => {
    const { results } = await c.env.APP_DB.prepare(
      `SELECT ${subscriptionColumns} FROM push_subscriptions
       WHERE user_id = ? ORDER BY created_at ASC, id ASC`,
    )
      .bind(c.get("appUserId"))
      .all();
    return c.json(results.map((row) => PushSubscriptionResponseSchema.parse(row)));
  });

  // Read-only despite POST: keep the fingerprint out of URL/query logs.
  app.post(`${base}/subscriptions/lookup`, async (c) => {
    const parsed = PushFingerprintLookupInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "validation_error" }, 400);
    const db = c.env.APP_DB;
    const user = c.get("appUserId");
    const fp = parsed.data.fingerprint;
    const fence = await readFence(db, user, fp);
    const match = await findEndpoint(db, user, fp, hashEndpoint);
    // Construct from an allowlist; never serialize the candidate itself.
    return c.json(
      match.status === "matched"
        ? { status: "matched", id: match.row.id, ...observation(fence) }
        : { status: match.status, ...observation(fence) },
    );
  });

  app.post(`${base}/subscriptions/fence`, async (c) => {
    const parsed = PushFenceBeginSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "validation_error" }, 400);
    const result = await beginFence(
      c.env.APP_DB,
      c.get("appUserId"),
      parsed.data,
      now(),
      hashEndpoint,
    );
    return result ? c.json(result) : c.json({ error: "subscription_fence_conflict" }, 409);
  });

  // An explicit recovery POST, not an ordinary lookup. Only the exact
  // authenticated owner's unique closing ID can recover its existing guard.
  app.post(`${base}/subscriptions/fence/resume`, async (c) => {
    c.header("Cache-Control", "private, no-store");
    const parsed = PushFenceResumeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "validation_error" }, 400);
    const guard = PushFenceGuardSchema.safeParse(
      await resumeFence(c.env.APP_DB, c.get("appUserId"), parsed.data, hashEndpoint),
    );
    return guard.success
      ? c.json(guard.data)
      : c.json({ error: "subscription_fence_conflict" }, 409);
  });

  app.post(`${base}/subscriptions/fence/complete`, async (c) => {
    const parsed = PushFenceGuardSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "validation_error" }, 400);
    const result = await finishFence(
      c.env.APP_DB,
      c.get("appUserId"),
      parsed.data,
      now(),
      hashEndpoint,
    );
    return result ? c.json(result) : c.json({ error: "subscription_fence_conflict" }, 409);
  });

  app.post(`${base}/subscriptions`, async (c) => {
    const parsed = PushSubscriptionInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "validation_error" }, 400);
    const input = parsed.data;
    const id = crypto.randomUUID();
    const user = c.get("appUserId");
    let gate = { sql: "1", args: [] as string[] };
    if (input.channel === "web_push") {
      const fence = await readFence(c.env.APP_DB, user, await hashEndpoint(input.endpoint));
      if (fence.phase !== "ready" || fence.generation !== (input.fence_generation ?? 0))
        return c.json({ error: "subscription_fence_conflict" }, 409);
      gate = fenceGuard(user, fence);
    }
    const row = await c.env.APP_DB.prepare(
      `INSERT INTO push_subscriptions
         (id, user_id, channel, endpoint, p256dh, auth, device_label, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${gate.sql}
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh, auth = excluded.auth, device_label = excluded.device_label
       WHERE push_subscriptions.user_id = excluded.user_id
         AND push_subscriptions.channel = excluded.channel
       RETURNING ${subscriptionColumns}`,
    )
      .bind(
        id,
        user,
        input.channel,
        input.endpoint,
        input.channel === "web_push" ? input.p256dh : null,
        input.channel === "web_push" ? input.auth : null,
        input.device_label ?? null,
        new Date(now()).toISOString(),
        ...gate.args,
      )
      .first();
    if (!row) return c.json({ error: "subscription_conflict" }, 409);
    const receipt = PushSubscriptionResponseSchema.parse(row);
    return c.json(receipt, receipt.id === id ? 201 : 200);
  });

  app.delete(`${base}/subscriptions/:id`, async (c) => {
    const body = await c.req.text();
    if (body) {
      let raw: unknown;
      try {
        raw = JSON.parse(body);
      } catch {
        return c.json({ error: "validation_error" }, 400);
      }
      const parsed = PushFenceGuardSchema.safeParse(raw);
      if (!parsed.success) return c.json({ error: "validation_error" }, 400);
      const guard = parsed.data;
      const db = c.env.APP_DB;
      const user = c.get("appUserId");
      const fence = await readFence(db, user, guard.fingerprint);
      if (!ownsClosing(fence, guard)) return c.json({ error: "subscription_fence_conflict" }, 409);
      const match = await findEndpoint(db, user, guard.fingerprint, hashEndpoint);
      if (match.status === "missing") return c.json({ error: "not_found" }, 404);
      if (match.status !== "matched" || match.row.id !== c.req.param("id"))
        return c.json({ error: "subscription_fence_conflict" }, 409);
      const gate = fenceGuard(user, fence);
      const result = await db
        .prepare(
          `DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?
         AND channel = 'web_push' AND endpoint = ? AND ${gate.sql}`,
        )
        .bind(match.row.id, user, match.row.endpoint, ...gate.args)
        .run();
      if (!result.meta.changes) return c.json({ error: "not_found" }, 404);
      return c.body(null, 204);
    }
    // Old ID-only Web Push DELETEs are fenced in one transaction as well.
    // FCM has neither endpoint-fingerprint lookup nor Web Push epochs.
    const db = c.env.APP_DB;
    const user = c.get("appUserId");
    const id = c.req.param("id");
    const row = await db
      .prepare("SELECT id, channel, endpoint FROM push_subscriptions WHERE id = ? AND user_id = ?")
      .bind(id, user)
      .first<{ id: string; channel: string; endpoint: string }>();
    if (!row) return c.json({ error: "not_found" }, 404);
    if (row.channel === "web_push") {
      return (await legacyWebDelete(db, user, row, now(), hashEndpoint))
        ? c.body(null, 204)
        : c.json({ error: "subscription_fence_conflict" }, 409);
    }
    const result = await db
      .prepare("DELETE FROM push_subscriptions WHERE id = ? AND user_id = ? AND channel = 'fcm'")
      .bind(id, user)
      .run();
    if (!result.meta.changes) return c.json({ error: "not_found" }, 404);
    return c.body(null, 204);
  });

  // Explicit device check, independent of automatic case notifications.
  app.post(`${base}/test`, async (c) => {
    const delivery = await sendPush(
      c.env,
      c.get("appUserId"),
      {
        title: "テスト通知",
        body: "プッシュ通知が有効です。",
        target_path: "/",
      },
      now(),
    );
    if (!delivery) throw new Error("Missing test push result");
    const { sent, skipped, unknown, expired } = delivery;
    const failed = delivery.failed + unknown + expired;
    return c.json({ status: sent ? "sent" : failed ? "failed" : "noop", sent, skipped, failed });
  });
}
