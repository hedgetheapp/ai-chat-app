import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env";
import { resolvePublicOrigin } from "../env";
import type { UnauthFailureCounter } from "../observability/unauth-failures";

export function requirePublicHost(failures: UnauthFailureCounter): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const publicOrigin = resolvePublicOrigin(c.env?.PUBLIC_ORIGIN);
    if (!publicOrigin) {
      if (c.req.path === "/health") {
        await next();
        return;
      }

      return c.json({ error: "configuration_error" }, 500);
    }

    if (new URL(c.req.url).host !== publicOrigin.host) {
      failures.record("host_mismatch");
      return c.notFound();
    }

    c.set("publicOrigin", publicOrigin);
    await next();
  };
}
