import { normalEmail } from "../security/google-binding";
import { type AdminDeps, classifyAdminState } from "./core";

type Grant = {
  id: string;
  origin: string;
  audience: string;
  sub: string;
  approvedEmail: string;
  authUserId: string;
  appUserId: string;
  consumed: number;
  validUntilMs: number;
};
type Binding = {
  grantId: string;
  origin: string;
  audience: string;
  sub: string;
  approvedEmail: string;
  authUserId: string;
  appUserId: string;
  active: number;
  version: number;
};
function refuse(): never {
  throw new Error("Google management stopped");
}

// stdin carries an opaque grant reference, not proof of verified identity; direct subject/email
// input is intentionally unsupported. Expiry is decided by the trusted issuer, not this CLI.
export async function manageGoogle(
  deps: AdminDeps,
  op: "google-register" | "google-revoke",
  grantId: string,
) {
  if (!grantId || grantId !== grantId.trim()) return refuse();
  const state = await classifyAdminState(deps);
  if (state.kind !== "complete") return refuse();
  const db = deps.env.AUTH_DB,
    origin = deps.env.PUBLIC_ORIGIN,
    audience = deps.env.GOOGLE_CLIENT_ID;
  if (!audience || /\s/.test(audience)) return refuse();
  const g = await db
    .prepare("SELECT * FROM google_verified_grant WHERE id=?")
    .bind(grantId)
    .first<Grant>();
  if (
    !g ||
    g.origin !== origin ||
    g.audience !== audience ||
    !g.sub.trim() ||
    !g.approvedEmail ||
    normalEmail(g.approvedEmail) !== g.approvedEmail ||
    normalEmail(state.user.email) !== g.approvedEmail ||
    g.authUserId !== state.user.id ||
    g.appUserId !== state.appUser.id
  )
    return refuse();
  const rows = await db.prepare("SELECT * FROM google_prebinding").all<Binding>();
  const accounts = await db
    .prepare("SELECT accountId,userId FROM account WHERE providerId='google'")
    .all<{ accountId: string; userId: string }>();
  if (!rows.success || !accounts.success) return refuse();
  if (rows.results.length || accounts.results.length) {
    const b = rows.results[0],
      a = accounts.results[0];
    if (
      !b ||
      !a ||
      rows.results.length !== 1 ||
      accounts.results.length !== 1 ||
      b.grantId !== g.id ||
      g.consumed !== 1 ||
      b.sub !== g.sub ||
      a.accountId !== g.sub ||
      a.userId !== g.authUserId ||
      b.authUserId !== g.authUserId ||
      b.appUserId !== g.appUserId ||
      b.approvedEmail !== g.approvedEmail ||
      b.origin !== origin ||
      b.audience !== audience
    )
      return refuse();
    if (op === "google-register") return b.active === 1 ? "already-registered" : refuse();
    if (b.active === 0) return "already-revoked";
    const r = await db
      .prepare(
        "UPDATE google_prebinding SET active=0,version=version+1 WHERE grantId=? AND active=1 AND version=?",
      )
      .bind(g.id, b.version)
      .run();
    if (r.meta.changes !== 1) return refuse();
    return "revoked"; // no deletion or retroactive session invalidation
  }
  if (op !== "google-register" || g.consumed !== 0) return refuse();
  const now = (deps.now ?? Date.now)(),
    when = new Date(now).toISOString();
  // No partial success: if the conditional grant update did not affect one row, the
  // next INSERT deliberately violates account.id NOT NULL. D1 batch rolls all statements back.
  const accountRowId = crypto.randomUUID();
  await db.batch([
    db
      .prepare(
        "UPDATE google_verified_grant SET consumed=1 WHERE id=? AND consumed=0 AND validUntilMs>? " +
          "AND origin=? AND audience=? AND sub=? AND authUserId=? AND appUserId=? AND approvedEmail=? " +
          "AND EXISTS(SELECT 1 FROM user WHERE id=? AND email=?) AND (SELECT count(*) FROM user)=1",
      )
      .bind(
        g.id,
        now,
        origin,
        audience,
        g.sub,
        g.authUserId,
        g.appUserId,
        g.approvedEmail,
        g.authUserId,
        state.user.email,
      ),
    db
      .prepare(
        "INSERT INTO account(id,accountId,providerId,userId,createdAt,updatedAt) VALUES(CASE WHEN changes()=1 THEN ? ELSE NULL END,?,'google',?,?,?)",
      )
      .bind(accountRowId, g.sub, g.authUserId, when, when),
    db
      .prepare(
        "INSERT INTO google_prebinding(accountRowId,provider,sub,approvedEmail,authUserId,appUserId,origin,audience,grantId,active,version) VALUES(?,'google',?,?,?,?,?,?,?,1,1)",
      )
      .bind(
        accountRowId,
        g.sub,
        g.approvedEmail,
        g.authUserId,
        g.appUserId,
        origin,
        audience,
        g.id,
      ),
  ]);
  return "registered";
}
