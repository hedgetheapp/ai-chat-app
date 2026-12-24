// 2026-12-24: G2 run6 is historical. New evidence belongs to google-g2-history and google-g3.
// Archive only: skip this entire old-expectation suite without removing any original test.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { AdminDeps } from "../src/admin/core";
import { manageGoogle } from "../src/admin/google";
import { createAuth } from "../src/auth";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

// Evidence test for G2 (2026-12-21): ordering observation of the NORMAL Google
// authorization-code path in the fixed distribution (better-auth 1.7.30), per
// spec section 6, mapped 1:1 to the G2 branch table
// (wave6-work/ui-v2-a1-intake/ui-v2-a1-g2-branch-table.md).
//
// Method: the candidate's public gate (googlePublicationReady, constant false)
// stops real traffic at the wrapper (W2/W3, measured in G1-01), so this file
// drives the library handler directly via createAuth(env, { googleCallback:
// true }).handler, exactly like G1-03. Outbound fetch is substituted: the
// token endpoint returns test JWTs minted with a local RS256 key, and the
// certs endpoint serves that key's JWK. Whether the certs endpoint is called
// at all is itself an observation item. No real Google traffic, no real
// accounts; all persons are synthetic and both D1 databases are isolated.
//
// What each fixture proves is the branch it terminates at (identified by the
// sanitized `error` code on the redirect Location), whether the app hook
// (validateUserInfo) was reached, and that every protected operation
// (user create / account link add-change-remove / session create / session
// issue) happened 0 times, by full-row snapshot diff. State records
// (verification table) are a separate classification per spec section 6 and
// are not counted as protected operations.
const testTimeout = 60_000;

const CLIENT_ID = "g2-dummy-client";
const CLIENT_SECRET = "g2-dummy-secret";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";

// ---------- test JWT minting (WebCrypto, RS256) ----------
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
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as Record<string, unknown>;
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

// ---------- fetch substitution ----------
type FetchEvent = { kind: "token" | "certs" | "other"; detail: string };
const fetchEvents: FetchEvent[] = [];
const tokenByCode = new Map<string, () => { status: number; body: Record<string, unknown> }>();
let genuineJwks: Record<string, unknown>[] = [];
const realFetch = globalThis.fetch;
function installFetchStub() {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url,
    );
    if (url.href === TOKEN_URL) {
      const raw = init?.body;
      const text =
        typeof raw === "string" ? raw : raw instanceof URLSearchParams ? raw.toString() : "";
      const code = new URLSearchParams(text).get("code") ?? "";
      fetchEvents.push({ kind: "token", detail: "POST /token" });
      const handler = tokenByCode.get(code);
      if (!handler) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const r = handler();
      return Response.json(r.body, { status: r.status });
    }
    if (url.href === CERTS_URL) {
      fetchEvents.push({ kind: "certs", detail: "GET /oauth2/v3/certs" });
      return Response.json({ keys: genuineJwks });
    }
    fetchEvents.push({ kind: "other", detail: url.hostname + url.pathname });
    throw new Error("unexpected outbound fetch in G2 observation: " + url.hostname + url.pathname);
  }) as typeof fetch;
}
function tokenResponse(idToken: string) {
  return {
    status: 200,
    body: {
      access_token: "fixture-access-token",
      id_token: idToken,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "openid email profile",
    },
  };
}

// ---------- ordering records ----------
type Ops = {
  userCreate: number;
  accountInsert: number;
  accountUpdate: number;
  accountDelete: number;
  sessionInsert: number;
};
const zeroOps: Ops = {
  userCreate: 0,
  accountInsert: 0,
  accountUpdate: 0,
  accountDelete: 0,
  sessionInsert: 0,
};
type FixtureRecord = {
  fixture: string;
  branches: string[];
  endError: string | null;
  hook: string;
  fetches: { token: number; certs: number; other: number };
  ops: Ops;
  sessionCookieIssued: boolean;
};
const records: FixtureRecord[] = [];

