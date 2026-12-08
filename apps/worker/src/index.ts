import { APP_NAME } from "@ai-chat-app/shared";
import type { Handler } from "hono";
import { Hono } from "hono";
import type { Auth } from "./auth";
import { createAuth } from "./auth";
import type { AppEnv, WorkerEnv } from "./env";
import type { UnauthFailureCounter } from "./observability/unauth-failures";
import { createUnauthFailureCounter } from "./observability/unauth-failures";
import { requirePublicHost } from "./security/host";
import { requireOrigin } from "./security/origin";
import type { FixedWindowCounter } from "./security/rate-limit";
import { createFixedWindowCounter, limitSignIn } from "./security/rate-limit";
import { requireRunnerBearer } from "./security/runner-auth";
import { requireSingleUser } from "./security/single-user";
import type { ConnectionCheckPort } from "./settings/providers";
import { registerSettingsRoutes } from "./settings/routes";

type AppOptions = {
  now?: () => number;
  failures?: UnauthFailureCounter;
  signInCounter?: FixedWindowCounter;
  authFor?: (env: WorkerEnv) => Auth;
  connectionCheckPort?: ConnectionCheckPort;
};

export function createApp({
  now = Date.now,
  failures = createUnauthFailureCounter(now),
  signInCounter = createFixedWindowCounter(),
  authFor = createAuth,
  connectionCheckPort,
}: AppOptions = {}) {
  const worker = new Hono<AppEnv>({
    getPath: (request) => new URL(request.url).pathname,
  });
  const verifyOrigin = requireOrigin(failures);

  worker.use("*", requirePublicHost(failures));

  worker.get("/health", (c) => {
    return c.json({
      status: "ok",
      service: `${APP_NAME}-worker`,
    });
  });

  const handleAuth: Handler<AppEnv> = async (c) => {
    const response = await authFor(c.env).handler(c.req.raw);
    if (response.status === 401) {
      failures.record("unauthenticated");
    }
    return response;
  };

  worker.post(
    "/api/auth/sign-in/email",
    verifyOrigin,
    limitSignIn(failures, signInCounter, now),
    handleAuth,
  );
  worker.post("/api/auth/sign-out", verifyOrigin, handleAuth);
  worker.get("/api/auth/get-session", verifyOrigin, (c, next) => {
    // Hono は HEAD を GET のルートにディスパッチするため、実際のメソッドを確認する。
    return c.req.raw.method === "GET" ? handleAuth(c, next) : c.notFound();
  });

  // T-09/T-33 の Runner ハンドラーは、この認証を通るように追加する。
  worker.all("/api/v1/runner/*", requireRunnerBearer(failures), (c) => c.notFound());

  worker.use("/api/v1/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "private, no-store");
  });
  worker.use("/api/v1/*", verifyOrigin, requireSingleUser(failures, authFor));
  worker.get("/api/v1/me", (c) => c.json({ appUserId: c.get("appUserId") }));
  registerSettingsRoutes(worker, { now, connectionCheckPort });

  return worker;
}

export const app = createApp();

export default app;
