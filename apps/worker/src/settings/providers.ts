import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { AUDIT_EVENT_TYPES, recordAuditCounted } from "../observability/audit";
import type { BudgetTracker } from "../observability/budget";
import { ONLINE_WINDOW_SEC } from "../runner-status";
import { countJobsByProvider } from "./jobs-summary";
import { nextTimestamp } from "./members";
import type { SettingsModel, SettingsProvider } from "./resolve";

type Flag = 0 | 1;

type ProviderState = {
  is_enabled: Flag;
  updated_at: string;
};

export type ProviderRow = SettingsProvider &
  ProviderState & {
    provider_key: string;
    display_name: string;
    adapter_type: string;
    supports_usage_reporting: Flag;
    supports_server_session: Flag;
    supports_file_injection: Flag;
    supports_streaming: Flag;
    observed_model_only: Flag;
    capabilities_meta_json: string | null;
  };

type ProviderListRow = ProviderRow & {
  member_count: number;
};

type ProviderModelRow = SettingsModel & {
  provider_id: string;
  display_name: string;
  sort_order: number;
};

type ListedModel = Omit<ProviderModelRow, "provider_id" | "allowed_efforts_json"> & {
  allowed_efforts_json: unknown;
};

const failureReasons = [
  "runner_unreachable",
  "cli_not_found",
  "auth_failed",
  "timeout",
  "internal_error",
] as const;

type ConnectionFailureReason = (typeof failureReasons)[number];
type ConnectionCheckResult =
  | { outcome: "ok" }
  | { outcome: "failed"; reason: ConnectionFailureReason };

export interface ConnectionCheckPort {
  check(provider: ProviderRow): Promise<ConnectionCheckResult>;
}
type ProviderRouteOptions = {
  now?: () => number;
  connectionCheck?: ConnectionCheckPort;
  budget?: BudgetTracker;
};

function createRunnerHeartbeatConnectionCheck(
  db: D1Database,
  now: () => number,
): ConnectionCheckPort {
  return {
    async check() {
      const { results, success } = await db
        .prepare("SELECT last_heartbeat_at FROM runner_heartbeats")
        .all<{ last_heartbeat_at: string }>();
      if (!success) {
        throw new Error("Failed to read runner heartbeats");
      }

      const judgedAtMs = now();
      const hasOnlineRunner = results.some(({ last_heartbeat_at }) => {
        const heartbeatAtMs = Date.parse(last_heartbeat_at);
        return (
          Number.isFinite(heartbeatAtMs) &&
          Math.max(0, judgedAtMs - heartbeatAtMs) <= ONLINE_WINDOW_SEC * 1000
        );
      });

      return hasOnlineRunner
        ? { outcome: "ok" }
        : { outcome: "failed", reason: "runner_unreachable" };
    },
  };
}

const providersPath = "/api/v1/providers";
const connectionCheckTimeoutMs = 15_000;

const providerColumns = `
  p.id, p.provider_key, p.display_name, p.adapter_type, p.is_enabled,
  p.supports_model_selection, p.supports_effort_selection, p.supports_custom_prompt,
  p.supports_usage_reporting, p.supports_server_session, p.supports_file_injection,
  p.supports_streaming, p.observed_model_only, p.capabilities_meta_json, p.updated_at
`;

function parseJson(value: string | null): unknown {
  if (value === null) {
    return null;
  }
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function isFlag(value: unknown): value is Flag {
  return value === 0 || value === 1;
}

function readProviderState(db: D1Database, id: string): Promise<ProviderState | null> {
  return db
    .prepare("SELECT is_enabled, updated_at FROM ai_providers WHERE id = ?")
    .bind(id)
    .first<ProviderState>();
}

async function runConnectionCheck(
  port: ConnectionCheckPort,
  provider: ProviderRow,
): Promise<ConnectionCheckResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ConnectionCheckResult>((resolve) => {
    timer = setTimeout(
      () => resolve({ outcome: "failed", reason: "timeout" }),
      connectionCheckTimeoutMs,
    );
  });

  try {
    const result = await Promise.race([port.check(provider), timeout]);
    if (result.outcome === "ok") {
      return { outcome: "ok" };
    }
    if (result.outcome === "failed" && failureReasons.includes(result.reason)) {
      return { outcome: "failed", reason: result.reason };
    }
    return { outcome: "failed", reason: "internal_error" };
  } catch {
    return { outcome: "failed", reason: "internal_error" };
  } finally {
    clearTimeout(timer);
  }
}

