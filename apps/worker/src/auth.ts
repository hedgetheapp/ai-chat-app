import { betterAuth } from "better-auth";
import type { WorkerEnv } from "./env";
import { resolvePublicOrigin } from "./env";

export function createAuth(env: WorkerEnv, options?: { allowSignUp?: boolean }) {
  const publicOrigin = resolvePublicOrigin(env.PUBLIC_ORIGIN);
  if (!publicOrigin) {
    throw new Error("Invalid PUBLIC_ORIGIN");
  }

  return betterAuth({
    database: env.AUTH_DB,
    baseURL: publicOrigin.origin,
    basePath: "/api/auth",
    trustedOrigins: [publicOrigin.origin],
    secret: env.BETTER_AUTH_SECRET,
    emailAndPassword: {
      enabled: true,
      // T-07 の管理コマンドによる初回作成時のみ許可する。
      disableSignUp: options?.allowSignUp !== true,
    },
    session: {
      expiresIn: 7 * 24 * 60 * 60,
      updateAge: 24 * 60 * 60,
      cookieCache: { enabled: false },
    },
    // B7 の試行制限は Worker がパスワード検証前に IP 単位で行う。
    // 二重制限でしきい値が不定になるのを避けるため、組み込み制限は無効化する。
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
  });
}

export type Auth = ReturnType<typeof createAuth>;
