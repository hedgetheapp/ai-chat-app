export type WorkerEnv = {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  AUTH_DB: D1Database;
  APP_DB: D1Database;
  PUBLIC_ORIGIN: string;
  BETTER_AUTH_SECRET: string;
  RUNNER_AUTH_TOKEN: string;
  RUNNER_AUTH_TOKEN_NEXT?: string;
  RUNNER_HUB?: DurableObjectNamespace;
  GADGET_LINK?: DurableObjectNamespace;
  GADGET_IMPORT_TOKEN?: string;
  GADGET_ADMIN_TOKEN?: string;
  GADGET_MEMBER_ID?: string;
  GADGET_SEAT_CONNECTION_ID?: string;
  GADGET_VIEWER_CONNECTION_ID?: string;
  WEB_SYNC_HUB?: DurableObjectNamespace;
  RUNNER_WS_MAX_CONNECTION_MS?: string | number;
  WEB_SYNC_MODE?: string;
  LIVE_PROGRESS_MODE?: string;
  CONTEXT_PINNED_CAPS?: string;
  CONTEXT_HISTORY_DELTA?: string;
  SIGNIN_RATE_LIMITER?: {
    limit(input: { key: string }): Promise<{ success: boolean }>;
  };
  SIGNIN_RATE_LIMIT_MAX?: string | number;
  SIGNIN_RATE_LIMIT_WINDOW_SEC?: string | number;
};

export type PublicOrigin = {
  origin: string;
  host: string;
};

export type AppEnv = {
  Bindings: WorkerEnv;
  Variables: {
    publicOrigin: PublicOrigin;
    appUserId: string;
  };
};

export function resolvePublicOrigin(value: unknown): PublicOrigin | null {
  if (typeof value !== "string") {
    return null;
  }

  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== value) {
      return null;
    }

    return { origin: url.origin, host: url.host };
  } catch {
    return null;
  }
}
