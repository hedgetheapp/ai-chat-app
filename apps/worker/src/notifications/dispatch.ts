import type {
  JobStatus,
  NotificationKindSchema,
  NotificationPreferences,
} from "@ai-chat-app/shared";
import type { CaseRow } from "../board/cases";
import { getPreferences, quietUntil } from "./preferences";
import { type NotificationEnv, type Payload, sendPush } from "./providers";

type Kind = ReturnType<typeof NotificationKindSchema.parse>;
export type OwnerNotification = Payload & {
  state: CaseRow["state"] | JobStatus;
  waiting_on?: CaseRow["waiting_on"];
  dedupe_key: string;
};

function kindFor(event: OwnerNotification): Kind | null {
  // Use the board section / raw job status. The broader awaiting_action
  // job group also includes review and unresumable jobs.
  switch (event.state) {
    case "awaiting_action":
      if (event.waiting_on && event.waiting_on !== "self") return null;
      return "approval_waiting";
    case "waiting_approval":
      return "approval_waiting";
    case "stopped":
    case "unresumable":
      return "critical_error";
    default:
      return null;
  }
}

function enabled(prefs: NotificationPreferences, kind: Kind) {
  return kind === "approval_waiting" ? prefs.notify_approval_waiting : prefs.notify_critical_error;
}

// The key must identify a single state transition (e.g. case id + revision).
// Use the same unique constraint for immediate and deferred deliveries.
export async function dispatchOwnerNotification(
  env: NotificationEnv,
  userId: string,
  event: OwnerNotification,
  now = Date.now(),
) {
  const kind = kindFor(event);
  if (!kind) return { status: "ignored" } as const;
  const prefs = await getPreferences(env.APP_DB, userId, now);
  if (!enabled(prefs, kind)) return { status: "disabled" } as const;
  const until = quietUntil(prefs, now);
  const due = new Date(until ?? now).toISOString();
  const result = await env.APP_DB.prepare(
    `INSERT INTO notification_queue
       (id, user_id, kind, title, body, target_path, dedupe_key, deliver_after, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(dedupe_key) DO NOTHING`,
  )
    .bind(
      crypto.randomUUID(),
      userId,
      kind,
      event.title,
      event.body,
      event.target_path,
      event.dedupe_key,
      due,
      new Date(now).toISOString(),
    )
    .run();
  if (!result.meta.changes) return { status: "duplicate" } as const;
  if (until !== null) return { status: "queued", deliver_after: due } as const;
  return deliverDueNotifications(env, userId, now);
}

type DueRow = Payload & { id: string; kind: Kind };

// 0039 has no cancellation state. Keep the dedupe key, leave sent_at NULL
// and never replay skipped notifications to newly registered devices.
const neverDeliver = "9999-12-31T23:59:59.999Z";

// Scheduled entry point for one owner. Each eligible dispatch also drains the
// backlog. Claim by moving deliver_after atomically so concurrent Workers do
// not send the same batch and a crashed Worker cannot strand it forever.
export async function deliverDueNotifications(
  env: NotificationEnv,
  userId: string,
  now = Date.now(),
) {
  const db = env.APP_DB;
  const prefs = await getPreferences(db, userId, now);
  const until = quietUntil(prefs, now);
  if (until !== null)
    return { status: "quiet", deliver_after: new Date(until).toISOString() } as const;
  const stamp = new Date(now).toISOString();
  const lease = new Date(now + 5 * 60_000).toISOString();
  const { results } = await db
    .prepare(
      `UPDATE notification_queue SET deliver_after = ?
     WHERE user_id = ? AND sent_at IS NULL AND deliver_after <= ?
     RETURNING id, kind, title, body, target_path`,
    )
    .bind(lease, userId, stamp)
    .all<DueRow>();
  if (!results.length) return { status: "empty" } as const;

  async function finish(rows: DueRow[], sent: boolean) {
    await db
      .prepare(
        `UPDATE notification_queue SET sent_at = ?, deliver_after = ?
         WHERE user_id = ? AND sent_at IS NULL AND deliver_after = ?
           AND id IN (SELECT value FROM json_each(?))`,
      )
      .bind(
        sent ? stamp : null,
        sent ? stamp : neverDeliver,
        userId,
        lease,
        JSON.stringify(rows.map((row) => row.id)),
      )
      .run();
  }
  const active = results.filter((row) => enabled(prefs, row.kind));
  if (active.length !== results.length) {
    await finish(
      results.filter((row) => !enabled(prefs, row.kind)),
      false,
    );
  }
  const [first] = active;
  if (!first) return { status: "disabled" } as const;
  const payload =
    active.length === 1
      ? { title: first.title, body: first.body, target_path: first.target_path }
      : {
          title: "案件の通知",
          body: `確認が必要な案件が${active.length}件あります。`,
          target_path: "/",
        };
  const counts = await sendPush(env, userId, payload, now);
  if (!counts.sent) {
    // Only provider failures should be retried after the lease.
    if (!counts.failed) await finish(active, false);
    return { status: counts.failed ? "failed" : "noop", ...counts } as const;
  }
  // The schema tracks delivery per notification, not per device. Do not
  // replay successful deliveries if a different device rejected the push.
  await finish(active, true);
  return { status: "sent", notifications: active.length, ...counts } as const;
}
