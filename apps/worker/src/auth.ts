import { betterAuth } from "better-auth";
import type { WorkerEnv } from "./env";
import { resolvePublicOrigin } from "./env";

import {
  firstAllowedBinding,
  googleConfig,
  googlePublicationReady,
} from "./security/google-binding";

export function createAuth(
  env: WorkerEnv,
  options?: { allowSignUp?: boolean; googleCallback?: boolean },
) {
  const publicOrigin = resolvePublicOrigin(env.PUBLIC_ORIGIN);
  if (!publicOrigin) {
    throw new Error("Invalid PUBLIC_ORIGIN");
  }

  const google = googleConfig(env);
  const callback = options?.googleCallback === true;
  let proof: Awaited<ReturnType<typeof firstAllowedBinding>> = null;
  return betterAuth({
    socialProviders: google ? { google } : {},
    account: { accountLinking: { disableImplicitLinking: true }, updateAccountOnSignIn: false },
    user: {
      validateUserInfo: async (data) => {
        if (data.source.method !== "oauth")
          return callback ? { error: "google_denied" } : undefined;
        if (data.source.oauth?.providerId !== "google") return { error: "google_denied" };
        const v = await firstAllowedBinding(env, data);
        if (v === null) return { error: "google_denied" };
        if (!callback || proof || !googlePublicationReady(env))
          return { error: "google_unavailable" };
        proof = v;
      },
    },
    databaseHooks: {
      session: {
        create: {
          before: async (row) => {
            if (!callback) return;
            if (!proof || proof.authUserId !== row.userId || !googlePublicationReady(env))
              return false;
            const p = proof;
            proof = null;
            return { data: { ...row, googleGrantId: p.grantId, googleVersion: p.version } };
          },
        },
      },
    },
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
      additionalFields: {
        googleGrantId: { type: "string", required: false, input: false, returned: false },
        googleVersion: { type: "number", required: false, input: false, returned: false },
      },
      expiresIn: 7 * 24 * 60 * 60,
      updateAge: 24 * 60 * 60,
      cookieCache: { enabled: true, maxAge: 300 },
    },
    // B7 の試行制限は Worker がパスワード検証前に IP 単位で行う。
    // 二重制限でしきい値が不定になるのを避けるため、組み込み制限は無効化する。
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
  });
}

export type Auth = ReturnType<typeof createAuth>;
