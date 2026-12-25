import { ONLINE_WINDOW_SEC } from "@ai-chat-app/shared";
import type { Hono } from "hono";
import type { AppEnv } from "./env";

export { ONLINE_WINDOW_SEC };

const MAX_LABEL_LENGTH = 200;
const MAX_PROVIDER_HEALTH_BYTES = 4096;

type RunnerHeartbeatRow = {
  runner_id: string;
  host_label: string;
  boot_id: string;
  ws_connected: number;
  active_jobs_count: number;
  provider_health_json: string | null;
  last_heartbeat_at: string;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLabel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_LABEL_LENGTH;
}

function parseProviderHealth(value: string | null): unknown {
  if (value === null) return null;

  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function registerRunnerStatusRoutes(app: Hono<AppEnv>, { now }: { now: () => Date }): void {
  app.post("/api/v1/runner/heartbeat", async (c) => {
    let input: unknown;
    try {
      input = await c.req.json();
    } catch {
      return c.json({ error: "invalid_input" }, 400);
    }

    if (!isObject(input)) {
      return c.json({ error: "invalid_input" }, 400);
    }

    const { runner_id, host_label, boot_id, ws_connected, active_jobs_count } = input;
    if (
      !isLabel(runner_id) ||
      !isLabel(host_label) ||
      !isLabel(boot_id) ||
      typeof ws_connected !== "boolean" ||
      typeof active_jobs_count !== "number" ||
      !Number.isInteger(active_jobs_count) ||
      active_jobs_count < 0
    ) {
      return c.json({ error: "invalid_input" }, 400);
    }

    const providerHealth = input.provider_health_json;
    let providerHealthJson: string | null = null;
    if (providerHealth !== undefined) {
      if (typeof providerHealth === "string") {
        providerHealthJson = providerHealth;
      } else if (isObject(providerHealth)) {
        providerHealthJson = JSON.stringify(providerHealth);
      } else {
        return c.json({ error: "invalid_input" }, 400);
      }

      if (new TextEncoder().encode(providerHealthJson).byteLength > MAX_PROVIDER_HEALTH_BYTES) {
        return c.json({ error: "invalid_input" }, 400);
      }

      if (typeof providerHealth === "string") {
        try {
          JSON.parse(providerHealth);
        } catch {
          return c.json({ error: "invalid_input" }, 400);
        }
      }
    }

    const lastHeartbeatAt = now().toISOString();
    await c.env.APP_DB.prepare(
      `INSERT INTO runner_heartbeats (
           runner_id, host_label, boot_id, ws_connected, active_jobs_count,
           provider_health_json, last_heartbeat_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(runner_id) DO UPDATE SET
           host_label = excluded.host_label,
           boot_id = excluded.boot_id,
           ws_connected = excluded.ws_connected,
           active_jobs_count = excluded.active_jobs_count,
           provider_health_json = excluded.provider_health_json,
           last_heartbeat_at = excluded.last_heartbeat_at
         WHERE excluded.last_heartbeat_at >= runner_heartbeats.last_heartbeat_at`,
    )
      .bind(
        runner_id,
        host_label,
        boot_id,
        ws_connected ? 1 : 0,
        active_jobs_count,
        providerHealthJson,
        lastHeartbeatAt,
      )
      .run();

    return c.json({ accepted: true, last_heartbeat_at: lastHeartbeatAt });
  });

  app.get("/api/v1/runner/status", async (c) => {
    const { results } = await c.env.APP_DB.prepare(
      `SELECT runner_id, host_label, boot_id, ws_connected, active_jobs_count,
                provider_health_json, last_heartbeat_at
         FROM runner_heartbeats
         ORDER BY runner_id`,
    ).all<RunnerHeartbeatRow>();

    const judgedAt = now();
    const judgedAtMs = judgedAt.getTime();
    const runners = results.map((row) => {
      const ageMs = Math.max(0, judgedAtMs - Date.parse(row.last_heartbeat_at));
      const ageSec = Math.floor(ageMs / 1000);

      return {
        runner_id: row.runner_id,
        host_label: row.host_label,
        boot_id: row.boot_id,
        ws_connected: row.ws_connected === 1,
        active_jobs_count: row.active_jobs_count,
        provider_health: parseProviderHealth(row.provider_health_json),
        last_heartbeat_at: row.last_heartbeat_at,
        age_sec: ageSec,
        status: ageMs <= ONLINE_WINDOW_SEC * 1000 ? "online" : "offline",
      };
    });

    return c.json({
      judged_at: judgedAt.toISOString(),
      online_window_sec: ONLINE_WINDOW_SEC,
      runners,
    });
  });
}
