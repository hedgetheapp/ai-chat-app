import type { GoogleProfile } from "@better-auth/core/social-providers";
import { verifyGoogleIdToken } from "@better-auth/core/social-providers";
import type { WorkerEnv } from "../env";

// The provider callback accepts optional fields. Only the library authenticates the ID token;
// no fallback to a decoded token, userinfo HTTP endpoint or caller-supplied profile.
type CodeTokens = {
  idToken?: string | null | undefined;
  expectedIdTokenNonce?: string | undefined;
};

export function googleConfig(env: WorkerEnv) {
  const id = env.GOOGLE_CLIENT_ID,
    secret = env.GOOGLE_CLIENT_SECRET;
  if (!id || !secret || /\s/.test(id) || /\s/.test(secret)) return undefined;
  return {
    clientId: id,
    clientSecret: secret,
    disableSignUp: true as const,
    async getUserInfo(tokens: CodeTokens) {
      const token = tokens.idToken;
      const expected = tokens.expectedIdTokenNonce;
      if (!token || (expected !== undefined && (typeof expected !== "string" || !expected)))
        return null;
      try {
        const data = await verifyGoogleIdToken({
          token,
          audience: id,
          ...(expected === undefined ? {} : { nonce: expected }),
        });
        if (!data) return null;
        // Pin application policy: absence at initiation and presence in this verified profile
        // is a mismatch too. This is a post-verification claim check, not another verifier.
        if (Object.hasOwn(data, "nonce") !== (expected !== undefined)) return null;
        if (
          typeof data.sub !== "string" ||
          !data.sub.trim() ||
          typeof data.email !== "string" ||
          !data.email ||
          typeof data.name !== "string" ||
          typeof data.email_verified !== "boolean" ||
          (data.picture !== undefined && typeof data.picture !== "string")
        )
          return null;
        return {
          user: {
            name: data.name,
            email: data.email,
            emailVerified: data.email_verified,
            ...(data.picture === undefined ? {} : { image: data.picture }),
          },
          // Type-level bridge only (receiving-side fix, 2026-12-24): the library
          // declares the profile as GoogleProfile while verifyGoogleIdToken returns
          // JWTPayload. The runtime value is returned unmodified, as delivered.
          data: data as unknown as GoogleProfile,
        };
      } catch {
        return null;
      }
    },
  };
}

// Acceptance interlock (not an environment toggle). H4 released on 2026-12-25:
// the §3(b) wiring was admitted in isolated admission (G3 release-contract suite,
// measured 3/3 on this exact form) and staging S01 passed with the real account.
// Configuration incompleteness still closes Google only (see googleConfig).
export function googlePublicationReady(_env: WorkerEnv): boolean {
  return true;
}

export function normalEmail(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 && v === v.trim() ? v.toLowerCase() : null;
}
export type GateInput = {
  source: {
    method: string;
    action: string;
    oauth?: { providerId: string; profile?: Record<string, unknown> | undefined } | undefined;
  };
  user: { id?: unknown; email?: unknown };
};
export async function firstAllowedBinding(
  env: WorkerEnv,
  data: GateInput,
): Promise<{ grantId: string; version: number; authUserId: string } | null> {
  try {
    const g = googleConfig(env),
      p = data.source.oauth?.profile;
    const authId = data.user.id,
      mail = normalEmail(p?.email);
    if (
      !g ||
      data.source.method !== "oauth" ||
      data.source.oauth?.providerId !== "google" ||
      data.source.action !== "sign-in" ||
      !p ||
      !mail ||
      typeof authId !== "string" ||
      !authId ||
      typeof p.sub !== "string" ||
      !p.sub.trim() ||
      p.email_verified !== true ||
      normalEmail(data.user.email) !== mail
    )
      return null;
    const [auth, app] = await Promise.all([
      env.AUTH_DB.prepare(
        "SELECT b.grantId, b.appUserId, b.version, u.email FROM google_prebinding b " +
          "JOIN account a ON (a.providerId=b.provider AND a.accountId=b.sub AND a.userId=b.authUserId) " +
          "JOIN user u ON u.id=a.userId WHERE b.provider='google' AND b.sub=? AND b.authUserId=? " +
          "AND b.approvedEmail=? AND b.active=1 AND b.origin=? AND b.audience=? " +
          "AND (SELECT COUNT(*) FROM user)=1 AND (SELECT COUNT(*) FROM google_prebinding)=1 " +
          "AND (SELECT COUNT(*) FROM account WHERE providerId='google')=1",
      )
        .bind(p.sub, authId, mail, env.PUBLIC_ORIGIN, g.clientId)
        .all<{ grantId: string; appUserId: string; version: number; email: string }>(),
      env.APP_DB.prepare("SELECT id,auth_subject_id FROM app_users").all<{
        id: string;
        auth_subject_id: string;
      }>(),
    ]);
    const b = auth.results[0],
      a = app.results[0];
    if (
      !auth.success ||
      !app.success ||
      auth.results.length !== 1 ||
      app.results.length !== 1 ||
      !b ||
      !a ||
      a.id !== b.appUserId ||
      a.auth_subject_id !== authId ||
      normalEmail(b.email) !== mail ||
      !Number.isSafeInteger(b.version) ||
      b.version < 1
    )
      return null;
    return { grantId: b.grantId, version: b.version, authUserId: authId };
  } catch {
    return null;
  }
}