export function registerProviderRoutes(
  app: Hono<AppEnv>,
  { now = Date.now, connectionCheck, budget }: ProviderRouteOptions = {},
): void {
  app.get(providersPath, async (c) => {
    const db = c.env.APP_DB;
    const [[providers, models], jobsByProvider] = await Promise.all([
      db.batch([
        db.prepare(
          `SELECT ${providerColumns},
             (SELECT COUNT(*) FROM ai_members AS m WHERE m.provider_id = p.id) AS member_count
           FROM ai_providers AS p
           ORDER BY p.provider_key`,
        ),
        db.prepare(
          `SELECT provider_id, model_slug, display_name, allowed_efforts_json,
                  is_default, is_enabled, sort_order
           FROM ai_provider_models
           ORDER BY provider_id, sort_order, model_slug`,
        ),
      ]),
      countJobsByProvider(db),
    ]);

    const modelsByProvider = new Map<string, ListedModel[]>();
    for (const row of (models?.results ?? []) as ProviderModelRow[]) {
      const { provider_id, allowed_efforts_json, ...model } = row;
      const listed = { ...model, allowed_efforts_json: parseJson(allowed_efforts_json) };
      const providerModels = modelsByProvider.get(provider_id);
      if (providerModels) {
        providerModels.push(listed);
      } else {
        modelsByProvider.set(provider_id, [listed]);
      }
    }

    return c.json({
      providers: ((providers?.results ?? []) as ProviderListRow[]).map((provider) => ({
        ...provider,
        capabilities_meta_json: parseJson(provider.capabilities_meta_json),
        models: modelsByProvider.get(provider.id) ?? [],
        jobs: jobsByProvider.get(provider.id) ?? { queued: 0, running: 0 },
      })),
    });
  });

  app.post(`${providersPath}/:id/enabled`, async (c) => {
    let input: unknown;
    try {
      input = await c.req.json();
    } catch {
      input = null;
    }
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return c.json(
        { error: "validation_error", details: [{ field: "body", reason: "expected_object" }] },
        400,
      );
    }

    const {
      is_enabled: target,
      expected_is_enabled: expectedEnabled,
      expected_updated_at: expectedUpdatedAt,
    } = input as Record<string, unknown>;

    if (!isFlag(target)) {
      return c.json(
        {
          error: "validation_error",
          details: [{ field: "is_enabled", reason: "expected_0_or_1" }],
        },
        400,
      );
    }
    if (expectedEnabled !== undefined && !isFlag(expectedEnabled)) {
      return c.json(
        {
          error: "validation_error",
          details: [{ field: "expected_is_enabled", reason: "expected_0_or_1" }],
        },
        400,
      );
    }
    if (expectedUpdatedAt !== undefined && typeof expectedUpdatedAt !== "string") {
      return c.json(
        {
          error: "validation_error",
          details: [{ field: "expected_updated_at", reason: "expected_string" }],
        },
        400,
      );
    }

    const id = c.req.param("id");
    const db = c.env.APP_DB;
    const current = await readProviderState(db, id);
    if (!current) {
      return c.json({ error: "not_found" }, 404);
    }
    if (target === current.is_enabled) {
      return c.json(current);
    }
    if (
      (expectedEnabled !== undefined && expectedEnabled !== current.is_enabled) ||
      (expectedUpdatedAt !== undefined && expectedUpdatedAt !== current.updated_at)
    ) {
      return c.json({ error: "stale_state", current }, 409);
    }

    const updated = await db
      .prepare(
        `UPDATE ai_providers
         SET is_enabled = ?, updated_at = ?
         WHERE id = ? AND is_enabled = ? AND updated_at = ?
         RETURNING is_enabled, updated_at`,
      )
      .bind(
        target,
        nextTimestamp(now, current.updated_at),
        id,
        current.is_enabled,
        current.updated_at,
      )
      .first<ProviderState>();

    if (updated) {
      const actorId = c.get("appUserId");
      if (actorId) {
        try {
          await recordAuditCounted(
            db,
            {
              actorType: "user",
              actorId,
              eventType: AUDIT_EVENT_TYPES.adminOperation,
              targetType: "ai_provider",
              targetId: id,
              summary: {
                operation: "provider.enabled",
                result: "ok",
                changed_fields: ["is_enabled"],
              },
            },
            new Date(now()).toISOString(),
            budget,
          );
        } catch {
          // 監査記録の失敗で、確定済みの設定変更を失敗扱いにしない。
        }
      }
      return c.json(updated);
    }

    const latest = await readProviderState(db, id);
    if (!latest) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.json({ error: "stale_state", current: latest }, 409);
  });

  app.post(`${providersPath}/:id/connection-check`, async (c) => {
    const provider = await c.env.APP_DB.prepare(
      `SELECT ${providerColumns} FROM ai_providers AS p WHERE p.id = ?`,
    )
      .bind(c.req.param("id"))
      .first<ProviderRow>();

    if (!provider) {
      return c.json({ error: "not_found" }, 404);
    }

    const port = connectionCheck ?? createRunnerHeartbeatConnectionCheck(c.env.APP_DB, now);
    const result = await runConnectionCheck(port, provider);
    return c.json({
      provider_id: provider.id,
      outcome: result.outcome,
      reason: result.outcome === "ok" ? "ok" : result.reason,
      checked_at: new Date(now()).toISOString(),
    });
  });
}
