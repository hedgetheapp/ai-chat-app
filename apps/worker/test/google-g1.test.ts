import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { AdminDeps } from "../src/admin/core";
import { manageGoogle } from "../src/admin/google";
import { createAuth } from "../src/auth";
import {
  firstAllowedBinding,
  type GateInput,
  googleConfig,
  googlePublicationReady,
} from "../src/security/google-binding";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

// Intake fix (2026-12-21): repo-standard per-test timeout (same pattern as
// admin.integration.test.ts / auth.integration.test.ts). G1-02 exceeded the
// 5000ms default under full-suite parallel load (5180ms, TestTimeoutError).
const testTimeout = 60_000;

describe("G1 isolated staged candidate (nothing uses a real OAuth provider)", () => {
  let h: Harness, deps: AdminDeps, uid: string;
  const mail = "g1-owner@example.test",
    sub = "Sub-1",
    grant = "synthetic-grant",
    app = "app-test-id";
  const password = "not-real-test-only-password";
  const input: GateInput = {
    source: {
      method: "oauth",
      action: "sign-in",
      oauth: { providerId: "google", profile: { sub, email: mail, email_verified: true } },
    },
    user: { email: mail, id: "" },
  };
  async function snapshot() {
    const out = [];
    for (const t of ["user", "account", "session", "google_prebinding", "google_verified_grant"]) {
      out.push((await h.authDb.prepare("SELECT * FROM " + t + " ORDER BY 1").all()).results);
    }
    return out;
  }
  beforeAll(async () => {
    h = await createHarness();
    const { user } = await createAuth(h.env, { allowSignUp: true }).api.signUpEmail({
      body: { email: mail, password, name: "Test" },
    });
    uid = user.id;
    input.user.id = uid;
    await h.appDb
      .prepare(
        "INSERT INTO app_users(id,auth_subject_id,display_name,created_at,updated_at) VALUES(?,?,?,?,?)",
      )
      .bind(app, uid, "Test", new Date().toISOString(), new Date().toISOString())
      .run();
    deps = {
      env: { ...h.env, GOOGLE_CLIENT_ID: "dummy-client", GOOGLE_CLIENT_SECRET: "dummy-secret" },
      store: { read: async () => ({ operations: [] }) } as AdminDeps["store"],
      now: () => 1000,
    };
    await h.authDb
      .prepare(
        "INSERT INTO google_verified_grant(id,origin,audience,sub,approvedEmail,authUserId,appUserId,validUntilMs) VALUES(?,?,?,?,?,?,?,?)",
      )
      .bind(grant, PUBLIC_ORIGIN, "dummy-client", sub, mail, uid, app, 2000)
      .run();
  }, 120000);
  afterAll(async () => {
    await h?.dispose();
  }, 120000);
  test(
    "G1-01 missing or incomplete config; email sign-in preserved",
    async () => {
      expect(googleConfig(h.env)).toBeUndefined();
      expect(googleConfig({ ...h.env, GOOGLE_CLIENT_ID: "dummy" })).toBeUndefined();
      expect(googleConfig({ ...h.env, GOOGLE_CLIENT_SECRET: "dummy" })).toBeUndefined();
      expect(googleConfig(deps.env)?.disableSignUp).toBe(true);
      expect(typeof googleConfig(deps.env)?.getUserInfo).toBe("function");
      // H4 released (2026-12-25): the gate itself is open; what closes Google
      // here is the missing configuration in h.env (see the 503 below).
      expect(googlePublicationReady(deps.env)).toBe(true);
      const g = await h.dispatchFetch(PUBLIC_ORIGIN + "/api/auth/sign-in/social", {
        method: "POST",
        headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google" }),
      });
      expect(g.status).toBe(503);
      const e = await h.dispatchFetch(PUBLIC_ORIGIN + "/api/auth/sign-in/email", {
        method: "POST",
        headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ email: mail, password }),
      });
      expect(e.status).toBe(200);
    },
    testTimeout,
  );
  test(
    "G1-02 registration, rollback, eligibility, rejection, F and revocation in a single fixture",
    async () => {
      const before = await snapshot();
      expect(await firstAllowedBinding(deps.env, input)).toBeNull();
      await expect(manageGoogle(deps, "google-register", "unverified")).rejects.toThrow();
      expect(JSON.stringify(await snapshot()) === JSON.stringify(before)).toBe(true);
      await h.authDb
        .prepare(
          "INSERT INTO account(id,providerId,accountId,userId,createdAt,updatedAt) VALUES('fixture-partial','google',?,?,0,0)",
        )
        .bind(sub, uid)
        .run();
      const partial = await snapshot();
      await expect(manageGoogle(deps, "google-register", grant)).rejects.toThrow();
      expect(await firstAllowedBinding(deps.env, input)).toBeNull();
      expect(JSON.stringify(await snapshot()) === JSON.stringify(partial)).toBe(true);
      await h.authDb.prepare("DELETE FROM account WHERE id='fixture-partial'").run();
      // A test-only failure at the last statement must roll back account and grant.
      await h.authDb
        .prepare(
          "CREATE TRIGGER fixture_fail BEFORE INSERT ON google_prebinding BEGIN SELECT RAISE(ABORT,'fixture'); END",
        )
        .run();
      await expect(manageGoogle(deps, "google-register", grant)).rejects.toThrow();
      expect(JSON.stringify(await snapshot()) === JSON.stringify(before)).toBe(true);
      await h.authDb.prepare("DROP TRIGGER fixture_fail").run();
      expect(await manageGoogle(deps, "google-register", grant)).toBe("registered");
      const registered = await snapshot();
      expect(await manageGoogle(deps, "google-register", grant)).toBe("already-registered");
      expect(JSON.stringify(await snapshot()) === JSON.stringify(registered)).toBe(true);
      await expect(
        h.authDb
          .prepare(
            "INSERT INTO account(id,providerId,accountId,userId,createdAt,updatedAt) VALUES('duplicate','google',?,?,0,0)",
          )
          .bind(sub, uid)
          .run(),
      ).rejects.toThrow();
      await expect(
        h.authDb.prepare("UPDATE google_prebinding SET sub='wrong'").run(),
      ).rejects.toThrow();
      expect(JSON.stringify(await snapshot()) === JSON.stringify(registered)).toBe(true);
      const v = await firstAllowedBinding(deps.env, input);
      expect(v).toEqual({ grantId: grant, version: 1, authUserId: uid });
      for (const action of ["create-user", "link-account"]) {
        expect(
          await firstAllowedBinding(deps.env, { ...input, source: { ...input.source, action } }),
        ).toBeNull();
      }
      for (const profile of [
        { sub: "other", email: mail, email_verified: true },
        { sub, email: "other@example.test", email_verified: true },
        { sub, email: mail, email_verified: false },
        { sub, email: mail },
        { email: mail, email_verified: true },
      ]) {
        expect(
          await firstAllowedBinding(deps.env, {
            ...input,
            source: { ...input.source, oauth: { providerId: "google", profile } },
          }),
        ).toBeNull();
      }
      expect(
        await firstAllowedBinding(deps.env, { ...input, user: { id: "not-owner", email: mail } }),
      ).toBeNull();
      expect(
        await firstAllowedBinding({ ...deps.env, APP_DB: {} as D1Database }, input),
      ).toBeNull();
      expect(JSON.stringify(await snapshot()) === JSON.stringify(registered)).toBe(true);
      const putSession = (id: string, ver: number) =>
        h.authDb
          .prepare(
            "INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt,googleGrantId,googleVersion) VALUES(?,?,?,?,?,?,?,?)",
          )
          .bind(id, id, uid, 9999, 1000, 1000, grant, ver)
          .run();
      await expect(putSession("wrong", 2)).rejects.toThrow();
      expect(JSON.stringify(await snapshot()) === JSON.stringify(registered)).toBe(true);
      await putSession("before-revocation", 1); // direct DB proof only, not an OAuth/cookie proof
      expect(await manageGoogle(deps, "google-revoke", grant)).toBe("revoked");
      const revoked = await snapshot();
      expect(await manageGoogle(deps, "google-revoke", grant)).toBe("already-revoked");
      expect(await firstAllowedBinding(deps.env, input)).toBeNull();
      await expect(manageGoogle(deps, "google-register", grant)).rejects.toThrow();
      await expect(putSession("late", 1)).rejects.toThrow();
      expect(JSON.stringify(await snapshot()) === JSON.stringify(revoked)).toBe(true);
    },
    testTimeout,
  );
  test(
    "G1-03 provider callback without state through the library creates no session",
    async () => {
      const before = await snapshot();
      // Missing state is rejected before exchange; synthetic client only, no outgoing Google request.
      const r = await createAuth(deps.env, { googleCallback: true }).handler(
        new Request(PUBLIC_ORIGIN + "/api/auth/callback/google?error=access_denied"),
      );
      expect(r.status).not.toBe(200);
      expect(r.headers.get("Set-Cookie") ?? "").not.toContain("session_token=");
      expect(JSON.stringify(await snapshot()) === JSON.stringify(before)).toBe(true);
    },
    testTimeout,
  );
});
