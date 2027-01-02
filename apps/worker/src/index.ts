import { APP_NAME } from "@ai-chat-app/shared";
import type { Handler } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Auth } from "./auth";
import { createAuth } from "./auth";
import { registerJobDetailRoutes } from "./board/job-detail";
import { registerBoardRoutes } from "./board/routes";
import { registerConversationRoutes } from "./conversations/routes";
import { registerDocumentRoutes } from "./documents/routes";
import type { AppEnv, WorkerEnv } from "./env";
import { registerFactoryIngestRoutes } from "./factory-ingest/routes";
import { registerJobRoutes } from "./jobs/routes";
import { runLeaseSweep } from "./jobs/sweep";
import { registerLessonRoutes } from "./lessons/routes";
import { registerMcpRoutes } from "./mcp/routes";
import { registerNotificationRoutes } from "./notifications/routes";
import { AUDIT_EVENT_TYPES, recordAuditCounted } from "./observability/audit";
import { type BudgetTracker, createBudgetTracker } from "./observability/budget";
import { createDenialAggregator, type DenialAggregator } from "./observability/denial-aggregation";
import { logFailure } from "./observability/diagnostics";
import type { UnauthFailureCounter } from "./observability/unauth-failures";
import { createUnauthFailureCounter } from "./observability/unauth-failures";
import { registerQuotaRoutes } from "./quota/routes";
import { registerRunnerHubRoutes } from "./runner-hub";
import { registerRunnerStatusRoutes } from "./runner-status";
import { registerSeatEventRoutes } from "./seat-events/routes";
import { registerSeatWsRoutes } from "./seat-ws";
import { googleConfig, googlePublicationReady } from "./security/google-binding";
import { requirePublicHost } from "./security/host";
import { requireOrigin } from "./security/origin";
import type { FixedWindowCounter } from "./security/rate-limit";
import { createFixedWindowCounter, limitSignIn } from "./security/rate-limit";
import { requireRunnerBearer } from "./security/runner-auth";
import { requireSingleUser } from "./security/single-user";
import type { ConnectionCheckPort } from "./settings/providers";
import { registerSettingsRoutes } from "./settings/routes";
import { registerTaskOrganizeRoutes } from "./tasks/organize";
import { registerTaskRoutes } from "./tasks/routes";
import { notifyConversationChanged } from "./web-sync-notify";
import { registerWebSyncRoutes } from "./web-sync-ws";

export { GadgetLink } from "./gadget-link/gadget-link";
export { RunnerHub } from "./runner-hub";
export { WebSyncHub } from "./web-sync-hub";

type AppOptions = {
  now?: () => number;
  failures?: UnauthFailureCounter;
  signInCounter?: FixedWindowCounter;
  factoryCounter?: FixedWindowCounter;
  authFor?: (env: WorkerEnv) => Auth;
  connectionCheckPort?: ConnectionCheckPort;
  budget?: BudgetTracker;
  denials?: DenialAggregator;
};

const JSON_BODY_MAX_BYTES = 2 * 1024 * 1024;

function needsJsonBodyLimit(method: string, path: string): boolean {
  // All current mutating routes in these namespaces parse JSON, including
  // avatar/project icons (data URLs with their own, smaller validation limit).
  // Match the route rather than a caller-controlled Content-Type: the JSON
  // parsers also accept a missing or non-JSON Content-Type.
  return (
    (method === "POST" || method === "PUT" || method === "PATCH") &&
    (path.startsWith("/api/v1/") || path === "/mcp" || path.startsWith("/api/auth/"))
  );
}