describe.skip("G2 ordering observation: normal Google code path (isolated, substituted fetch)", () => {
  let h: Harness;
  let env: Harness["env"];
  let deps: AdminDeps;
  let genuineKey: TestKey, forgedKey: TestKey;
  const mail = "g2-owner@example.test",
    sub = "g2-subject-1",
    otherSub = "g2-subject-unknown",
    grant = "g2-grant",
    app = "app-g2-id";
  const password = "not-real-test-only-password";

  async function snapshot() {
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const t of ["user", "account", "session", "google_prebinding", "google_verified_grant"]) {
      out[t] = (await h.authDb.prepare("SELECT * FROM " + t + " ORDER BY 1").all())
        .results as Record<string, unknown>[];
    }
    return out;
  }
  function diffOps(
    before: Awaited<ReturnType<typeof snapshot>>,
    after: Awaited<ReturnType<typeof snapshot>>,
  ): Ops {
    const byId = (rows: Record<string, unknown>[]) =>
      new Map(rows.map((r) => [String(r.id), JSON.stringify(r)]));
    const u0 = byId(before.user ?? []),
      u1 = byId(after.user ?? []);
    const a0 = byId(before.account ?? []),
      a1 = byId(after.account ?? []);
    const s0 = byId(before.session ?? []),
      s1 = byId(after.session ?? []);
    return {
      userCreate: [...u1.keys()].filter((k) => !u0.has(k)).length,
      accountInsert: [...a1.keys()].filter((k) => !a0.has(k)).length,
      accountUpdate: [...a1.keys()].filter((k) => a0.has(k) && a0.get(k) !== a1.get(k)).length,
      accountDelete: [...a0.keys()].filter((k) => !a1.has(k)).length,
      sessionInsert: [...s1.keys()].filter((k) => !s0.has(k)).length,
    };
  }
  function baseClaims(overrides: Record<string, unknown> = {}) {
    const nowS = Math.floor(Date.now() / 1000);
    return {
      iss: "https://accounts.google.com",
      aud: CLIENT_ID,
      sub,
      email: mail,
      email_verified: true,
      name: "G2 Owner",
      picture: "https://example.test/p.png",
      iat: nowS - 10,
      exp: nowS + 3600,
      ...overrides,
    };
  }
  // Drives one full transaction: library sign-in start (S1/S2) then the
  // callback (B*) with the given code. Returns everything the record needs.
  async function drive(code: string) {
    const auth = createAuth(env, { googleCallback: true });
    const fetchMark = fetchEvents.length;
    const before = await snapshot();
    const startRes = await auth.handler(
      new Request(PUBLIC_ORIGIN + "/api/auth/sign-in/social", {
        method: "POST",
        headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "google",
          callbackURL: PUBLIC_ORIGIN + "/login?g=ok",
          errorCallbackURL: PUBLIC_ORIGIN + "/login?g=failed",
          disableRedirect: true,
        }),
      }),
    );
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { url: string };
    const authUrl = new URL(startJson.url);
    const state = authUrl.searchParams.get("state");
    expect(state).toBeTruthy();
    const cookies = startRes.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const cbRes = await auth.handler(
      new Request(
        `${PUBLIC_ORIGIN}/api/auth/callback/google?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state ?? "")}`,
        { headers: { Cookie: cookies } },
      ),
    );
    const location = cbRes.headers.get("Location");
    const endError = location ? new URL(location, PUBLIC_ORIGIN).searchParams.get("error") : null;
    const sessionCookieIssued = cbRes.headers
      .getSetCookie()
      .some(
        (c) => c.includes("session_token=") && !/session_token=;/.test(c) && !/Max-Age=0/.test(c),
      );
    const after = await snapshot();
    const fetches = fetchEvents.slice(fetchMark);
    return {
      authUrl,
      status: cbRes.status,
      endError,
      sessionCookieIssued,
      ops: diffOps(before, after),
      fetches: {
        token: fetches.filter((f) => f.kind === "token").length,
        certs: fetches.filter((f) => f.kind === "certs").length,
        other: fetches.filter((f) => f.kind === "other").length,
      },
    };
  }
  function record(r: FixtureRecord) {
    records.push(r);
    expect(r.ops).toEqual(zeroOps);
    expect(r.sessionCookieIssued).toBe(false);
    expect(r.fetches.certs).toBe(0);
    expect(r.fetches.other).toBe(0);
  }

  beforeAll(async () => {
    h = await createHarness();
    env = { ...h.env, GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET };
    genuineKey = await makeKey("g2-genuine");
    forgedKey = await makeKey("g2-forged");
    genuineJwks = [genuineKey.jwk];
    const { user } = await createAuth(env, { allowSignUp: true }).api.signUpEmail({
      body: { email: mail, password, name: "G2 Owner" },
    });
    await h.appDb
      .prepare(
        "INSERT INTO app_users(id,auth_subject_id,display_name,created_at,updated_at) VALUES(?,?,?,?,?)",
      )
      .bind(app, user.id, "G2 Owner", new Date().toISOString(), new Date().toISOString())
      .run();
    deps = {
      env,
      store: { read: async () => ({ operations: [] }) } as AdminDeps["store"],
      now: () => Date.now(),
    };
    await h.authDb
      .prepare(
        "INSERT INTO google_verified_grant(id,origin,audience,sub,approvedEmail,authUserId,appUserId,validUntilMs) VALUES(?,?,?,?,?,?,?,?)",
      )
      .bind(grant, PUBLIC_ORIGIN, CLIENT_ID, sub, mail, user.id, app, Date.now() + 3_600_000)
      .run();
    expect(await manageGoogle(deps, "google-register", grant)).toBe("registered");
    installFetchStub();
  }, 120000);
  afterAll(async () => {
    globalThis.fetch = realFetch;
    console.log("G2-ORDER-RECORDS " + JSON.stringify(records));
    await h?.dispose();
  }, 120000);

  test(
    "F0 genuine token + valid binding: reaches the hook, stopped only by the closed publication gate",
    async () => {
      const idToken = await mint(genuineKey, baseClaims());
      tokenByCode.set("code-f0", () => tokenResponse(idToken));
      const r = await drive("code-f0");
      // Start-side facts for the branch table (S1/S2): fixed redirect_uri,
      // PKCE S256, openid scope, and NO nonce parameter is minted for Google.
      expect(r.authUrl.origin + r.authUrl.pathname).toBe(
        "https://accounts.google.com/o/oauth2/v2/auth",
      );
      expect(r.authUrl.searchParams.get("redirect_uri")).toBe(
        PUBLIC_ORIGIN + "/api/auth/callback/google",
      );
      expect(r.authUrl.searchParams.get("code_challenge_method")).toBe("S256");
      expect(r.authUrl.searchParams.get("code_challenge")).toBeTruthy();
      expect(r.authUrl.searchParams.get("scope")).toContain("openid");
      expect(r.authUrl.searchParams.get("nonce")).toBeNull();
      expect(r.status).toBe(302); // library c.redirect default; the candidate wrapper (W3) rewrites to 303
      expect(r.endError).toBe("google_unavailable");
      expect(r.fetches.token).toBe(1);
      record({
        fixture: "F0-genuine",
        branches: [
          "S1",
          "S2",
          "B1",
          "B2",
          "B3",
          "B4",
          "B5a",
          "B5b",
          "B5c",
          "B5d",
          "B5e",
          "B7",
          "B8a",
          "B8b",
          "H1",
          "H2",
          "H3",
          "H4",
        ],
        endError: r.endError,
        hook: "reached; binding passed (H3); denied at publication gate (H4)",
        fetches: r.fetches,
        ops: r.ops,
        sessionCookieIssued: r.sessionCookieIssued,
      });
    },
    testTimeout,
  );

  // The provenance core of G2: on the authorization-code path as wired, the
  // library never verifies the ID token. Each doctored token below therefore
  // traverses EXACTLY like the genuine one and is stopped by the same app-side
  // gate (H4) -- the path itself cannot distinguish them. The fixtures assert
  // that identical trace, not a rejection by the library.
  for (const [name, code, claims] of [
    ["F1 bad signature (different key, valid claims)", "code-f1", null],
    ["F2 audience mismatch", "code-f2", { aud: "someone-elses-client" }],
    ["F3 issuer mismatch", "code-f3", { iss: "https://evil.example.test" }],
    [
      "F4 expired token",
      "code-f4",
      { iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 },
    ],
    ["F5 nonce claim present (never bound at start)", "code-f5", { nonce: "unbound-nonce-value" }],
  ] as const) {
    test(
      name + ": identical trace to F0",
      async () => {
        const key = name.startsWith("F1") ? forgedKey : genuineKey;
        const idToken = await mint(key, baseClaims(claims ?? {}));
        tokenByCode.set(code, () => tokenResponse(idToken));
        const r = await drive(code);
        expect(r.status).toBe(302); // library c.redirect default; the candidate wrapper (W3) rewrites to 303
        expect(r.endError).toBe("google_unavailable");
        expect(r.fetches.token).toBe(1);
        record({
          fixture: name,
          branches: [
            "S1",
            "S2",
            "B1",
            "B2",
            "B3",
            "B4",
            "B5a",
            "B5b",
            "B5c",
            "B5d",
            "B5e",
            "B7",
            "B8a",
            "B8b",
            "H1",
            "H2",
            "H3",
            "H4",
          ],
          endError: r.endError,
          hook: "reached; binding passed (H3); denied at publication gate (H4) -- same as genuine",
          fetches: r.fetches,
          ops: r.ops,
          sessionCookieIssued: r.sessionCookieIssued,
        });
      },
      testTimeout,
    );
  }

  test(
    "F6 code reuse: the token endpoint's refusal is the only barrier (library passes the code through)",
    async () => {
      const idToken = await mint(genuineKey, baseClaims());
      let uses = 0;
      tokenByCode.set("code-f6", () => {
        uses += 1;
        return uses === 1
          ? tokenResponse(idToken)
          : { status: 400, body: { error: "invalid_grant" } };
      });
      const first = await drive("code-f6");
      expect(first.endError).toBe("google_unavailable");
      const second = await drive("code-f6");
      expect(second.endError).toBe("invalid_code");
      expect(second.fetches.token).toBe(1);
      record({
        fixture: "F6-code-reuse (second use)",
        branches: ["S1", "S2", "B1", "B2", "B3", "B4", "B5c"],
        endError: second.endError,
        hook: "not reached (denied at B5c on the endpoint's refusal)",
        fetches: second.fetches,
        ops: second.ops,
        sessionCookieIssued: second.sessionCookieIssued,
      });
    },
    testTimeout,
  );

  test(
    "F7 state missing: denied before any exchange",
    async () => {
      const auth = createAuth(env, { googleCallback: true });
      const fetchMark = fetchEvents.length;
      const before = await snapshot();
      const res = await auth.handler(
        new Request(PUBLIC_ORIGIN + "/api/auth/callback/google?code=code-f7"),
      );
      const location = res.headers.get("Location");
      const endError = location ? new URL(location, PUBLIC_ORIGIN).searchParams.get("error") : null;
      expect(endError).toBe("state_not_found");
      const after = await snapshot();
      const fetches = fetchEvents.slice(fetchMark);
      expect(fetches.length).toBe(0);
      record({
        fixture: "F7-state-missing",
        branches: ["B1"],
        endError,
        hook: "not reached",
        fetches: { token: 0, certs: 0, other: 0 },
        ops: diffOps(before, after),
        sessionCookieIssued: false,
      });
    },
    testTimeout,
  );

  test(
    "F8 state mismatch: denied at parseState, before any exchange",
    async () => {
      const auth = createAuth(env, { googleCallback: true });
      const startRes = await auth.handler(
        new Request(PUBLIC_ORIGIN + "/api/auth/sign-in/social", {
          method: "POST",
          headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
          body: JSON.stringify({
            provider: "google",
            callbackURL: PUBLIC_ORIGIN + "/login?g=ok",
            errorCallbackURL: PUBLIC_ORIGIN + "/login?g=failed",
            disableRedirect: true,
          }),
        }),
      );
      expect(startRes.status).toBe(200);
      const cookies = startRes.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
      const fetchMark = fetchEvents.length;
      const before = await snapshot();
      const res = await auth.handler(
        new Request(
          PUBLIC_ORIGIN + "/api/auth/callback/google?code=code-f8&state=bogus-state-value",
          {
            headers: { Cookie: cookies },
          },
        ),
      );
      const location = res.headers.get("Location");
      const endError = location ? new URL(location, PUBLIC_ORIGIN).searchParams.get("error") : null;
      expect(["state_not_found", "state_mismatch", "state_invalid"]).toContain(endError);
      const after = await snapshot();
      expect(fetchEvents.slice(fetchMark).length).toBe(0);
      record({
        fixture: "F8-state-mismatch",
        branches: ["S1", "S2", "B1", "B2"],
        endError,
        hook: "not reached",
        fetches: { token: 0, certs: 0, other: 0 },
        ops: diffOps(before, after),
        sessionCookieIssued: false,
      });
    },
    testTimeout,
  );

  test(
    "F9 email_verified=false: hook denies (the library itself has no such gate on this branch)",
    async () => {
      const idToken = await mint(genuineKey, baseClaims({ email_verified: false }));
      tokenByCode.set("code-f9", () => tokenResponse(idToken));
      const r = await drive("code-f9");
      expect(r.endError).toBe("google_denied");
      expect(r.fetches.token).toBe(1);
      record({
        fixture: "F9-email-unverified",
        branches: [
          "S1",
          "S2",
          "B1",
          "B2",
          "B3",
          "B4",
          "B5a",
          "B5b",
          "B5c",
          "B5d",
          "B5e",
          "B7",
          "B8a",
          "B8b",
          "H1",
          "H2",
          "H3",
        ],
        endError: r.endError,
        hook: "reached; denied at binding check (H3)",
        fetches: r.fetches,
        ops: r.ops,
        sessionCookieIssued: r.sessionCookieIssued,
      });
    },
    testTimeout,
  );

  test(
    "F10 different sub, owner's email: library denies before the hook (implicit linking disabled)",
    async () => {
      const idToken = await mint(genuineKey, baseClaims({ sub: otherSub }));
      tokenByCode.set("code-f10", () => tokenResponse(idToken));
      const r = await drive("code-f10");
      expect(r.endError).toBe("account_not_linked");
      expect(r.fetches.token).toBe(1);
      record({
        fixture: "F10-different-sub",
        branches: [
          "S1",
          "S2",
          "B1",
          "B2",
          "B3",
          "B4",
          "B5a",
          "B5b",
          "B5c",
          "B5d",
          "B5e",
          "B7",
          "B8a",
          "B8c",
        ],
        endError: r.endError,
        hook: "not reached (prior denial at B8c)",
        fetches: r.fetches,
        ops: r.ops,
        sessionCookieIssued: r.sessionCookieIssued,
      });
    },
    testTimeout,
  );

  test(
    "F11 correct sub, different email: hook denies at the binding check",
    async () => {
      const idToken = await mint(genuineKey, baseClaims({ email: "stranger@example.test" }));
      tokenByCode.set("code-f11", () => tokenResponse(idToken));
      const r = await drive("code-f11");
      expect(r.endError).toBe("google_denied");
      expect(r.fetches.token).toBe(1);
      record({
        fixture: "F11-different-email",
        branches: [
          "S1",
          "S2",
          "B1",
          "B2",
          "B3",
          "B4",
          "B5a",
          "B5b",
          "B5c",
          "B5d",
          "B5e",
          "B7",
          "B8a",
          "B8b",
          "H1",
          "H2",
          "H3",
        ],
        endError: r.endError,
        hook: "reached; denied at binding check (H3)",
        fetches: r.fetches,
        ops: r.ops,
        sessionCookieIssued: r.sessionCookieIssued,
      });
    },
    testTimeout,
  );

  test(
    "F12 unknown sub and unknown email: library denies before the hook (sign-up disabled)",
    async () => {
      const idToken = await mint(
        genuineKey,
        baseClaims({ sub: otherSub, email: "nobody@example.test" }),
      );
      tokenByCode.set("code-f12", () => tokenResponse(idToken));
      const r = await drive("code-f12");
      expect(r.endError).toBe("signup_disabled");
      expect(r.fetches.token).toBe(1);
      record({
        fixture: "F12-unregistered",
        branches: [
          "S1",
          "S2",
          "B1",
          "B2",
          "B3",
          "B4",
          "B5a",
          "B5b",
          "B5c",
          "B5d",
          "B5e",
          "B7",
          "B8a",
          "B8d",
        ],
        endError: r.endError,
        hook: "not reached (prior denial at B8d)",
        fetches: r.fetches,
        ops: r.ops,
        sessionCookieIssued: r.sessionCookieIssued,
      });
    },
    testTimeout,
  );

  test(
    "C1 machinery control: email sign-in shows session creation (row) and issuance (cookie) are observable in order",
    async () => {
      const before = await snapshot();
      const res = await h.dispatchFetch(PUBLIC_ORIGIN + "/api/auth/sign-in/email", {
        method: "POST",
        headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ email: mail, password }),
      });
      expect(res.status).toBe(200);
      const cookieIssued = res.headers
        .getSetCookie()
        .some((c) => c.includes("session_token=") && !/session_token=;/.test(c));
      expect(cookieIssued).toBe(true);
      const after = await snapshot();
      const ops = diffOps(before, after);
      // The session row exists in the same transaction whose response carries
      // the cookie: creation (save) is recorded, issuance is the cookie on the
      // response, and by the code path (createSession -> setSessionCookie)
      // creation strictly precedes issuance.
      expect(ops.sessionInsert).toBe(1);
      records.push({
        fixture: "C1-email-machinery-control",
        branches: ["(email route) createSession -> setSessionCookie"],
        endError: null,
        hook: "n/a",
        fetches: { token: 0, certs: 0, other: 0 },
        ops,
        sessionCookieIssued: true,
      });
    },
    testTimeout,
  );

  test(
    "F13 after revocation, a genuine token is denied at the binding check",
    async () => {
      expect(await manageGoogle(deps, "google-revoke", grant)).toBe("revoked");
      const idToken = await mint(genuineKey, baseClaims());
      tokenByCode.set("code-f13", () => tokenResponse(idToken));
      const r = await drive("code-f13");
      expect(r.endError).toBe("google_denied");
      expect(r.fetches.token).toBe(1);
      record({
        fixture: "F13-revoked-binding",
        branches: [
          "S1",
          "S2",
          "B1",
          "B2",
          "B3",
          "B4",
          "B5a",
          "B5b",
          "B5c",
          "B5d",
          "B5e",
          "B7",
          "B8a",
          "B8b",
          "H1",
          "H2",
          "H3",
        ],
        endError: r.endError,
        hook: "reached; denied at binding check (H3, binding inactive)",
        fetches: r.fetches,
        ops: r.ops,
        sessionCookieIssued: r.sessionCookieIssued,
      });
    },
    testTimeout,
  );

  test(
    "summary: the certs endpoint was never called on any fixture",
    async () => {
      expect(fetchEvents.filter((f) => f.kind === "certs").length).toBe(0);
      expect(fetchEvents.filter((f) => f.kind === "other").length).toBe(0);
      expect(records.length).toBeGreaterThanOrEqual(13);
    },
    testTimeout,
  );
});
