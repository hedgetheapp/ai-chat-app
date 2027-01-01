import type { PushSubscriptionInput } from "@ai-chat-app/shared";

export type Subscription = PushSubscriptionInput & { id: string; created_at: string };

// 0039 has no subscription status column. Append a private guard to created_at
// (registration receipts return only the original ISO prefix). Bind it to this
// exact generation without copying credentials into the marker. A key refresh
// can proceed even if the old generation was in flight or awaiting deletion.
export async function subscriptionGuard(db: D1Database, userId: string, sub: Subscription) {
  const identity = [
    userId,
    sub.id,
    sub.endpoint,
    sub.channel === "web_push" ? sub.p256dh : null,
    sub.channel === "web_push" ? sub.auth : null,
  ];
  const matches = "user_id = ? AND id = ? AND endpoint = ? AND p256dh IS ? AND auth IS ?";
  const bytes = new TextEncoder().encode(JSON.stringify(identity));
  const generation = btoa(
    String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))),
  );
  const [created = sub.created_at, state] = sub.created_at.split("#");
  const retiring = `${created}#retiring:${generation}`;
  const posting = `${created}#posting:${generation}:${crypto.randomUUID()}`;
  const retryDelete = sub.created_at === retiring;

  async function change(from: string, to: string) {
    const result = await db
      .prepare(`UPDATE push_subscriptions SET created_at = ? WHERE ${matches} AND created_at = ?`)
      .bind(to, ...identity, from)
      .run();
    return result.meta.changes === 1;
  }

  async function retire() {
    const expected = retryDelete ? retiring : posting;
    try {
      const result = await db
        .prepare(`DELETE FROM push_subscriptions WHERE ${matches} AND created_at = ?`)
        .bind(...identity, expected)
        .run();
      if (result.meta.changes === 1) return "deleted";
    } catch {
      console.warn("notification_expiry_delete_failed");
    }

    // Zero changes can mean a key refresh, concurrent removal or a still
    // present destination. Only a confirmed deletion counts as expired.
    try {
      if (!retryDelete && (await change(posting, retiring))) return "pending";
      const replacement = await db
        .prepare(`SELECT 1 FROM push_subscriptions
          WHERE user_id = ? AND (id = ? OR endpoint = ?) AND NOT (${matches})`)
        .bind(userId, sub.id, sub.endpoint, ...identity)
        .first();
      if (replacement) return "refreshed";
    } catch {
      // Even if all writes fail after POST, the durable posting guard stays
      // closed. An unclassified in-flight request must not age into a resend.
      console.warn("notification_expiry_record_failed");
    }
    return "pending";
  }

  return {
    retryDelete,
    blocked: state?.startsWith(`posting:${generation}:`),
    reserve: () => change(sub.created_at, posting),
    release: () => change(posting, created),
    retire,
  };
}
