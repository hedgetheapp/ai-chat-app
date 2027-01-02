import {
  type NotificationPreferences,
  type NotificationPreferencesResponse,
  NotificationPreferencesResponseSchema,
} from "@ai-chat-app/shared";

type PreferencesRow = {
  [K in keyof NotificationPreferencesResponse]: NotificationPreferencesResponse[K] extends boolean
    ? number
    : NotificationPreferencesResponse[K];
};

function serialize(row: PreferencesRow | null): NotificationPreferencesResponse {
  if (!row) throw new Error("Missing notification preferences");
  return NotificationPreferencesResponseSchema.parse({
    ...row,
    // 0039 has no revision column. Keep the UUID private and accept legacy ISO values.
    updated_at: row.updated_at.split("#", 1)[0],
    quiet_hours_enabled: row.quiet_hours_enabled === 1,
    notify_approval_waiting: row.notify_approval_waiting === 1,
    notify_critical_error: row.notify_critical_error === 1,
  });
}

export async function getPreferences(db: D1Database, userId: string, now: number) {
  return (await getPreferenceSnapshot(db, userId, now)).prefs;
}

export async function getPreferenceSnapshot(db: D1Database, userId: string, now: number) {
  const query = db.prepare("SELECT * FROM notification_preferences WHERE user_id = ?").bind(userId);
  let row = await query.first<PreferencesRow>();
  if (!row) {
    // Keep the migration's defaults and a stable updated_at even on concurrent first reads.
    await db
      .prepare(
        "INSERT INTO notification_preferences (user_id, updated_at) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING",
      )
      .bind(userId, new Date(now).toISOString())
      .run();
    row = await query.first<PreferencesRow>();
  }
  if (!row) throw new Error("Missing notification preferences");
  return { prefs: serialize(row), generation: row.updated_at };
}

export async function savePreferences(
  db: D1Database,
  userId: string,
  prefs: NotificationPreferences,
  now: number,
) {
  const until = quietUntil(prefs, now);
  const stamp = new Date(now).toISOString();
  const [saved] = await db.batch<PreferencesRow>([
    db
      .prepare(
        `INSERT INTO notification_preferences
       (user_id, quiet_hours_enabled, quiet_start_hhmm, quiet_end_hhmm, timezone,
        notify_approval_waiting, notify_critical_error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       quiet_hours_enabled = excluded.quiet_hours_enabled,
       quiet_start_hhmm = excluded.quiet_start_hhmm,
       quiet_end_hhmm = excluded.quiet_end_hhmm,
       timezone = excluded.timezone,
       notify_approval_waiting = excluded.notify_approval_waiting,
       notify_critical_error = excluded.notify_critical_error,
       updated_at = excluded.updated_at
     RETURNING *`,
      )
      .bind(
        userId,
        Number(prefs.quiet_hours_enabled),
        prefs.quiet_start_hhmm,
        prefs.quiet_end_hhmm,
        prefs.timezone,
        Number(prefs.notify_approval_waiting),
        Number(prefs.notify_critical_error),
        `${stamp}#${crypto.randomUUID()}`,
      ),
    // OFF permanently cancels tagged quiet holds at save time. Plain ISO rows
    // might be legacy holds or ordinary due times: preserve their deadlines
    // and evaluate the switch at delivery (OFF then ON can still deliver).
    // The lease owner rechecks its generation before the first push.
    db
      .prepare(
        `UPDATE notification_queue
       SET deliver_after = CASE
         WHEN kind = 'approval_waiting' AND ? = 0 THEN 'disabled'
         WHEN kind = 'critical_error' AND ? = 0 THEN 'disabled'
         ELSE ? END
       WHERE user_id = ? AND sent_at IS NULL AND deliver_after GLOB 'quiet:*'`,
      )
      .bind(
        Number(prefs.notify_approval_waiting),
        Number(prefs.notify_critical_error),
        until === null ? stamp : `quiet:${new Date(until).toISOString()}`,
        userId,
      ),
  ]);
  return serialize(saved?.results[0] ?? null);
}

export function validTimezone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function minutes(hhmm: string) {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

// Local [start, end); equal times mean an empty interval.
export function quietUntil(prefs: NotificationPreferences, now: number): number | null {
  if (!prefs.quiet_hours_enabled) return null;
  const start = minutes(prefs.quiet_start_hhmm);
  const end = minutes(prefs.quiet_end_hhmm);
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: prefs.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const local = (time: number) => minutes(clock.format(time));
  const quiet = (m: number) => (start <= end ? start <= m && m < end : m >= start || m < end);
  const current = local(now);
  if (!quiet(current)) return null;
  const minute = 60_000;
  const floor = now - (now % minute);
  const candidate = floor + ((end - current + 1440) % 1440) * minute;
  if (local(candidate) === end) return candidate;

  // On a clock change the end can be skipped or repeated. Walk real minutes
  // only on these dates, stopping at the first minute outside the interval.
  for (let time = floor + minute; time <= floor + 48 * 60 * minute; time += minute) {
    if (!quiet(local(time))) return time;
  }
  return floor + 48 * 60 * minute;
}
