import type { Response } from "miniflare";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const signInPath = "/api/auth/sign-in/email";
const sessionPath = "/api/auth/get-session";
const mePath = "/api/v1/me";
const runnerPath = "/api/v1/runner/pending";
const sessionCookieName = "__Secure-better-auth.session_token";
const password = "owner-test-password-1234";
const wrongPassword = "incorrect-test-password-1234";
const hookTimeout = 120_000;
const testTimeout = 60_000;

async function seedUser(harness: Harness, email: string, password: string): Promise<string> {
  const auth = createAuth(harness.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
  return user.id;
}

function requestSignIn(
  harness: Harness,
  email: string,
  password: string,
  origin: string | null,
): Promise<Response> {
  return harness.dispatchFetch(`${PUBLIC_ORIGIN}${signInPath}`, {
    method: "POST",
    headers:
      origin === null
        ? { "Content-Type": "application/json" }
        : { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ email, password }),
  });
}

function getSessionSetCookie(response: Response): string {
  const setCookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${sessionCookieName}=`));

  if (!setCookie) {
    throw new Error(`Missing Set-Cookie for ${sessionCookieName}`);
  }

  return setCookie;
}

async function signIn(harness: Harness, email: string, password: string) {
  const response = await requestSignIn(harness, email, password, PUBLIC_ORIGIN);
  expect(response.status).toBe(200);

  const setCookie = getSessionSetCookie(response);
  const cookie = setCookie.slice(0, setCookie.indexOf(";"));
  expect(cookie.length).toBeGreaterThan(sessionCookieName.length + 1);

  return { cookie, setCookie };
}

async function insertAppUser(harness: Harness, id: string, authSubjectId: string): Promise<void> {
  const timestamp = new Date().toISOString();
  await harness.appDb
    .prepare(
      `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(id, authSubjectId, "Owner", timestamp, timestamp)
    .run();
}

function getMe(harness: Harness, cookie: string): Promise<Response> {
  return harness.dispatchFetch(`${PUBLIC_ORIGIN}${mePath}`, { headers: { Cookie: cookie } });
}

