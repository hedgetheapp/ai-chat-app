import type { WorkerEnv } from "./env";
import { logFailure } from "./observability/diagnostics";

const HUB_BASE_URL = "https://web-sync-hub.internal";
const NOTIFY_URL = `${HUB_BASE_URL}/notify`;
const LIVE_URL = `${HUB_BASE_URL}/live`;
const LIVE_CLEAR_URL = `${HUB_BASE_URL}/live-clear`;

export type LiveProgressNotifyPayload = {
  conversation_id: string;
  job_id: string;
  attempt_generation: number;
  seq: number;
  kind: "phase" | "public_summary";
  phase: string | null;
  live_text: string | null;
  updated_at: string;
  deliver: boolean;
};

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

async function resolveAppUserId(env: WorkerEnv, correlation: unknown): Promise<string | null> {
  try {
    return await readAppUserId(env);
  } catch {
    reportFailure(correlation, "web_sync_resolve_failed");
    return null;
  }
}

type HubDestination = {
  stub: DurableObjectStub;
  appUserId: string;
};

async function resolveHubDestination(
  env: WorkerEnv,
  correlation: unknown,
): Promise<HubDestination | null> {
  const webEnv = env as WebSyncEnv;
  const mode = webEnv.WEB_SYNC_MODE;
  if (mode !== "shadow" && mode !== "primary") return null;

  const hub = webEnv.WEB_SYNC_HUB;
  if (!hub) return null;

  const appUserId = await resolveAppUserId(env, correlation);
  if (!appUserId) return null;

  const stub = hub.get(hub.idFromName(`web-sync:${appUserId}`));
  return { stub, appUserId };
}

async function confirmAndPostToHub(
  env: WorkerEnv,
  destination: HubDestination,
  url: string,
  body: unknown,
  correlation: unknown,
): Promise<boolean> {
  let confirmedAppUserId: string | null;
  try {
    confirmedAppUserId = await readAppUserId(env);
  } catch {
    reportFailure(correlation, "web_sync_destination_unconfirmed");
    return false;
  }
  if (confirmedAppUserId !== destination.appUserId) {
    reportFailure(correlation, "web_sync_destination_unconfirmed");
    return false;
  }

  try {
    const response = await destination.stub.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status < 200 || response.status >= 300) {
      reportFailure(correlation, "web_sync_hub_http_failed");
    }
  } catch {
    reportFailure(correlation, "web_sync_hub_fetch_failed");
  }
  return true;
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
    const destination = await resolveHubDestination(env, ids[0]);
    if (!destination) return;

    for (const conversationId of ids) {
      const confirmed = await confirmAndPostToHub(
        env,
        destination,
        NOTIFY_URL,
        { conversation_id: conversationId },
        conversationId,
      );
      if (!confirmed) return;
    }
  } catch {
    reportFailure(ids[0], "web_sync_notify_failed");
  }
}

export async function notifyLiveProgress(
  env: WorkerEnv,
  payload: LiveProgressNotifyPayload,
): Promise<void> {
  try {
    const destination = await resolveHubDestination(env, payload.conversation_id);
    if (!destination) return;

    await confirmAndPostToHub(env, destination, LIVE_URL, payload, payload.conversation_id);
  } catch {
    reportFailure(payload?.conversation_id, "web_sync_notify_failed");
  }
}

export async function notifyLiveClear(env: WorkerEnv, jobId: string): Promise<void> {
  if (typeof jobId !== "string" || jobId.length === 0) return;

  try {
    const destination = await resolveHubDestination(env, jobId);
    if (!destination) return;

    await confirmAndPostToHub(env, destination, LIVE_CLEAR_URL, { job_id: jobId }, jobId);
  } catch {
    reportFailure(jobId, "web_sync_notify_failed");
  }
}
