import type { MiddlewareHandler } from "hono";
import { createAuth } from "../auth";
import type { AppEnv, WorkerEnv } from "../env";
import type { DenialAggregator } from "../observability/denial-aggregation";
import type { UnauthFailureCounter } from "../observability/unauth-failures";

type AppUser = {
  id: string;
  auth_subject_id: string;
};

export function requireSingleUser(
  failures: UnauthFailureCounter,
  authFor: (env: WorkerEnv) => ReturnType<typeof createAuth> = createAuth,
  denials?: DenialAggregator,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    let sessionCookies: string[] = [];
    const appendSessionCookies = () => {
      for (const cookie of sessionCookies) {
        c.header("Set-Cookie", cookie, { append: true });
      }
    };

    try {
      const { response: session, headers } = await authFor(c.env).api.getSession({
        headers: c.req.raw.headers,
        returnHeaders: true,
      });
      sessionCookies = headers?.getSetCookie() ?? [];

      if (!session) {
        failures.record("unauthenticated");
        appendSessionCookies();
        return c.json({ error: "unauthorized" }, 401);
      }

      const { results } = await c.env.APP_DB.prepare(
        "SELECT id, auth_subject_id FROM app_users",
      ).all<AppUser>();
      const [appUser] = results;
      if (results.length !== 1 || !appUser || appUser.auth_subject_id !== session.user.id) {
        failures.record("single_user_rejected");
        if (denials) {
          // 操作名は固定値にし、生のパス片を集約キーや summary に残さない。
          // 対象は認証済み主体そのもの（app_users と一致しない認証ユーザー）。
          denials.record({
            actorId: session.user.id,
            operation: "require_single_user",
            targetType: "app_user",
            targetId: session.user.id,
            reason: "single_user_mismatch",
          });
        }
        // 認可拒否でセッションは失効させない。UI は /me の 403 で通常画面への遷移を止める。
        appendSessionCookies();
        return c.json({ error: "forbidden" }, 403);
      }

      c.set("appUserId", appUser.id);
    } catch {
      appendSessionCookies();
      return c.json({ error: "internal_server_error" }, 500);
    }

    await next();
    appendSessionCookies();
  };
}