describe("T-06 認証と認可", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  test(
    "A-01 Cookie の属性、セッション設定とサインアウト",
    async () => {
      const email = "a01-owner@example.com";
      await seedUser(harness, email, password);
      const { cookie, setCookie } = await signIn(harness, email, password);
      const attributes = setCookie
        .split(";")
        .slice(1)
        .map((attribute) => attribute.trim());

      expect(attributes).toEqual(
        expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]),
      );
      expect(setCookie).not.toMatch(/;\s*Domain=/i);

      const session = await harness.dispatchFetch(`${PUBLIC_ORIGIN}${sessionPath}`, {
        headers: { Cookie: cookie },
      });
      expect(session.status).toBe(200);
      expect(session.headers.get("Cache-Control")).toContain("no-store");
      expect(await session.json()).toMatchObject({ user: { email } });

      const signOut = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-out`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN },
      });
      expect(signOut.status).toBe(200);

      const expiredCookie = getSessionSetCookie(signOut);
      const expires = /;\s*Expires=([^;]+)/i.exec(expiredCookie)?.[1];
      const hasZeroMaxAge = /;\s*Max-Age=0(?:;|$)/i.test(expiredCookie);
      const hasPastExpires = expires !== undefined && Date.parse(expires) < Date.now();
      expect(hasZeroMaxAge || hasPastExpires).toBe(true);
      expect((await getMe(harness, cookie)).status).toBe(401);

      const { options } = createAuth(harness.env);
      expect(options.session?.expiresIn).toBe(7 * 24 * 60 * 60);
      expect(options.session?.updateAge).toBe(24 * 60 * 60);
      expect(options.session?.cookieCache?.enabled).toBe(true);
      expect(options.session?.cookieCache?.maxAge).toBe(300);
      expect(options.emailAndPassword?.disableSignUp).toBe(true);
    },
    testTimeout,
  );

  test(
    "A-02 状態変更リクエストの Origin を検証する",
    async () => {
      const email = "a02-owner@example.com";
      await seedUser(harness, email, password);

      for (const origin of ["https://sub.app.example.com", "null", null]) {
        const response = await requestSignIn(harness, email, password, origin);
        expect(response.status, `Origin: ${origin ?? "(missing)"}`).toBe(403);
      }

      const wrongCredentials = await requestSignIn(harness, email, wrongPassword, PUBLIC_ORIGIN);
      expect(wrongCredentials.status).toBe(401);

      const noOrigin = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/anything`, {
        method: "POST",
      });
      expect(noOrigin.status).toBe(403);
    },
    testTimeout,
  );

  test(
    "A-03 有効なセッションと唯一の app_users 行を要求する",
    async () => {
      const noCookie = await harness.dispatchFetch(`${PUBLIC_ORIGIN}${mePath}`);
      expect(noCookie.status).toBe(401);

      const ownerEmail = "a03-owner@example.com";
      const ownerSubjectId = await seedUser(harness, ownerEmail, password);
      const { cookie: ownerCookie } = await signIn(harness, ownerEmail, password);
      expect((await getMe(harness, ownerCookie)).status).toBe(403);

      const ownerAppUserId = "01900000-0000-7000-8000-000000000001";
      await insertAppUser(harness, ownerAppUserId, ownerSubjectId);
      const ownerMe = await getMe(harness, ownerCookie);
      expect(ownerMe.status).toBe(200);
      expect(await ownerMe.json()).toEqual({ appUserId: ownerAppUserId });

      const secondEmail = "a03-second@example.com";
      const secondSubjectId = await seedUser(harness, secondEmail, password);
      const { cookie: secondCookie } = await signIn(harness, secondEmail, password);
      const secondMe = await getMe(harness, secondCookie);
      expect(secondMe.status).toBe(403);
      expect(await secondMe.json()).toEqual({ error: "forbidden" });

      const secondAppUserId = "01900000-0000-7000-8000-000000000002";
      await insertAppUser(harness, secondAppUserId, secondSubjectId);
      expect((await getMe(harness, ownerCookie)).status).toBe(403);

      await harness.appDb.prepare("DELETE FROM app_users WHERE id = ?").bind(secondAppUserId).run();
      expect((await getMe(harness, ownerCookie)).status).toBe(200);

      const session = await harness.authDb
        .prepare('SELECT "expiresAt" FROM "session" WHERE "userId" = ? LIMIT 1')
        .bind(ownerSubjectId)
        .first<string>("expiresAt");
      expect(session).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

      const expiredAt = new Date(Date.now() - 60_000).toISOString();
      await harness.authDb
        .prepare('UPDATE "session" SET "expiresAt" = ? WHERE "userId" = ?')
        .bind(expiredAt, ownerSubjectId)
        .run();
      expect((await getMe(harness, ownerCookie)).status).toBe(401);
    },
    testTimeout,
  );

  test(
    "A-04 公開する認証経路と認証エラーの JSON キー",
    async () => {
      for (const path of [
        "/api/auth/sign-up/email",
        "/api/auth/request-password-reset",
        "/api/auth/forget-password",
      ]) {
        const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}${path}`, {
          method: "POST",
          headers: { Origin: PUBLIC_ORIGIN },
        });
        expect(response.status, path).toBe(404);
      }

      const admin = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/admin/list-users`);
      expect(admin.status).toBe(404);

      const email = "a04-owner@example.com";
      await seedUser(harness, email, password);
      const unknownUser = await requestSignIn(
        harness,
        "a04-unregistered@example.com",
        wrongPassword,
        PUBLIC_ORIGIN,
      );
      const wrongCredentials = await requestSignIn(harness, email, wrongPassword, PUBLIC_ORIGIN);
      expect(unknownUser.status).toBe(401);
      expect(wrongCredentials.status).toBe(401);

      const unknownBody = await unknownUser.json();
      const wrongCredentialsBody = await wrongCredentials.json();
      expect(unknownBody).toEqual(expect.any(Object));
      expect(wrongCredentialsBody).toEqual(expect.any(Object));
      expect(unknownBody).toEqual(wrongCredentialsBody);
    },
    testTimeout,
  );

  test(
    "A-05 セッション Cookie だけでは Runner 経路にアクセスできない",
    async () => {
      const email = "a05-owner@example.com";
      await seedUser(harness, email, password);
      const { cookie } = await signIn(harness, email, password);

      const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}${runnerPath}`, {
        headers: { Cookie: cookie },
      });
      expect(response.status).toBe(401);
    },
    testTimeout,
  );

  test(
    "A-06 Runner の Bearer トークンを検証する",
    async () => {
      for (const [token, status] of [
        ["invalid-runner-token", 401],
        [RUNNER_AUTH_TOKEN, 404],
      ] as const) {
        const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}${runnerPath}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(status);
      }
    },
    testTimeout,
  );

  test(
    "A-07 公開ホストと異なるリクエストに Cookie を付けず 404 を返す",
    async () => {
      for (const path of [mePath, sessionPath, "/health"]) {
        const response = await harness.dispatchFetch(`https://wrong.example.com${path}`);
        expect(response.status, path).toBe(404);
        expect(response.headers.has("Set-Cookie"), path).toBe(false);
      }
    },
    testTimeout,
  );
});

describe("T-06 サインインのレート制限", () => {
  const email = "rate-limit-owner@example.com";
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness({ signInLimit: 3 });
    await seedUser(harness, email, password);
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  test(
    "A-04 パスワード誤りの最初の3回は 401、4回目は 429",
    async () => {
      for (const [index, status] of [401, 401, 401, 429].entries()) {
        const response = await requestSignIn(harness, email, wrongPassword, PUBLIC_ORIGIN);
        expect(response.status, `attempt ${index + 1}`).toBe(status);
      }
    },
    testTimeout,
  );
});
