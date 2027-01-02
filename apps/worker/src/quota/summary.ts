import {
  ONLINE_WINDOW_SEC,
  type QuotaConnectionStatus,
  type QuotaSummaryEntry,
  type QuotaSummaryResponse,
  QuotaSummaryResponseSchema,
  type QuotaTotal,
  UtcIsoStringSchema,
} from "@ai-chat-app/shared";

const resources = [
  "input_tokens",
  "output_tokens",
  "thinking_tokens",
  "cached_tokens",
  "total_tokens",
] as const;
type Resource = (typeof resources)[number];
type UsageRow = Pick<
  QuotaSummaryEntry,
  "provider" | "seat_id" | "period_kind" | "period_start" | "period_end"
> &
  Record<Resource, number | null>;

// Shared quota examples use UTC calendar days and Monday-start weeks.
function boundaries(now: Date) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const monday = day - ((now.getUTCDay() + 6) % 7);
  const midnight = (m: number, d: number) => new Date(Date.UTC(year, m, d)).toISOString();
  return [
    midnight(month, day),
    midnight(month, day + 1),
    midnight(month, monday),
    midnight(month, monday + 7),
    midnight(month, 1),
    midnight(month + 1, 1),
  ];
}

// Aggregate job snapshots first. A member can change provider after a job completes.
// UNION retains both assignments, including current seats with no reported usage.
// SUM preserves NULL when there were no observations, including at provider level.
const usageSql = `
  WITH periods(period_kind, period_start, period_end) AS (
    VALUES ('day', ?, ?), ('week', ?, ?), ('month', ?, ?)
  ), seat_usage AS (
    SELECT j.provider_id, j.target_member_id AS seat_id, w.period_kind,
           SUM(j.usage_input_tokens) AS input_tokens,
           SUM(j.usage_output_tokens) AS output_tokens,
           SUM(j.usage_thinking_tokens) AS thinking_tokens,
           SUM(j.usage_cached_tokens) AS cached_tokens,
           SUM(j.usage_total_tokens) AS total_tokens
    -- Keep each time window outermost so both ended_at bounds are available
    -- to the completed-only time-range index from migration 0041.
    FROM periods w CROSS JOIN ai_jobs j
    WHERE j.status = 'completed' AND j.ended_at <= ?
      AND j.ended_at >= w.period_start AND j.ended_at < w.period_end
    GROUP BY j.provider_id, j.target_member_id, w.period_kind
  ), subjects(provider_id, seat_id) AS (
    SELECT id, NULL FROM ai_providers
    UNION SELECT provider_id, id FROM ai_members
    UNION SELECT provider_id, seat_id FROM seat_usage
  )
  SELECT p.provider_key AS provider, s.seat_id, w.period_kind, w.period_start, w.period_end,
         SUM(u.input_tokens) AS input_tokens, SUM(u.output_tokens) AS output_tokens,
         SUM(u.thinking_tokens) AS thinking_tokens, SUM(u.cached_tokens) AS cached_tokens,
         SUM(u.total_tokens) AS total_tokens
  FROM subjects s JOIN ai_providers p ON p.id = s.provider_id
  CROSS JOIN periods w
  LEFT JOIN seat_usage u ON u.provider_id = s.provider_id AND u.period_kind = w.period_kind
    AND (s.seat_id IS NULL OR u.seat_id = s.seat_id)
  GROUP BY p.provider_key, s.seat_id, w.period_kind
  ORDER BY p.provider_key, s.seat_id, CASE w.period_kind WHEN 'day' THEN 1 WHEN 'week' THEN 2 ELSE 3 END
`;

// Allow one default Runner report interval (60 s) from the provider observation.
// Heartbeats can replay the same snapshot after a network failure or timeout.
const PROVIDER_OBSERVATION_MAX_AGE_MS = 60_000;

function connectionStatus(health: unknown, nowMs: number): QuotaConnectionStatus {
  if (!health || typeof health !== "object" || !("observed_at" in health)) return "unknown";
  const observedAt = UtcIsoStringSchema.safeParse(health.observed_at);
  if (!observedAt.success) return "unknown";
  const ageMs = nowMs - Date.parse(observedAt.data);
  if (ageMs < 0 || ageMs > PROVIDER_OBSERVATION_MAX_AGE_MS) return "unknown";

  // A stopped_intervention reason (e.g. pricing or model changes) only
  // explains why execution stopped. Require independent evidence of reachability.
  if ("available" in health && typeof health.available === "boolean") {
    return health.available ? "connected" : "disconnected";
  }
  if ("state" in health) {
    switch (health.state) {
      case "active":
      case "connected_unverified":
      case "suspended_quota": // Exhaustion does not mean the connection is down.
        return "connected";
    }
  }
  return "unknown";
}

function providerConnections(rows: { provider_health_json: string }[], nowMs: number) {
  const connections = new Map<string, QuotaConnectionStatus>();
  for (const row of rows) {
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(row.provider_health_json);
    } catch {
      continue;
    }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) continue;
    for (const [provider, health] of Object.entries(snapshot)) {
      if (!connections.has(provider)) connections.set(provider, connectionStatus(health, nowMs));
    }
  }
  return connections;
}

export function tokenTotal(resource: Resource, used: number, limit: number | null): QuotaTotal {
  return {
    resource,
    unit: "tokens",
    used,
    limit,
    usage_rate: limit !== null && limit > 0 ? used / limit : null,
  };
}

export async function readQuotaSummary(db: D1Database, now: Date): Promise<QuotaSummaryResponse> {
  const cutoff = new Date(now.getTime() - ONLINE_WINDOW_SEC * 1000).toISOString();
  const [usage, heartbeats] = await db.batch([
    db.prepare(usageSql).bind(...boundaries(now), now.toISOString()),
    // The runner WebSocket alone cannot establish an individual provider's status.
    db
      .prepare(`SELECT provider_health_json FROM runner_heartbeats
                WHERE provider_health_json IS NOT NULL AND last_heartbeat_at BETWEEN ? AND ?
                ORDER BY last_heartbeat_at DESC, runner_id`)
      .bind(cutoff, now.toISOString()),
  ]);
  if (!usage?.success || !heartbeats?.success) throw new Error("Failed to read quota summary");
  const connections = providerConnections(
    heartbeats.results as { provider_health_json: string }[],
    now.getTime(),
  );
  const entries = (usage.results as UsageRow[]).map((row) => {
    // Current job counters have no allowance. Retry-After and calendar boundaries
    // do not establish a provider reset time.
    const totals: QuotaTotal[] = [];
    for (const resource of resources) {
      const used = row[resource];
      if (used !== null) totals.push(tokenTotal(resource, used, null));
    }
    return {
      provider: row.provider,
      seat_id: row.seat_id,
      period_kind: row.period_kind,
      period_start: row.period_start,
      period_end: row.period_end,
      resets_at: null,
      connection_status: connections.get(row.provider) ?? "unknown",
      totals,
    };
  });
  return QuotaSummaryResponseSchema.parse({ entries });
}