async function exceedsJsonBodyLimit(request: Request): Promise<boolean> {
  const declared = request.headers.get("Content-Length")?.trim();
  if (declared && /^[0-9]+$/.test(declared) && Number(declared) > JSON_BODY_MAX_BYTES) {
    // Do not wait for an unneeded body. A cancellation may be asynchronous.
    void request.body?.cancel().catch(() => undefined);
    return true;
  }
  if (!request.body) return false;

  // Check the actual bytes even with a small/missing Content-Length. Read a
  // tee of the stream so existing Request.json(), Hono json(), Better Auth,
  // and raw-body consumers see exactly the original data and request metadata.
  const body = request.clone().body;
  if (!body) return false;
  const reader = body.getReader();
  try {
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) return false;
      bytes += value.byteLength;
      if (bytes > JSON_BODY_MAX_BYTES) {
        // Cancel both arms without awaiting the first tee arm (it may wait for
        // the other arm). No route handler or JSON parser is invoked on 413.
        void reader.cancel().catch(() => undefined);
        void request.body?.cancel().catch(() => undefined);
        return true;
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    void request.body?.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function createScheduledHandler({
  budget,
  denials,
}: {
  budget: BudgetTracker;
  denials: DenialAggregator;
}): (event: ScheduledEvent, env: WorkerEnv, ctx: ExecutionContext) => Promise<void> {
  return async (_event, env, _ctx) => {
    // Cron の起動自体を sweep 主体のリクエストとして計上する（空振りでも1回）。
    budget.recordRequest("sweep");
    const disposedConversationIds: string[] = [];
    try {
      await runLeaseSweep(env.APP_DB, {
        budget,
        onDisposed: (conversationId) => disposedConversationIds.push(conversationId),
      });
    } catch {
      logFailure("sweep");
    }
    // 処分が確定した会話だけを1回で通知する（処分が無ければ空配列で何もしない）。
    try {
      await notifyConversationChanged(env, disposedConversationIds);
    } catch {
      // 通知経路の失敗は確定済みの処分や後続処理へ波及させない。
    }

    try {
      const nowIso = new Date().toISOString();
      // 閉じた窓だけを保存する。保存に失敗したエントリは集約へ戻し、次回に再試行する。
      for (const entry of denials.drainClosed()) {
        const saved = await recordAuditCounted(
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
          budget,
        );
        if (!saved) {
          denials.restore([entry]);
          logFailure("denialRestore");
        }
      }
    } catch {
      logFailure("denialFlush");
    }
  };
}

export function createApp({
  now = Date.now,
  failures = createUnauthFailureCounter(now),
  signInCounter = createFixedWindowCounter(),
  factoryCounter = createFixedWindowCounter(),
  authFor = createAuth,
  connectionCheckPort,
  budget = createBudgetTracker(now),
  denials = createDenialAggregator(now),
}: AppOptions = {}) {
  const worker = new Hono<AppEnv>({
    getPath: (request) => new URL(request.url).pathname,
  });
  worker.onError((error, c) => {
    // Typed HTTP validation responses remain unchanged; do not hand unexpected exceptions to Hono’s console logger.
    if (error instanceof HTTPException) return error.getResponse();
    const id = crypto.randomUUID();
    logFailure("request", id, error);
    return c.json({ error: "internal_error", trace_id: id }, 500);
  });
  const verifyOrigin = requireOrigin(failures);

  worker.use("*", async (c, next) => {
    await next();
    // 全 HTTP 応答へ共通のセキュリティヘッダーを付ける（共通経路で1箇所）。
    // WebSocket の 101 応答はヘッダーを書き換えられないため対象外にする。
    // 対象外の判定は要求ヘッダーではなく実際の応答で行う：Upgrade を要求しても
    // 切り替わらなかった通常 HTTP 応答（認証失敗の 401 等）には付ける。
    if (c.res.status !== 101) {
      c.header("X-Content-Type-Options", "nosniff");
      c.header("X-Frame-Options", "DENY");
      c.header("Referrer-Policy", "no-referrer");
    }
  });

  worker.use("*", (c, next) => {
    // 全リクエストを全体件数へちょうど1回計上し、/api/v1/ 配下は主体にも分類する。
    // 主体対応：Runner の結果確定（complete）→ result_commit、Runner の実行系
    // （claim/started/heartbeat/fail/cancelled）→ heartbeat_report、UI の読み取り → polling、
    // UI の書き込み・管理操作 → admin。それ以外（/health、/api/auth/*）は全体のみ。
    const path = c.req.path;
    if (path.startsWith("/api/v1/runner/")) {
      budget.recordRequest(path.endsWith("/complete") ? "result_commit" : "heartbeat_report");
    } else if (path.startsWith("/api/v1/")) {
      budget.recordRequest(c.req.raw.method === "GET" ? "polling" : "admin");
    } else {
      budget.recordUnclassifiedRequest();
    }
    return next();
  });

  worker.use("*", requirePublicHost(failures));

  // Rate-limit the exact POST entrances before reading even oversized bodies.
  // Sign-in retains the existing Origin-before-limiter ordering. The factory
  // endpoint is token-authenticated (no UI session/Origin); the registration
  // helper inserts it before the /api/v1/* gate, but after these middleware.
  worker.post("/api/auth/sign-in/email", verifyOrigin, limitSignIn(failures, signInCounter, now));
  worker.post("/api/auth/sign-in/social", verifyOrigin, limitSignIn(failures, signInCounter, now));
  worker.post(
    "/api/v1/factory/board-cards",
    async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      await next();
      // Only count failed credential checks, not blocked IPs or invalid input.
      // The exact factory handler returns 401 on a missing/invalid Bearer or
      // an unconfigured token. Other API routes never pass this middleware.
      if (c.res.status === 401) failures.record("factory_ingest_unauthorized");
    },
    limitSignIn(failures, factoryCounter, now, "factory_ingest"),
  );

  worker.use("*", async (c, next) => {
    if (needsJsonBodyLimit(c.req.method, c.req.path)) {
      let tooLarge: boolean;
      try {
        tooLarge = await exceedsJsonBodyLimit(c.req.raw);
      } catch {
        c.header("Cache-Control", "private, no-store");
        return c.json({ error: "invalid_body" }, 400);
      }
      if (tooLarge) {
        c.header("Cache-Control", "private, no-store");
        return c.json({ error: "payload_too_large" }, 413);
      }
    }
    return next();
  });

  // Fixed instance only. Forward no arbitrary route; auth is checked in the DO.
  worker.on(
    ["GET", "POST"],
    ["/gadget-link/import", "/gadget-link/stage", "/gadget-link/diagnostics"],
    async (c) => {
      const ns = c.env.GADGET_LINK;
      if (
        !ns ||
        (c.req.header("Origin") !== undefined &&
          c.req.header("Origin") !== c.get("publicOrigin").origin)
      )
        return c.notFound();
      try {
        return await ns.get(ns.idFromName("gadget-link:muse_gadget")).fetch(c.req.raw);
      } catch {
        return c.json({ error: "operation_unconfirmed" }, 503);
      }
    },
  );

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

  worker.post("/api/auth/sign-in/email", handleAuth);
  // Public capability is deliberately one boolean, no binding/credential diagnostics.
  const googleEnabled = (env: WorkerEnv) => !!googleConfig(env) && googlePublicationReady(env);
  worker.get("/api/auth/google-capability", verifyOrigin, (c) => {
    if (c.req.method !== "GET") return c.notFound();
    c.header("Cache-Control", "no-store");
    return c.json({ enabled: googleEnabled(c.env) });
  });
  worker.post("/api/auth/sign-in/social", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!googleEnabled(c.env)) return c.json({ error: "unavailable" }, 503);
    let b: unknown;
    try {
      b = await c.req.raw.json();
    } catch {
      return c.json({ error: "invalid" }, 400);
    }
    if (
      !b ||
      typeof b !== "object" ||
      Array.isArray(b) ||
      Object.keys(b).length !== 1 ||
      !("provider" in b) ||
      b.provider !== "google"
    )
      return c.json({ error: "invalid" }, 400);
    const origin = c.get("publicOrigin").origin;
    const headers = new Headers();
    for (const key of ["origin", "cookie", "referer"]) {
      const v = c.req.header(key);
      if (v) headers.set(key, v);
    }
    headers.set("Content-Type", "application/json");
    // The caller cannot request an id-token path, sign-up, linking, or choose a callback.
    const r = await authFor(c.env).handler(
      new Request(origin + "/api/auth/sign-in/social", {
        method: "POST",
        headers,
        body: JSON.stringify({
          provider: "google",
          callbackURL: origin + "/login?g=ok",
          errorCallbackURL: origin + "/login?g=failed",
          disableRedirect: true,
        }),
      }),
    );
    return r;
  });
  worker.get("/api/auth/callback/google", verifyOrigin, async (c) => {
    if (c.req.method !== "GET") return c.notFound();
    if (!googleEnabled(c.env)) return c.redirect("/login?g=unavailable", 303);
    // Only acceptance after the normal Better Auth handler; never process Google tokens ourselves.
    const r = await createAuth(c.env, { googleCallback: true }).handler(c.req.raw);
    const location = r.headers.get("Location");
    if (!location) return c.redirect("/login?g=invalid", 303);
    let to: URL;
    try {
      to = new URL(location, c.get("publicOrigin").origin);
    } catch {
      return c.redirect("/login?g=invalid", 303);
    }
    if (to.origin !== c.get("publicOrigin").origin || to.pathname !== "/login")
      return c.redirect("/login?g=invalid", 303);
    const result =
      to.searchParams.get("g") === "ok" && !to.searchParams.has("error")
        ? "ok"
        : to.searchParams.get("error") === "access_denied"
          ? "cancel"
          : to.searchParams.get("error") === "google_denied"
            ? "denied"
            : "invalid";
    // Do not forward upstream error_description, state, code, or arbitrary Location.
    const clean = new Headers({
      Location: "/login?g=" + result,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    for (const cookie of r.headers.getSetCookie()) clean.append("Set-Cookie", cookie);
    return new Response(null, { status: 303, headers: clean });
  });
  worker.post("/api/auth/sign-out", verifyOrigin, handleAuth);
  worker.get("/api/auth/get-session", verifyOrigin, (c, next) => {
    // Hono は HEAD を GET のルートにディスパッチするため、実際のメソッドを確認する。
    return c.req.raw.method === "GET" ? handleAuth(c, next) : c.notFound();
  });

  // 緊急切断と稼働状況の取得だけは Runner 側の資格情報では実行できず、UI 側の権限
  // （単一利用者セッション＋Origin 検査）を通す。それ以外の Runner 経路は Bearer 認証。
  const disconnectAllPath = "/api/v1/runner/ws/disconnect-all";
  const runnerStatusPath = "/api/v1/runner/status";
  const seatWsPath = "/api/v1/seat/ws";
  const isSeatWsPath = (method: string, path: string) => method === "GET" && path === seatWsPath;
  // EV-1b 配線時判断（2026-12-26）：中継はブラウザではなく VM のプログラムで、認証は
  //   routes.ts が接続別 Bearer（actor＋seat_relay）で行う。Origin 検査はブラウザ経由の
  //   偽装への対策であり、環境資格情報を持たないこの経路では UI ゲートの除外が /mcp と
  //   同じ扱いになる。ルート側に Origin 検査は置かない。
  const seatEventsPathPrefix = "/api/v1/seat-events/";
  const isSeatEventsPath = (path: string) => path.startsWith(seatEventsPathPrefix);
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
    if (
      isRunnerBearerPath(c.req.method, c.req.path) ||
      isSeatWsPath(c.req.method, c.req.path) ||
      isSeatEventsPath(c.req.path)
    ) {
      return next();
    }
    await next();
    c.header("Cache-Control", "private, no-store");
  });
  const verifySingleUser = requireSingleUser(failures, authFor, denials);
  worker.use("/api/v1/*", async (c, next) => {
    if (
      isRunnerBearerPath(c.req.method, c.req.path) ||
      isSeatWsPath(c.req.method, c.req.path) ||
      isSeatEventsPath(c.req.path)
    ) {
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
  registerSettingsRoutes(worker, { now, connectionCheckPort, budget });
  registerRunnerHubRoutes(worker);
  registerSeatWsRoutes(worker);
  registerWebSyncRoutes(worker);
  // EV-1b 配線時判断（2026-12-26）：計数ミドルウェアの分類（GET=polling／POST=admin）は
  //   観測専用で挙動に影響しないため、中継の反復取得もそのまま数える。
  registerSeatEventRoutes(worker, { now });
  registerRunnerStatusRoutes(worker, { now: () => new Date(now()) });
  registerJobRoutes(worker, { now, budget });
  registerBoardRoutes(worker, { now });
  registerFactoryIngestRoutes(worker);
  registerNotificationRoutes(worker);
  registerQuotaRoutes(worker);
  registerLessonRoutes(worker, { now });
  registerJobDetailRoutes(worker, { now });
  registerTaskRoutes(worker, { now });
  registerTaskOrganizeRoutes(worker, { now });
  registerDocumentRoutes(worker, { now });
  registerConversationRoutes(worker, { now });

  // 読み口（MCP）は /api/v1/* の外に置き、人間用セッションゲートとも Runner Bearer とも
  // 別の主体解決（接続レコード＋Bearer）を通す。
  registerMcpRoutes(worker, { now });

  return Object.assign(worker, { scheduled: createScheduledHandler({ budget, denials }) });
}

const budget = createBudgetTracker();
const denials = createDenialAggregator();

export const app = createApp({ budget, denials });

export default {
  fetch: app.fetch,
  scheduled: app.scheduled,
};
