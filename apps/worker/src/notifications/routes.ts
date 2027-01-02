import {
  NotificationPreferencesSchema,
  PushSubscriptionInputSchema,
  PushSubscriptionResponseSchema,
} from "@ai-chat-app/shared";
import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { getPreferences, savePreferences, validTimezone } from "./preferences";
import { sendPush } from "./providers";

const base = "/api/v1/notifications";
const subscriptionColumns = `id, channel, device_label,
  substr(created_at, 1, instr(created_at || '#', '#') - 1) AS created_at, last_used_at`;

export function registerNotificationRoutes(app: Hono<AppEnv>, { now = Date.now } = {}): void {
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

  app.post(`${base}/subscriptions`, async (c) => {
    const parsed = PushSubscriptionInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "validation_error" }, 400);
    const input = parsed.data;
    const id = crypto.randomUUID();
    const row = await c.env.APP_DB.prepare(
      `INSERT INTO push_subscriptions
         (id, user_id, channel, endpoint, p256dh, auth, device_label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh, auth = excluded.auth, device_label = excluded.device_label
       WHERE push_subscriptions.user_id = excluded.user_id
         AND push_subscriptions.channel = excluded.channel
       RETURNING ${subscriptionColumns}`,
    )
      .bind(
        id,
        c.get("appUserId"),
        input.channel,
        input.endpoint,
        input.channel === "web_push" ? input.p256dh : null,
        input.channel === "web_push" ? input.auth : null,
        input.device_label ?? null,
        new Date(now()).toISOString(),
      )
      .first();
    if (!row) return c.json({ error: "subscription_conflict" }, 409);
    const receipt = PushSubscriptionResponseSchema.parse(row);
    return c.json(receipt, receipt.id === id ? 201 : 200);
  });

  app.delete(`${base}/subscriptions/:id`, async (c) => {
    const result = await c.env.APP_DB.prepare(
      "DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?",
    )
      .bind(c.req.param("id"), c.get("appUserId"))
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
