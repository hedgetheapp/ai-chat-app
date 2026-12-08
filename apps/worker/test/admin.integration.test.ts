import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { AdminStateKind } from "../src/admin/core";
import { AdminStateError, bootstrapAdminUser, resetAdminPassword } from "../src/admin/core";
import type { AdminOperation } from "../src/admin/record";
import { createFileAdminRecordStore } from "../src/admin/record";
import { createAuth } from "../src/auth";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const hookTimeout = 120_000;
const testTimeout = 60_000;
const sessionCookieName = "__Secure-better-auth.session_token";
const email = "owner@example.com";
const displayName = "Owner";
const password = "bootstrap-password-1234";
const newPassword = "reset-password-5678";
const bootstrapInput = { email, displayName, password };

const recordDirectories: string[] = [];
let recordPath: string;

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "admin-integration-"));
  recordDirectories.push(directory);
  recordPath = join(directory, "record.json");
}, hookTimeout);

afterAll(async () => {
  await Promise.all(recordDirectories.map((directory) => rm(directory, { recursive: true })));
}, hookTimeout);

function makeDeps(harness: Harness, recordPath: string) {
  return { env: harness.env, store: createFileAdminRecordStore(recordPath) };
}

async function signIn(harness: Harness, email: string, password: string) {
  const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: PUBLIC_ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  const setCookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${sessionCookieName}=`));

  return { status: response.status, cookie: setCookie?.split(";", 1)[0] };
}

function countRows(db: D1Database, table: "user" | "app_users" | "session") {
  return db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).first<number>("count");
}

function getMe(harness: Harness, cookie: string) {
  return harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/me`, { headers: { Cookie: cookie } });
}

async function seedAuthUser(harness: Harness): Promise<string> {
  const auth = createAuth(harness.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, name: displayName, password } });
  return user.id;
}

function readAuthUserId(harness: Harness) {
  return harness.authDb.prepare('SELECT id FROM "user"').first<string>("id");
}

function readAppUser(harness: Harness) {
  return harness.appDb.prepare("SELECT * FROM app_users").first();
}

async function expectAdminStateError(operation: Promise<unknown>, state: AdminStateKind) {
  await expect(operation).rejects.toBeInstanceOf(AdminStateError);
  await expect(operation).rejects.toHaveProperty("state", state);
}

function requireSessionCookie(cookie: string | undefined): string {
  if (!cookie || cookie.length <= sessionCookieName.length + 1) {
    throw new Error(`Missing session cookie value for ${sessionCookieName}`);
  }
  return cookie;
}

