// §3(b) release acceptance tests. No fetch passthrough; test-only issuer fixture and databases.
// This suite does NOT bypass gate H4. A closed candidate is NOT a passing release.
// The reporter logs only enum-like fixture names and counts; no assertions print identifiers.
// Receiving-side disposition (2026-12-24): this suite runs only against the isolated
// H4-open variant (wave6-work/ui-v2-a1-g3-isolated, googlePublicationReady flipped there
// only; measured 3/3 passed there on 2026-12-24). In this closed candidate it is skipped,
// mirroring the google-g2-order archive skip; it is not release evidence by itself.
// Review B mandatory 1 (job-20261224-080658-c4f4): the negative cases must distinguish
// "no session" from "the session INSERT was attempted and rejected at determination
// point F". The recorder therefore classifies a failed statement by whether its error
// is the F trigger's own denial (enum only, never the message text), a tap marker and
// the binding-mutation event fix the order H -> mutation -> INSERT attempt, and the
// version mutation goes through the recorded DB so it appears in that order.
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AdminDeps } from "../src/admin/core";
import { manageGoogle } from "../src/admin/google";
import { createAuth } from "../src/auth";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const tap = vi.hoisted(() => ({ run: undefined as (() => Promise<void>) | undefined, hits: 0 }));
vi.mock("better-auth", async (original) => {
  const mod = await original<typeof import("better-auth")>();
  const wrap = (o: Parameters<typeof mod.betterAuth>[0]) => {
    const orig = o.user?.validateUserInfo;
    if (!orig) return mod.betterAuth(o);
    const next: typeof orig = async (...args) => {
      const decision = await orig(...args);
      if (decision === undefined && args[0].source.method === "oauth" && tap.run) {
        const fn = tap.run;
        tap.run = undefined;
        tap.hits++;
        await fn();
      }
      return decision;
    };
    return mod.betterAuth({ ...o, user: { ...o.user, validateUserInfo: next } });
  };
  return { ...mod, betterAuth: wrap as typeof mod.betterAuth };
});
afterEach(() => {
  tap.run = undefined;
  tap.hits = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Sql = { op: "INSERT" | "UPDATE" | "DELETE" | "SELECT" | "OTHER"; table: string | null };
type DbEvent = Sql & {
  kind: "db";
  db: "auth" | "app";
  changes: number | null;
  rows: number | null;
  ok: boolean;
  // Classification of a failed statement: "f_denied" when the error is the F
  // trigger's own RAISE(ABORT, 'google_session_denied'); the message text itself
  // is never recorded or printed.
  errorKind: "f_denied" | "other" | null;
};
type Ev = DbEvent | { kind: "tap" };
const dbEvents: Ev[] = [];
let recordDb = false;
function log(event: DbEvent) {
  if (recordDb) dbEvents.push(event);
}
function classify(sql: string): Sql {
  const text = sql.trimStart().replace(/'(?:''|[^'])*'/g, "''");
  const head = /^(insert\s+into|update|delete\s+from|select)\b/i.exec(text);
  if (!head) return { op: "OTHER", table: null };
  const op = head[0].split(/\s/)[0]?.toUpperCase() as Sql["op"];
  const name =
    op === "SELECT"
      ? /\bfrom\s+[["`]?([a-z_]\w*)\b/i.exec(text)
      : /^\s*[["`]?([a-z_]\w*)\b/i.exec(text.slice(head[0].length));
  return { op, table: name?.[1]?.toLowerCase() ?? null };
}

function delegate(target: object, key: PropertyKey) {
  const value = Reflect.get(target, key, target);
  return typeof value === "function" ? value.bind(target) : value;
}

function recordedDb(database: D1Database, db: DbEvent["db"]): D1Database {
  const originals = new WeakMap<D1PreparedStatement, { raw: D1PreparedStatement; sql: Sql }>();

  // 完了順を採る。例外は finally で記録後にそのまま伝播する。
  // batch は一括成否で、同じ完了点に属する文を入力順に並べる。
  async function execute<T>(statements: Sql[], call: () => Promise<T>, method?: string) {
    let ok = false;
    let changes: number | null = null;
    let rows: number | null = null;
    let errorKind: DbEvent["errorKind"] = null;
    try {
      const result = await call();
      if (method === "run") changes = (result as D1Result).meta.changes ?? null;
      if (method === "all") rows = (result as D1Result).results.length;
      ok = method !== "batch" || (result as D1Result[]).every((r) => r.success);
      return result;
    } catch (err) {
      errorKind =
        err instanceof Error && err.message.includes("google_session_denied")
          ? "f_denied"
          : "other";
      throw err;
    } finally {
      for (const sql of statements) log({ kind: "db", db, ...sql, changes, rows, ok, errorKind });
    }
  }

  function wrap(raw: D1PreparedStatement, sql: Sql): D1PreparedStatement {
    const proxy = new Proxy(raw, {
      get(target, key) {
        if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args), sql);
        if (key === "run" || key === "all" || key === "first" || key === "raw") {
          return (...args: unknown[]) =>
            execute([sql], () => Reflect.apply(target[key], target, args), key);
        }
        return delegate(target, key);
      },
    }) as D1PreparedStatement;
    originals.set(proxy, { raw, sql });
    return proxy;
  }

  return new Proxy(database, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), classify(sql));
      if (key === "exec") return (sql: string) => execute([classify(sql)], () => target.exec(sql));
      if (key === "batch") {
        return (statements: D1PreparedStatement[]) => {
          const parts = statements.map(
            (raw) =>
              originals.get(raw) ?? {
                raw,
                sql: { op: "OTHER" as const, table: null },
              },
          );
          return execute(
            parts.map((p) => p.sql),
            () => target.batch(parts.map((p) => p.raw)),
            "batch",
          );
        };
      }
      return delegate(target, key);
    },
  }) as D1Database;
}

