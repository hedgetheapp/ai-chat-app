import type { PushSubscriptionInput } from "@ai-chat-app/shared";

export type Subscription = PushSubscriptionInput & { id: string; created_at: string };
export type PushOutcome = "unsent" | "accepted" | "rejected" | "unknown" | "expired";

// Only on release failure, use a private JSON suffix on the queue creation
// timestamp. It survives claim, backoff and preference changes. Keep at most
// one receipt per generation on this row, even across repeated rejections.
const receipts = `CASE WHEN instr(created_at, '#') > 0
  THEN substr(created_at, instr(created_at, '#') + 1) ELSE '{}' END`;

// 0039 has no subscription status column. Append a private guard to created_at
// (registration receipts return only the original ISO prefix). Bind it to this
// exact generation without copying credentials into the marker. A key refresh
// can proceed even if the old generation was in flight or awaiting deletion.
export async function subscriptionGuard(
  db: D1Database,
  userId: string,
  sub: Subscription,
  queueId?: string,
) {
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
  const [created = sub.created_at] = sub.created_at.split("#");
  const retiring = `${created}#retiring:${generation}`;
  const prefix = `${created}#posting:${generation}:`;
  const posting = `${prefix}${crypto.randomUUID()}:${queueId ?? ""}`;
  const receiptPath = `$."${generation}"`;
  const retryDelete = sub.created_at === retiring;

  async function change(from: string, to: string) {
    const result = await db
      .prepare(`UPDATE push_subscriptions SET created_at = ? WHERE ${matches} AND created_at = ?`)
      .bind(to, ...identity, from)
      .run();
    return result.meta.changes === 1;
  }

  async function blocked() {
    const prior = sub.created_at;
    if (!prior.startsWith(prefix)) return false;
    const separator = prior.indexOf(":", prefix.length);
    // Legacy reservations and standalone checks have no queue receipt.
    if (separator < 0 || separator === prior.length - 1) return true;
    try {
      const proof = await db
        .prepare(`SELECT 1 FROM notification_queue WHERE user_id = ? AND id = ?
          AND json_extract(${receipts}, ?) IN (?, ?, ?)`)
        .bind(
          userId,
          prior.slice(separator + 1),
          receiptPath,
          `accepted:${prior}`,
          `rejected:${prior}`,
          `unsent:${prior}`,
        )
        .first();
      // reserve() will replace exactly this marker by CAS, never a newer one.
      return !proof;
    } catch {
      console.warn("notification_subscription_receipt_read_failed");
      return true;
    }
  }

  async function release(outcome: Exclude<PushOutcome, "expired">) {
    // As before, a lost response quarantines the notification in the queue.
    // Only this invocation can release its own reservation in that case.
    try {
      if (await change(posting, created)) return;
    } catch {
      console.warn("notification_subscription_release_failed");
    }
    // Never issue a recovery receipt for an ambiguous POST or retirement.
    if (outcome === "unknown") return;
    if (queueId) {
      try {
        const result = await db
          .prepare(`UPDATE notification_queue
            SET created_at = substr(created_at, 1, instr(created_at || '#', '#') - 1)
              || '#' || json_set(${receipts}, ?, ?)
            WHERE user_id = ? AND id = ? AND EXISTS (
              SELECT 1 FROM push_subscriptions WHERE ${matches} AND created_at = ?
            )`)
          .bind(receiptPath, `${outcome}:${posting}`, userId, queueId, ...identity, posting)
          .run();
        if (result.meta.changes === 1) return;
      } catch {
        console.warn("notification_subscription_receipt_write_failed");
      }
    }
    // A standalone test or unavailable receipt store has only the owner's
    // local evidence. Retry that exact CAS while we still have it.
    await change(posting, created).catch(() =>
      console.warn("notification_subscription_release_failed"),
    );
  }

  async function reserve() {
    try {
      return await change(sub.created_at, posting);
    } catch {
      // The commit may have succeeded. No push was started by this owner.
      await release("unsent");
      return false;
    }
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
    blocked: await blocked(),
    reserve,
    release,
    retire,
  };
}
