import type {
  JobStatus,
  NotificationKindSchema,
  NotificationPreferences,
} from "@ai-chat-app/shared";
import type { CaseRow } from "../board/cases";
import { getPreferenceSnapshot, getPreferences, quietUntil } from "./preferences";
import { type NotificationEnv, type Payload, sendPush } from "./providers";
import { receipts } from "./retirement";
import { isPushFenceKey } from "./subscription-fence";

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
  if (isPushFenceKey(event.dedupe_key)) throw new Error("Reserved notification key");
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

const currentPreferences = `EXISTS (
  SELECT 1 FROM notification_preferences WHERE user_id = ? AND updated_at = ?
)`;

// An earlier attempt's proof must become inert as soon as the claim changes.
// Keep it separate from per-device receipts, which may still be needed.
const ownsRecovery = `json_extract(${receipts}, '$.recovery.owner') = json_array(id, deliver_after)`;
const recoveryDue = `json_extract(${receipts}, '$.recovery.due')`;
const recoveryOutcome = `json_extract(${receipts}, '$.recovery.outcome')`;

// 0039 stores queue state in deliver_after (TEXT). Plain ISO dates are due
// times, including legacy rows. Only quiet holds follow preference changes.
// A lease can expire during preparation, never after the first push starts.
// A sending token without an exact recovery record never expires.
export async function deliverDueNotifications(
  env: NotificationEnv,
  userId: string,
  now = Date.now(),
) {
  const db = env.APP_DB;
  const stamp = new Date(now).toISOString();
  const deadline = new Date(now + 5 * 60_000).toISOString();
  const token = crypto.randomUUID();
  const lease = `lease:${deadline}:${token}`;
  let claim = lease;
  let snapshot = await getPreferenceSnapshot(db, userId, now);
  let pending: DueRow[] | undefined;

  async function move(rows: DueRow[], next: string, accepted = false) {
    // Preparation is revocable. After sending starts, only the owner can
    // record the result, even if preferences have changed in the meantime.
    const preparing = claim === lease;
    const result = await db
      .prepare(
        `UPDATE notification_queue SET deliver_after = ?${accepted ? ", sent_at = ?" : ""}
         WHERE user_id = ? AND sent_at IS NULL AND deliver_after = ?
           AND id IN (SELECT value FROM json_each(?))
           ${preparing ? `AND ${currentPreferences}` : ""}`,
      )
      .bind(
        next,
        ...(accepted ? [stamp] : []),
        userId,
        claim,
        JSON.stringify(rows.map((row) => row.id)),
        ...(preparing ? [userId, snapshot.generation] : []),
      )
      .run();
    return result.meta.changes === rows.length;
  }

  // Only a beforeSend abort can recover immediately from either claim.
  // Once a POST started, failures before another device's POST must
  // keep the sending token and the original retry deadline.
  async function recordRecovery(
    rows: DueRow[],
    sending: string,
    outcome: "unsent" | "rejected" | "preparation_failed" | "reservation_failed" | "deferred",
  ) {
    const due = outcome === "unsent" ? stamp : deadline;
    const ids = JSON.stringify(rows.map((row) => row.id));
    const owned = outcome === "unsent" ? [lease, sending] : [sending];
    const target = `user_id = ? AND sent_at IS NULL AND id IN (SELECT value FROM json_each(?))`;
    try {
      const result = await db
        .prepare(`UPDATE notification_queue
          SET created_at = substr(created_at, 1, instr(created_at || '#', '#') - 1)
            || '#' || json_set(${receipts}, '$.recovery',
              json_object('owner', json_array(id, deliver_after), 'outcome', ?, 'due', ?))
          WHERE ${target} AND deliver_after IN (SELECT value FROM json_each(?))`)
        .bind(outcome, due, userId, ids, JSON.stringify(owned))
        .run();
      if (result.meta.changes === rows.length) return "failed";
    } catch {
      // The receipt itself might have committed. Check the exact outcome.
    }
    try {
      const { results } = await db
        .prepare(`SELECT deliver_after,
            (${ownsRecovery} AND ${recoveryOutcome} = ? AND ${recoveryDue} = ?) AS recorded
          FROM notification_queue WHERE ${target}`)
        .bind(outcome, due, userId, ids)
        .all<{ deliver_after: string; recorded: number | null }>();
      if (results.length !== rows.length) return "claim_lost";
      for (const row of results) {
        // A retry move may itself have succeeded before its reply was lost.
        if (outcome !== "unsent" && row.deliver_after === `retry:${due}`) continue;
        if (!owned.includes(row.deliver_after)) return "claim_lost";
        if (!row.recorded) return "record_failed";
      }
      return "failed";
    } catch {
      return "record_failed";
    }
  }

  // A stale read can also wrongly return quiet or empty. Validate those
  // exits, and retry only while a different generation is actually present.
  async function refresh() {
    const latest = await getPreferenceSnapshot(db, userId, now);
    if (latest.generation === snapshot.generation) return false;
    snapshot = latest;
    return true;
  }

  for (;;) {
    const { prefs, generation } = snapshot;
    const until = quietUntil(prefs, now);
    if (!pending) {
      if (until !== null) {
        if (await refresh()) continue;
        return { status: "quiet", deliver_after: new Date(until).toISOString() } as const;
      }
      // Recheck even future quiet holds (an enqueue can race a save).
      // :~ includes every lease UUID expiring at this exact millisecond.
      const { results } = await db
        .prepare(
          `UPDATE notification_queue SET deliver_after = ?
           WHERE user_id = ? AND sent_at IS NULL AND (
             deliver_after <= ? OR deliver_after GLOB 'quiet:*'
             OR deliver_after BETWEEN 'unsent:' AND ?
             OR deliver_after BETWEEN 'retry:' AND ?
             OR deliver_after BETWEEN 'lease:' AND ?
             OR ((deliver_after GLOB 'sending:*' OR deliver_after GLOB 'lease:*')
               AND ${ownsRecovery}
               AND ${recoveryOutcome} IN ('unsent', 'rejected', 'preparation_failed', 'reservation_failed', 'deferred')
               AND ${recoveryDue} <= ?)
           ) AND ${currentPreferences}
           RETURNING id, kind, title, body, target_path`,
        )
        .bind(
          lease,
          userId,
          stamp,
          `unsent:${stamp}`,
          `retry:${stamp}`,
          `lease:${stamp}:~`,
          stamp,
          userId,
          generation,
        )
        .all<DueRow>();
      if (!results.length) {
        if (await refresh()) continue;
        return { status: "empty" } as const;
      }
      pending = results;
    }

    const disabled = pending.filter((row) => !enabled(prefs, row.kind));
    if (disabled.length && !(await move(disabled, "disabled"))) {
      if (await refresh()) continue;
      return { status: "claim_lost" } as const;
    }
    const active = pending.filter((row) => enabled(prefs, row.kind));
    pending = active;
    const [first] = active;
    if (!first) return { status: "disabled" } as const;
    if (until !== null) {
      const due = new Date(until).toISOString();
      if (await move(active, `quiet:${due}`))
        return { status: "quiet", deliver_after: due } as const;
      if (await refresh()) continue;
      return { status: "claim_lost" } as const;
    }
    const payload =
      active.length === 1
        ? { title: first.title, body: first.body, target_path: first.target_path }
        : {
            title: "案件の通知",
            body: `案件に関する通知が${active.length}件あります。`,
            target_path: "/",
          };

    const sending = `sending:${token}:${generation}`;
    let lostStartResponse = false;
    const delivery = await sendPush(env, userId, payload, now, {
      // One stable row can hold per-device release receipts for the batch.
      // Its delivery state alone says nothing about any particular device.
      queueId: first.id,
      async beforeSend() {
        try {
          if (!(await move(active, sending))) return false;
        } catch {
          lostStartResponse = true;
          return false;
        }
        claim = sending;
        return true;
      },
    });
    if (!delivery) {
      // A generation mismatch can be retried under the existing lease. On
      // an exception we must first account for a possibly committed move.
      if (!lostStartResponse && (await refresh())) continue;
      return { status: await recordRecovery(active, sending, "unsent") } as const;
    }
    const {
      sent,
      skipped,
      failed,
      unknown,
      expired,
      expiryObserved,
      retirementPending,
      refreshed,
      blocked,
    } = delivery;
    const counts = {
      sent,
      skipped,
      failed,
      ...(unknown && { unknown }),
      ...(expired && { expired }),
      ...(expiryObserved && { expiryObserved }),
      ...(retirementPending && { retirementPending }),
      ...(refreshed && { refreshed }),
      ...(blocked && { blocked }),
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
    // Refreshed and blocked generations received no POST in this batch.
    // Retry only once each expired generation is absent, replaced or marked for DELETE.
    const retryOutcome =
      delivery.rejected > 0
        ? "rejected"
        : delivery.unsent > 0
          ? "preparation_failed"
          : delivery.unreserved > 0
            ? "reservation_failed"
            : delivery.refreshed > 0 || delivery.blocked > 0
              ? "deferred"
              : null;
    const hold = unknown > 0 || (retryOutcome !== null && delivery.retirementUnconfirmed);
    const status = hold ? "unknown" : failed ? "failed" : "noop";
    let next = expired ? "expired" : "noop";
    if (hold) next = "unknown";
    else if (failed) next = `${claim === lease ? "unsent" : "retry"}:${deadline}`;
    const recovery = claim === sending && !hold ? retryOutcome : null;
    try {
      if (await move(active, next)) return { status, ...counts } as const;
    } catch (error) {
      // If both retirement and queue storage fail, the pre-POST guards
      // remain authoritative. Do not infer an empty destination list.
      if (!recovery) {
        if (!retirementPending) throw error;
        return { status: "record_failed", ...counts } as const;
      }
    }
    if (recovery) {
      return { status: await recordRecovery(active, sending, recovery), ...counts } as const;
    }
    if (claim === lease && (await refresh())) continue;
    return { status: "claim_lost", ...counts } as const;
  }
}
