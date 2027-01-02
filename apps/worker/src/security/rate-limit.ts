import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env";
import type { UnauthFailureCounter } from "../observability/unauth-failures";

const defaultMax = 10;
const defaultWindowSec = 60;

export function createFixedWindowCounter() {
  const counts = new Map<string, number>();
  let activeWindowStart: number | undefined;
  let activeWindowMs: number | undefined;

  return {
    allow(key: string, now: number, max: number, windowMs: number): boolean {
      const windowStart = Math.floor(now / windowMs) * windowMs;
      if (windowStart !== activeWindowStart || windowMs !== activeWindowMs) {
        counts.clear();
        activeWindowStart = windowStart;
        activeWindowMs = windowMs;
      }

      const count = counts.get(key) ?? 0;
      if (count >= max) {
        return false;
      }

      counts.set(key, count + 1);
      return true;
    },
  };
}

export type FixedWindowCounter = ReturnType<typeof createFixedWindowCounter>;

function positiveInteger(value: string | number | undefined, fallback: number): number {
  if (typeof value === "string" && !/^[0-9]+$/.test(value)) {
    return fallback;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function limitSignIn(
  failures: UnauthFailureCounter,
  fallback: FixedWindowCounter,
  now: () => number,
  scope: "sign_in" | "factory_ingest" = "sign_in",
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const ip = c.req.header("CF-Connecting-IP")?.trim() || "unknown";
    // Keep the original sign-in key. Factory traffic from the same IP has its
    // own budget in both the Cloudflare binding and the local fallback.
    const key = scope === "factory_ingest" ? `factory_ingest:${ip}` : ip;
    const binding = c.env.SIGNIN_RATE_LIMITER;
    let allowed: boolean;

    if (binding) {
      ({ success: allowed } = await binding.limit({ key }));
    } else {
      // バインディングのないローカル環境・テスト用のプロセス内フォールバック。
      const max = positiveInteger(c.env.SIGNIN_RATE_LIMIT_MAX, defaultMax);
      const windowSec = positiveInteger(c.env.SIGNIN_RATE_LIMIT_WINDOW_SEC, defaultWindowSec);
      allowed = fallback.allow(key, now(), max, windowSec * 1_000);
    }

    if (!allowed) {
      failures.record(
        scope === "factory_ingest" ? "factory_ingest_rate_limited" : "sign_in_rate_limited",
      );
      return c.json({ error: "too_many_requests" }, 429);
    }

    await next();
  };
}