describe("ブートストラップと復旧の通し", () => {
  let harness: Harness;
  let bootstrapRecordPath: string;
  let bootstrappedAppUserId: string;

  beforeAll(async () => {
    harness = await createHarness();
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  test(
    "A-08 空の DB から作成し、ログインと本人認可が通る",
    async () => {
      const result = await bootstrapAdminUser(makeDeps(harness, recordPath), bootstrapInput);
      expect(result.outcome).toBe("created");
      bootstrapRecordPath = recordPath;
      bootstrappedAppUserId = result.appUserId;

      expect(await countRows(harness.authDb, "user")).toBe(1);
      expect(await countRows(harness.appDb, "app_users")).toBe(1);
      expect(await readAppUser(harness)).toMatchObject({
        id: result.appUserId,
        auth_subject_id: result.authSubjectId,
      });

      const login = await signIn(harness, email, password);
      expect(login.status).toBe(200);
      const me = await getMe(harness, requireSessionCookie(login.cookie));
      expect(me.status).toBe(200);
      expect(await me.json()).toEqual({ appUserId: result.appUserId });

      expect((await stat(recordPath)).mode & 0o777).toBe(0o600);
      const record = await readFile(recordPath, "utf8");
      expect(record).not.toContain(password);
      expect(record).not.toContain(email);
    },
    testTimeout,
  );

  test(
    "A-08 再実行は冪等",
    async () => {
      await copyFile(bootstrapRecordPath, recordPath);
      const result = await bootstrapAdminUser(makeDeps(harness, recordPath), bootstrapInput);
      expect(result.outcome).toBe("already-bootstrapped");
      expect(result.appUserId).toBe(bootstrappedAppUserId);
      expect(await countRows(harness.authDb, "user")).toBe(1);
      expect(await countRows(harness.appDb, "app_users")).toBe(1);
      bootstrapRecordPath = recordPath;
    },
    testTimeout,
  );

  test(
    "A-08 パスワード復旧で旧パスワードと旧セッションが拒否される",
    async () => {
      await copyFile(bootstrapRecordPath, recordPath);
      const deps = makeDeps(harness, recordPath);
      const authUserId = await readAuthUserId(harness);
      const appUser = await readAppUser(harness);
      const previousLogin = await signIn(harness, email, password);
      expect(previousLogin.status).toBe(200);
      const previousCookie = requireSessionCookie(previousLogin.cookie);
      expect((await getMe(harness, previousCookie)).status).toBe(200);
      expect(await countRows(harness.authDb, "session")).toBeGreaterThanOrEqual(1);

      const result = await resetAdminPassword(deps, { password: newPassword });
      expect(await countRows(harness.authDb, "session")).toBe(0);
      expect(result.outcome).toBe("password-reset");
      expect(result.sessionsRevoked).toBeGreaterThanOrEqual(1);

      expect((await signIn(harness, email, password)).status).toBe(401);
      expect((await signIn(harness, email, newPassword)).status).toBe(200);
      expect((await getMe(harness, previousCookie)).status).toBe(401);
      expect(await countRows(harness.authDb, "user")).toBe(1);
      expect(await readAuthUserId(harness)).toBe(authUserId);
      expect(await countRows(harness.appDb, "app_users")).toBe(1);
      expect(await readAppUser(harness)).toEqual(appUser);

      const record = await readFile(recordPath, "utf8");
      expect(record).not.toContain(password);
      expect(record).not.toContain(newPassword);
    },
    testTimeout,
  );

  test(
    "A-08 短すぎるパスワードへの復旧は止まり、旧資格情報が有効なまま",
    async () => {
      await copyFile(bootstrapRecordPath, recordPath);
      const deps = makeDeps(harness, recordPath);
      // 前提はこのテスト自身で確立する: 現在のパスワードを newPassword にそろえてから検証する。
      await resetAdminPassword(deps, { password: newPassword });
      const previousLogin = await signIn(harness, email, newPassword);
      expect(previousLogin.status).toBe(200);
      const previousCookie = requireSessionCookie(previousLogin.cookie);
      const previousRecord = await readFile(recordPath, "utf8");

      for (const invalidPassword of ["short12", "a".repeat(129)]) {
        const previousSessionCount = await countRows(harness.authDb, "session");

        await expect(resetAdminPassword(deps, { password: invalidPassword })).rejects.toThrow();

        expect(await countRows(harness.authDb, "session")).toBe(previousSessionCount);
        expect((await signIn(harness, email, newPassword)).status).toBe(200);
        expect((await getMe(harness, previousCookie)).status).toBe(200);
        expect(await readFile(recordPath, "utf8")).toBe(previousRecord);
      }
    },
    testTimeout,
  );
});

describe("片側中断からの復旧", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  test(
    "A-08 AUTH_DB だけ作成された状態から再開する",
    async () => {
      const deps = makeDeps(harness, recordPath);
      await expectAdminStateError(resetAdminPassword(deps, { password: newPassword }), "empty");
      const previousRecord = await readFile(recordPath, "utf8");
      await expect(
        bootstrapAdminUser(deps, { ...bootstrapInput, password: "short12" }),
      ).rejects.toThrow();
      expect(await countRows(harness.authDb, "user")).toBe(0);
      expect(await countRows(harness.appDb, "app_users")).toBe(0);
      expect(await readFile(recordPath, "utf8")).toBe(previousRecord);

      const authSubjectId = await seedAuthUser(harness);
      const timestamp = new Date().toISOString();
      const operation: AdminOperation = {
        id: randomUUID(),
        type: "bootstrap",
        phase: "auth-created",
        authSubjectId,
        startedAt: timestamp,
        updatedAt: timestamp,
      };
      await deps.store.append(operation);

      const result = await bootstrapAdminUser(deps, bootstrapInput);
      expect(result.outcome).toBe("resumed");
      expect(result.authSubjectId).toBe(authSubjectId);
      expect(await countRows(harness.authDb, "user")).toBe(1);
      expect(await countRows(harness.appDb, "app_users")).toBe(1);
      expect(await readAppUser(harness)).toMatchObject({
        id: result.appUserId,
        auth_subject_id: authSubjectId,
      });

      const login = await signIn(harness, email, password);
      expect(login.status).toBe(200);
      const me = await getMe(harness, requireSessionCookie(login.cookie));
      expect(me.status).toBe(200);
      expect(await me.json()).toEqual({ appUserId: result.appUserId });
    },
    testTimeout,
  );
});

describe("同一性不明・不一致では止まる", () => {
  let harness: Harness;
  let authSubjectId: string;

  beforeAll(async () => {
    harness = await createHarness();
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  test(
    "A-08 記録のない AUTH_DB のみの状態では止まる",
    async () => {
      authSubjectId = await seedAuthUser(harness);
      const deps = makeDeps(harness, recordPath);

      await expectAdminStateError(bootstrapAdminUser(deps, bootstrapInput), "incomplete-unknown");
      expect(await countRows(harness.appDb, "app_users")).toBe(0);
      expect(await countRows(harness.authDb, "user")).toBe(1);
      expect(await readAuthUserId(harness)).toBe(authSubjectId);
    },
    testTimeout,
  );

  test(
    "A-08 subject 不一致では止まる",
    async () => {
      const nonexistentSubject = "nonexistent-subject";
      const timestamp = new Date().toISOString();
      await harness.appDb
        .prepare(
          `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(
          "01900000-0000-7000-8000-000000000001",
          nonexistentSubject,
          displayName,
          timestamp,
          timestamp,
        )
        .run();

      const deps = makeDeps(harness, recordPath);
      await expectAdminStateError(bootstrapAdminUser(deps, bootstrapInput), "mismatch");
      expect(await countRows(harness.authDb, "user")).toBe(1);
      expect(await readAuthUserId(harness)).toBe(authSubjectId);
      expect(await countRows(harness.appDb, "app_users")).toBe(1);
      expect(await readAppUser(harness)).toMatchObject({ auth_subject_id: nonexistentSubject });

      await expectAdminStateError(resetAdminPassword(deps, { password: newPassword }), "mismatch");
      expect(await countRows(harness.authDb, "user")).toBe(1);
      expect(await readAuthUserId(harness)).toBe(authSubjectId);
      expect(await countRows(harness.appDb, "app_users")).toBe(1);
      expect(await readAppUser(harness)).toMatchObject({ auth_subject_id: nonexistentSubject });
    },
    testTimeout,
  );
});
