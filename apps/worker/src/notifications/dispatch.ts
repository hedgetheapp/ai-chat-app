import type {
  JobStatus,
  NotificationKindSchema,
  NotificationPreferences,
} from "@ai-chat-app/shared";
import type { CaseRow } from "../board/cases";
import { getPreferences, quietUntil } from "./preferences";
import { type NotificationEnv, type Payload, sendPush } from "./providers";

type Kind = ReturnType<typeof NotificationKindSchema.parse>;
export type OwnerNotification = Payload & { dedupe_key: string } & (
    | ({ source: "case" } & Pick<CaseRow, "state" | "waiting_on">)
    | { source: "job"; status: JobStatus }
  );

function kindFor(event: OwnerNotification): Kind | null {
  // Mirror board/routes.jobSection, never the broader jobGroupForStatus.
  if (event.source === "job") {
    if (event.status === "waiting_approval") return "approval_waiting";
    if (event.status === "unresumable") return "critical_error";
  }
  if (event.source === "case") {
    if (event.state === "awaiting_action" && event.waiting_on === "self") return "approval_waiting";
    if (event.state === "stopped") return "critical_error";
  }
  return null;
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
      until === null ? due : `quiet:${due}`,
      new Date(now).toISOString(),
    )
    .run();
  if (!result.meta.changes) return { status: "duplicate" } as const;
  if (until !== null) return { status: "queued", deliver_after: due } as const;
  return deliverDueNotifications(env, userId, now);
}

type DueRow = Payload & { id: string; kind: Kind };

// 0039 stores queue state in deliver_after (TEXT). Plain ISO dates are due
// times, including legacy rows. Only quiet holds follow preference changes.
// A lease can expire during preparation, never after the first push starts.
// A stranded sending token means the outcome is unknown: no automatic replay.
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
  const deadline = new Date(now + 5 * 60_000).toISOString();
  const token = crypto.randomUUID();
  const lease = `lease:${deadline}:${token}`;
  // Recheck quiet holds against current preferences even if an enqueue
  // using old preferences raced the settings update. The upper bound :~
  // includes every lease UUID expiring at this exact millisecond.
  const { results } = await db
    .prepare(
      `UPDATE notification_queue SET deliver_after = ?
       WHERE user_id = ? AND sent_at IS NULL AND (
         deliver_after <= ? OR deliver_after GLOB 'quiet:*'
         OR deliver_after BETWEEN 'unsent:' AND ?
         OR deliver_after BETWEEN 'retry:' AND ?
         OR deliver_after BETWEEN 'lease:' AND ?
       )
       RETURNING id, kind, title, body, target_path`,
    )
    .bind(lease, userId, stamp, `unsent:${stamp}`, `retry:${stamp}`, `lease:${stamp}:~`)
    .all<DueRow>();
  if (!results.length) return { status: "empty" } as const;

  let claim = lease;
  async function move(rows: DueRow[], next: string, accepted = false) {
    const result = await db
      .prepare(
        `UPDATE notification_queue SET deliver_after = ?${accepted ? ", sent_at = ?" : ""}
         WHERE user_id = ? AND sent_at IS NULL AND deliver_after = ?
           AND id IN (SELECT value FROM json_each(?))`,
      )
      .bind(
        next,
        ...(accepted ? [stamp] : []),
        userId,
        claim,
        JSON.stringify(rows.map((row) => row.id)),
      )
      .run();
    return result.meta.changes === rows.length;
  }

  const active = results.filter((row) => enabled(prefs, row.kind));
  const disabled = results.filter((row) => !enabled(prefs, row.kind));
  if (disabled.length && !(await move(disabled, "disabled")))
    return { status: "claim_lost" } as const;
  const [first] = active;
  if (!first) return { status: "disabled" } as const;
  const payload =
    active.length === 1
      ? { title: first.title, body: first.body, target_path: first.target_path }
      : {
          title: "案件の通知",
          body: `案件に関する通知が${active.length}件あります。`,
          target_path: "/",
        };

  const delivery = await sendPush(env, userId, payload, now, async () => {
    const sending = `sending:${token}`;
    if (!(await move(active, sending))) return false;
    claim = sending;
    return true;
  });
  if (!delivery) return { status: "claim_lost" } as const;
  const { sent, skipped, failed, unknown, expired } = delivery;
  const counts = {
    sent,
    skipped,
    failed,
    ...(unknown && { unknown }),
    ...(expired && { expired }),
  };

  // One queue row covers all devices. Any acceptance or lost response
  // prevents replay to the batch, even if another device refused it.
  if (sent) {
    try {
      if (!(await move(active, stamp, true))) return { status: "claim_lost", ...counts } as const;
    } catch {
      // Retain the receipt if only the sent_at write failed. Even a total
      // storage outage leaves the pre-POST sending marker non-reclaimable.
      await move(active, `accepted:${stamp}`).catch(() => false);
      return { status: "record_failed", ...counts } as const;
    }
    return { status: "sent", notifications: active.length, ...counts } as const;
  }
  const status = unknown ? "unknown" : failed ? "failed" : "noop";
  let next = expired ? "expired" : "noop";
  if (unknown) next = "unknown";
  else if (failed) next = `${claim === lease ? "unsent" : "retry"}:${deadline}`;
  if (!(await move(active, next))) return { status: "claim_lost", ...counts } as const;
  return { status, ...counts } as const;
}
