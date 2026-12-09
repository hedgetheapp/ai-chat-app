import { APP_NAME } from "@ai-chat-app/shared";
import type { Handler } from "hono";
import { Hono } from "hono";
import type { Auth } from "./auth";
import { createAuth } from "./auth";
import type { AppEnv, WorkerEnv } from "./env";
import { registerJobRoutes } from "./jobs/routes";
import { runLeaseSweep } from "./jobs/sweep";
import { AUDIT_EVENT_TYPES, recordAudit } from "./observability/audit";
import { type BudgetTracker, createBudgetTracker } from "./observability/budget";
import { createDenialAggregator, type DenialAggregator } from "./observability/denial-aggregation";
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
  budget?: BudgetTracker;
  denials?: DenialAggregator;
};

export function createScheduledHandler({
  budget,
  denials,
}: {
  budget: BudgetTracker;
  denials: DenialAggregator;
}): (event: ScheduledEvent, env: WorkerEnv, ctx: ExecutionContext) => Promise<void> {
  return async (_event, env, _ctx) => {
    try {
      await runLeaseSweep(env.APP_DB, { budget });
    } catch (error) {
      console.error("Lease sweep failed", error);
    }

    try {
      const nowIso = new Date().toISOString();
      for (const entry of denials.drain()) {
        try {
          await recordAudit(
            env.APP_DB,
            {
              actorType: "user",
              actorId: entry.actorId,
              eventType: AUDIT_EVENT_TYPES.deniedAggregated,
              targetType: entry.targetType,
              targetId: entry.targetId,
              summary: {
                operation: entry.operation,
                reason: entry.reason,
                count: entry.count,
                window_start: entry.windowStart,
                window_end: entry.windowEnd,
              },
            },
            nowIso,
          );
          budget.recordD1("audit", 0, 1);
        } catch (error) {
          console.error("Aggregated denial audit failed", error);
        }
      }
    } catch (error) {
      console.error("Denial aggregation flush failed", error);
    }
  };
}

export function createApp({
  now = Date.now,
  failures = createUnauthFailureCounter(now),
  signInCounter = createFixedWindowCounter(),
  authFor = createAuth,
  connectionCheckPort,
  budget = createBudgetTracker(now),
  denials = createDenialAggregator(now),
}: AppOptions = {}) {
  const worker = new Hono<AppEnv>({
    getPath: (request) => new URL(request.url).pathname,
  });
  const verifyOrigin = requireOrigin(failures);

  worker.use("/api/v1/*", (c, next) => {
    const path = c.req.path;
    if (path.startsWith("/api/v1/runner/")) {
      budget.recordRequest(path.endsWith("/complete") ? "result_commit" : "heartbeat_report");
    } else if (path.startsWith("/api/v1/")) {
      budget.recordRequest(c.req.raw.method === "GET" ? "polling" : "admin");
    }
    return next();
  });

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

  worker.use("/api/v1/runner/*", requireRunnerBearer(failures));

  worker.use("/api/v1/*", async (c, next) => {
    if (c.req.path === "/api/v1/runner" || c.req.path.startsWith("/api/v1/runner/")) {
      return next();
    }
    await next();
    c.header("Cache-Control", "private, no-store");
  });
  const verifySingleUser = requireSingleUser(failures, authFor, denials);
  worker.use("/api/v1/*", async (c, next) => {
    if (c.req.path === "/api/v1/runner" || c.req.path.startsWith("/api/v1/runner/")) {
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
  registerJobRoutes(worker, { now, budget });

  return Object.assign(worker, { scheduled: createScheduledHandler({ budget, denials }) });
}

const budget = createBudgetTracker();
const denials = createDenialAggregator();

export const app = createApp({ budget, denials });

export default {
  fetch: app.fetch,
  scheduled: app.scheduled,
};
