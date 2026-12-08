import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env";
import type { UnauthFailureCounter } from "../observability/unauth-failures";

const encoder = new TextEncoder();

export function timingSafeEqual(left: string, right: string): boolean {
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  if (leftBytes.length !== rightBytes.length) {
    return false;
  }

  let difference = 0;
  for (const [index, byte] of leftBytes.entries()) {
    difference |= byte ^ (rightBytes[index] ?? 0);
  }

  return difference === 0;
}

export function requireRunnerBearer(failures: UnauthFailureCounter): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    // Cloudflare Access はエッジで検証する。Worker は Runner の Bearer を検証する。
    const token = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(
      c.req.header("Authorization") ?? "",
    )?.[1];
    const current = c.env.RUNNER_AUTH_TOKEN;
    const upcoming = c.env.RUNNER_AUTH_TOKEN_NEXT;
    const matchesCurrent = !!token && !!current && timingSafeEqual(token, current);
    const matchesUpcoming = !!token && !!upcoming && timingSafeEqual(token, upcoming);

    if (!matchesCurrent && !matchesUpcoming) {
      failures.record("unauthenticated");
      return c.json({ error: "unauthorized" }, 401);
    }

    await next();
  };
}
