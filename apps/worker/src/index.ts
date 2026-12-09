import { APP_NAME } from "@ai-chat-app/shared";
import type { Handler } from "hono";
import { Hono } from "hono";
import type { Auth } from "./auth";
import { createAuth } from "./auth";
import type { AppEnv, WorkerEnv } from "./env";
import { registerJobRoutes } from "./jobs/routes";
import type { UnauthFailureCounter } from "./observability/unauth-failures";
import { createUnauthFailureCounter } from "./observability/unauth-failures";
import { registerRunnerHubRoutes } from "./runner-hub";
import { registerRunnerStatusRoutes } from "./runner-status";
import { requirePublicHost } from "./security/host";
import { requireOrigin } from "./security/origin";
import type { FixedWindowCounter } from "./security/rate-limit";
import { createFixedWindowCounter, limitSignIn } from "./security/rate-limit";
import { requireRunnerBearer } from "./security/runner-auth";
import { requireSingleUser } from "./security/single-user";
import type { ConnectionCheckPort } from "./settings/providers";
import { registerSettingsRoutes } from "./settings/routes";

export { RunnerHub } from "./runner-hub";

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

  // 緊急切断と稼働状況の取得だけは Runner 側の資格情報では実行できず、UI 側の権限
  // （単一利用者セッション＋Origin 検査）を通す。それ以外の Runner 経路は Bearer 認証。
  const disconnectAllPath = "/api/v1/runner/ws/disconnect-all";
  const runnerStatusPath = "/api/v1/runner/status";
  const isRunnerBearerPath = (method: string, path: string) =>
    (path === "/api/v1/runner" || path.startsWith("/api/v1/runner/")) &&
    path !== disconnectAllPath &&
    !(method === "GET" && path === runnerStatusPath);
  const verifyRunnerBearer = requireRunnerBearer(failures);
  worker.use("/api/v1/runner/*", async (c, next) => {
    if (!isRunnerBearerPath(c.req.method, c.req.path)) return next();
    return verifyRunnerBearer(c, next);
  });

  worker.use("/api/v1/*", async (c, next) => {
    if (isRunnerBearerPath(c.req.method, c.req.path)) {
      return next();
    }
    await next();
    c.header("Cache-Control", "private, no-store");
  });
  const verifySingleUser = requireSingleUser(failures, authFor);
  worker.use("/api/v1/*", async (c, next) => {
    if (isRunnerBearerPath(c.req.method, c.req.path)) {
      return next();
    }
    // 手動で連鎖させる場合、内側ハンドラが返す Response はディスパッチャに届かないため、
    // 捕捉してこのミドルウェアの戻り値として返す（401 等の応答と Cookie を落とさない）。
    let downstream: Response | void = undefined;
    const originResult = await verifyOrigin(c, async () => {
      downstream = await verifySingleUser(c, next);
    });
    return originResult ?? downstream;
  });
  worker.get("/api/v1/me", (c) => c.json({ appUserId: c.get("appUserId") }));
  registerSettingsRoutes(worker, { now, connectionCheckPort });
  registerRunnerHubRoutes(worker);
  registerRunnerStatusRoutes(worker, { now: () => new Date(now()) });
  registerJobRoutes(worker, { now });

  return worker;
}

export const app = createApp();

export default app;
