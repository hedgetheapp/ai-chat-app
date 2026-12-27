import type { WorkerEnv } from "./env";

export type LiveProgressMode = "off" | "shadow" | "on";

export const LIVE_PROGRESS_INTERVAL_MS = 900;

export function resolveLiveProgressMode(
  env: Pick<WorkerEnv, "LIVE_PROGRESS_MODE" | "WEB_SYNC_MODE">,
): LiveProgressMode {
  const raw = env.LIVE_PROGRESS_MODE;
  if (raw === "on") {
    return env.WEB_SYNC_MODE === "primary" ? "on" : "shadow";
  }
  if (raw === "shadow") {
    return "shadow";
  }
  return "off";
}
