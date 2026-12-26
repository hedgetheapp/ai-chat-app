import type { WorkerEnv } from "./env";
import { logFailure } from "./observability/diagnostics";

const NOTIFY_URL = "https://web-sync-hub.internal/notify";

type WebSyncEnv = WorkerEnv & {
  WEB_SYNC_HUB?: DurableObjectNamespace;
  WEB_SYNC_MODE?: string;
};

type AppUserRow = { id?: unknown };

type NotifyFailureMessage =
  | "web_sync_resolve_failed"
  | "web_sync_hub_fetch_failed"
  | "web_sync_hub_http_failed"
  | "web_sync_notify_failed"
  | "web_sync_destination_unconfirmed";

function reportFailure(correlation: unknown, message: NotifyFailureMessage): void {
  try {
    logFailure("request", correlation, new Error(message));
  } catch {
    // 観測ログの失敗も通知経路へ波及させない。
  }
}

async function readAppUserId(env: WorkerEnv): Promise<string | null> {
  const result = await env.APP_DB.prepare("SELECT id FROM app_users LIMIT 2")
    .bind()
    .all<AppUserRow>();
  const rows = Array.isArray(result.results) ? result.results : [];
  if (rows.length !== 1) return null;

  const id = rows[0]?.id;
  if (typeof id !== "string" || id.length === 0) return null;

  return id;
}

async function resolveAppUserId(
  env: WorkerEnv,
  correlation: unknown,
): Promise<string | null> {
  try {
    return await readAppUserId(env);
  } catch {
    reportFailure(correlation, "web_sync_resolve_failed");
    return null;
  }
}

export async function notifyConversationChanged(
  env: WorkerEnv,
  conversationIds: string[],
): Promise<void> {
  let ids: string[];
  try {
    ids = Array.from(new Set(conversationIds));
  } catch {
    reportFailure(undefined, "web_sync_notify_failed");
    return;
  }
  if (ids.length === 0) return;

  try {
    const webEnv = env as WebSyncEnv;
    const mode = webEnv.WEB_SYNC_MODE;
    if (mode !== "shadow" && mode !== "primary") return;

    const hub = webEnv.WEB_SYNC_HUB;
    if (!hub) return;

    const appUserId = await resolveAppUserId(env, ids[0]);
    if (!appUserId) return;

    const stub = hub.get(hub.idFromName(`web-sync:${appUserId}`));
    for (const conversationId of ids) {
      let confirmedAppUserId: string | null;
      try {
        confirmedAppUserId = await readAppUserId(env);
      } catch {
        reportFailure(conversationId, "web_sync_destination_unconfirmed");
        return;
      }
      if (confirmedAppUserId !== appUserId) {
        reportFailure(conversationId, "web_sync_destination_unconfirmed");
        return;
      }

      try {
        const response = await stub.fetch(NOTIFY_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversation_id: conversationId }),
        });
        if (response.status < 200 || response.status >= 300) {
          reportFailure(conversationId, "web_sync_hub_http_failed");
        }
      } catch {
        reportFailure(conversationId, "web_sync_hub_fetch_failed");
      }
    }
  } catch {
    reportFailure(ids[0], "web_sync_notify_failed");
  }
}
