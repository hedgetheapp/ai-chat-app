import type { WorkerEnv } from "../env";

export function googleConfig(env: WorkerEnv) {
  const id = env.GOOGLE_CLIENT_ID,
    secret = env.GOOGLE_CLIENT_SECRET;
  if (!id || !secret || /\s/.test(id) || /\s/.test(secret)) return undefined;
  return { clientId: id, clientSecret: secret, disableSignUp: true as const };
}

// NOT an environment toggle. Until the G2 identity and atomic session proofs both exist,
// neither supplying two secrets nor planting a matching row can turn on Google.
export function googlePublicationReady(_env: WorkerEnv): boolean {
  return false;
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
