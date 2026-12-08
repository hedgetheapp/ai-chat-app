import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env";
import type { UnauthFailureCounter } from "../observability/unauth-failures";

const stateChangingMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function requireOrigin(failures: UnauthFailureCounter): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (
      stateChangingMethods.has(c.req.raw.method) &&
      c.req.header("Origin") !== c.get("publicOrigin").origin
    ) {
      failures.record("origin_rejected");
      return c.json({ error: "forbidden" }, 403);
    }

    await next();
  };
}