const enc = new TextEncoder();
function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? enc.encode(data) : data;
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
type TestKey = { kid: string; privateKey: CryptoKey; jwk: Record<string, unknown> };
async function makeKey(kid: string): Promise<TestKey> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in pair)) throw new Error("Expected an RSA key pair");
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: "RS256", use: "sig" } };
}
async function mint(key: TestKey, claims: Record<string, unknown>): Promise<string> {
  const input =
    b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid })) +
    "." +
    b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, enc.encode(input));
  return input + "." + b64url(new Uint8Array(sig));
}

const origin = PUBLIC_ORIGIN,
  cb = origin + "/api/auth/callback/google";
const client = "g3-client",
  email = "owner@example.invalid",
  sub = "fixture-owner",
  grant = "fixture-grant";
const pw = "fixture-password-not-used-outside-tests";
function post(path: string, body: object) {
  return new Request(origin + "/api/auth/" + path, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify(body),
  });
}
function cookie(r: Response) {
  return r.headers
    .getSetCookie()
    .map((s) => s.split(";")[0])
    .join("; ");
}
function issuedSession(r: Response) {
  return r.headers
    .getSetCookie()
    .some(
      (s) => /^(?:__Secure-)?[^=;]*session_token=[^;\s]+/i.test(s) && !/max-age=0(?:;|$)/i.test(s),
    );
}
async function count(db: D1Database, table: "user" | "account" | "app_users" | "session") {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM " + table).first<{ n: number }>();
  if (!row || !Number.isInteger(row.n)) throw new Error("Missing fixture count");
  return row.n;
}
describe.skip("G3 / isolated release contract", { concurrent: false, shuffle: false }, () => {
  for (const mode of ["same", "revoke", "version"] as const) {
    test("L02/L13 " + mode, async () => {
      const h = await createHarness();
      try {
        // Fail closed from the first auth call; no live IdP or network fallback even on setup.
        vi.stubGlobal("fetch", async () => {
          throw new Error("Unexpected network during setup");
        });
        const env = {
          ...h.env,
          AUTH_DB: recordedDb(h.authDb, "auth"),
          APP_DB: recordedDb(h.appDb, "app"),
          GOOGLE_CLIENT_ID: client,
          GOOGLE_CLIENT_SECRET: "fixture-secret",
        };
        const deps = {
          env,
          store: { read: async () => ({ operations: [] }) } as unknown as AdminDeps["store"],
          now: Date.now,
        };
        const uid = (
          await createAuth(env, { allowSignUp: true }).api.signUpEmail({
            body: { email, password: pw, name: "Owner" },
          })
        ).user.id;
        const appId = "fixture-app",
          now = new Date().toISOString();
        await h.appDb
          .prepare(
            "INSERT INTO app_users(id,auth_subject_id,display_name,created_at,updated_at) VALUES(?,?,?,?,?)",
          )
          .bind(appId, uid, "Fixture", now, now)
          .run();
        await h.authDb
          .prepare(
            "INSERT INTO google_verified_grant(id,origin,audience,sub,approvedEmail,authUserId,appUserId,validUntilMs) VALUES(?,?,?,?,?,?,?,?)",
          )
          .bind(grant, origin, client, sub, email, uid, appId, Date.now() + 3600000)
          .run();
        expect(await manageGoogle(deps, "google-register", grant)).toBe("registered");
        const getMe = async (c: string) => {
          const r = await h.dispatchFetch(origin + "/api/v1/me", {
            headers: { Origin: origin, Cookie: c },
          });
          if (r.status !== 200) return null;
          const id = ((await r.json()) as { appUserId?: unknown }).appUserId;
          return typeof id === "string" && id.length ? id : null;
        };
        const login = await createAuth(env).handler(post("sign-in/email", { email, password: pw }));
        expect(login.status).toBe(200);
        expect(issuedSession(login)).toBe(true);
        const emailOwner = await getMe(cookie(login));
        expect(emailOwner === appId).toBe(true);
        const counts = async () =>
          Promise.all([
            count(h.authDb, "user"),
            count(h.authDb, "account"),
            count(h.appDb, "app_users"),
            count(h.authDb, "session"),
          ]);
        const pre = await counts();
        const key = await makeKey("fixture-case-only");
        const auth = createAuth(env, { googleCallback: true });
        const start = await auth.handler(
          post("sign-in/social", {
            provider: "google",
            callbackURL: origin + "/login?g=ok",
            errorCallbackURL: origin + "/login?g=failed",
            disableRedirect: true,
          }),
        );
        expect(start.status).toBe(200);
        const authUrl = new URL(((await start.json()) as { url: string }).url);
        const state = authUrl.searchParams.get("state"),
          challenge = authUrl.searchParams.get("code_challenge");
        expect(
          Boolean(
            state &&
              challenge &&
              authUrl.searchParams.get("code_challenge_method") === "S256" &&
              authUrl.searchParams.get("client_id") === client &&
              authUrl.searchParams.get("redirect_uri") === cb,
          ),
        ).toBe(true);
        if (!state || !challenge) throw new Error("Missing isolated initiation binding");
        const code = crypto.randomUUID();
        let exchanges = 0,
          bound = 0,
          certs = 0;
        const sec = Math.floor(Date.now() / 1000);
        const nonce = authUrl.searchParams.get("nonce");
        const idToken = await mint(key, {
          iss: "https://accounts.google.com",
          aud: client,
          sub,
          email,
          email_verified: true,
          name: "Owner",
          iat: sec,
          exp: sec + 600,
          ...(nonce === null ? {} : { nonce }),
        });
        vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          if (req.url === "https://www.googleapis.com/oauth2/v3/certs") {
            certs++;
            return Response.json({ keys: [key.jwk] });
          }
          if (req.url !== "https://oauth2.googleapis.com/token")
            throw new Error("Unexpected external request (not sent)");
          const p = new URLSearchParams(await req.text());
          exchanges++;
          const verifier = p.get("code_verifier") ?? "";
          const actual = b64url(
            new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))),
          );
          if (
            exchanges !== 1 ||
            p.get("code") !== code ||
            !verifier ||
            actual !== challenge ||
            p.get("redirect_uri") !== cb
          ) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          bound++;
          return Response.json({
            access_token: "test-token",
            token_type: "Bearer",
            id_token: idToken,
            expires_in: 600,
          });
        });
        // Mutate only this test's isolated binding AFTER the real H5 success and before F;
        // do not replace a deny with an allow or issue a session manually.
        tap.run = async () => {
          dbEvents.push({ kind: "tap" });
          if (mode === "revoke")
            expect(await manageGoogle(deps, "google-revoke", grant)).toBe("revoked");
          if (mode === "version") {
            // Staging note (review B mandatory 1, measured 2026-12-24): a bare
            // version+1 UPDATE is itself denied by the google_binding_update
            // guard, which permits only the revoke transition — the delivered
            // setup therefore aborted inside this tap and never reached F.
            // A version-only drift (active stays 1) is unreachable through the
            // guarded path, so this fixture drops ONLY that guard trigger,
            // then bumps the version through the recorded DB. The F trigger
            // (google_session_f) under test is not touched.
            await env.AUTH_DB.prepare("DROP TRIGGER google_binding_update").run();
            const r = await env.AUTH_DB.prepare(
              "UPDATE google_prebinding SET version=version+1 WHERE grantId=? AND active=1",
            )
              .bind(grant)
              .run();
            expect(r.meta.changes).toBe(1);
          }
        };
        vi.spyOn(console, "error").mockImplementation(() => {});
        const url = new URL(cb);
        url.searchParams.set("state", state);
        url.searchParams.set("code", code);
        dbEvents.length = 0;
        recordDb = true;
        const finish = await auth.handler(new Request(url, { headers: { Cookie: cookie(start) } }));
        recordDb = false;
        const recorded = dbEvents.filter((e): e is DbEvent => e.kind === "db");
        const newSession = recorded.filter(
          (e) => e.db === "auth" && e.table === "session" && e.op === "INSERT",
        );
        const identityCreation = recorded.filter(
          (e) =>
            e.op === "INSERT" &&
            ((e.db === "auth" && (e.table === "account" || e.table === "user")) ||
              (e.db === "app" && e.table === "app_users")),
        );
        expect(identityCreation).toHaveLength(0);
        expect(newSession.filter((e) => e.ok && (e.changes ?? e.rows ?? 0) > 0)).toHaveLength(
          mode === "same" ? 1 : 0,
        );
        // F-point evidence (review B mandatory 1): exactly one session INSERT was
        // attempted, after the H tap; for revoke/version the binding mutation sits
        // between the tap and the attempt, and the attempt failed with the F
        // trigger's own denial — not merely "no session was created".
        const tapIdx = dbEvents.findIndex((e) => e.kind === "tap");
        const insIdx = dbEvents.findIndex(
          (e) => e.kind === "db" && e.db === "auth" && e.table === "session" && e.op === "INSERT",
        );
        expect(tapIdx).toBeGreaterThanOrEqual(0);
        expect(newSession).toHaveLength(1);
        expect(insIdx).toBeGreaterThan(tapIdx);
        const attempt = newSession[0]!;
        if (mode === "same") {
          expect(attempt.ok).toBe(true);
          expect(attempt.errorKind).toBeNull();
        } else {
          const mutIdx = dbEvents.findIndex(
            (e, i) =>
              i > tapIdx &&
              e.kind === "db" &&
              e.db === "auth" &&
              e.table === "google_prebinding" &&
              e.op === "UPDATE" &&
              e.ok,
          );
          expect(mutIdx).toBeGreaterThan(tapIdx);
          expect(insIdx).toBeGreaterThan(mutIdx);
          expect(attempt.ok).toBe(false);
          expect(attempt.errorKind).toBe("f_denied");
        }
        expect(exchanges).toBe(1);
        expect(bound).toBe(1);
        expect(certs).toBeGreaterThan(0);
        // Fail if H4 remains closed: a gate refusal is not evidence of an F-level rejection.
        expect(tap.hits).toBe(1);
        if (mode !== "same") {
          // Pin the staged binding state the F attempt faced: revoke leaves the
          // row inactive at version 2; version leaves it active at version 2.
          const row = await h.authDb
            .prepare("SELECT active, version FROM google_prebinding WHERE grantId=?")
            .bind(grant)
            .first<{ active: number; version: number }>();
          expect(row?.active).toBe(mode === "revoke" ? 0 : 1);
          expect(row?.version).toBe(2);
        }
        const after = await counts();
        expect(after.slice(0, 3)).toEqual(pre.slice(0, 3));
        expect(after[3]! - pre[3]!).toBe(mode === "same" ? 1 : 0);
        expect(issuedSession(finish)).toBe(mode === "same");
        const owner = await getMe(cookie(finish));
        expect(mode === "same" ? owner === emailOwner && owner === appId : owner === null).toBe(
          true,
        );
        console.log(
          JSON.stringify({
            case: mode,
            exchange: exchanges,
            bound,
            certs,
            proofs: tap.hits,
            sessionDelta: after[3]! - pre[3]!,
            insertAttempts: newSession.length,
            attemptOk: attempt.ok,
            attemptError: attempt.errorKind,
          }),
        );
      } finally {
        recordDb = false;
        dbEvents.length = 0;
        await h.dispose();
      }
    }, 120000);
  }
});
