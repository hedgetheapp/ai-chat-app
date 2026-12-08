import { generateUuidV7 } from "@ai-chat-app/shared";
import { hashPassword } from "better-auth/crypto";
import { createAuth } from "../auth";
import type { WorkerEnv } from "../env";
import type { AdminRecordStore } from "./record";

// Better Auth のパスワード長の既定値と一致させる。
const minPasswordLength = 8;
const maxPasswordLength = 128;

export type AdminDeps = {
  env: WorkerEnv;
  store: AdminRecordStore;
  now?: () => number;
};

type AuthUser = { id: string; email: string };
type AppUser = { id: string; authSubjectId: string };

export type AdminStateKind =
  | "empty"
  | "auth-only-verified"
  | "incomplete-unknown"
  | "complete"
  | "mismatch";

export type AdminState =
  | { kind: "empty" | "incomplete-unknown" | "mismatch"; user?: never; appUser?: never }
  | { kind: "auth-only-verified"; user: AuthUser; appUser?: never }
  | { kind: "complete"; user: AuthUser; appUser: AppUser };

export class AdminStateError extends Error {
  constructor(readonly state: AdminStateKind) {
    super(`admin operation stopped: state is ${state}`);
    this.name = "AdminStateError";
  }
}

export async function classifyAdminState({ env, store }: AdminDeps): Promise<AdminState> {
  const [authRows, appRows, record] = await Promise.all([
    env.AUTH_DB.prepare('SELECT "id", "email" FROM "user"').all<AuthUser>(),
    env.APP_DB.prepare("SELECT id, auth_subject_id FROM app_users").all<{
      id: string;
      auth_subject_id: string;
    }>(),
    store.read(),
  ]);

  if (authRows.results.length > 1 || appRows.results.length > 1) {
    return { kind: "mismatch" };
  }

  const [user] = authRows.results;
  const [appRow] = appRows.results;
  if (!user) {
    return { kind: appRow ? "incomplete-unknown" : "empty" };
  }
  if (appRow) {
    if (appRow.auth_subject_id !== user.id) {
      return { kind: "mismatch" };
    }
    return {
      kind: "complete",
      user,
      appUser: { id: appRow.id, authSubjectId: appRow.auth_subject_id },
    };
  }

  const lastBootstrap = record.operations.findLast(
    (operation) => operation.type === "bootstrap" && operation.authSubjectId,
  );
  if (lastBootstrap?.authSubjectId === user.id) {
    return { kind: "auth-only-verified", user };
  }
  return { kind: "incomplete-unknown" };
}

function assertPasswordLength(password: string): void {
  if (password.length < minPasswordLength || password.length > maxPasswordLength) {
    throw new Error(
      `Password length must be between ${minPasswordLength} and ${maxPasswordLength} characters`,
    );
  }
}

function newId(now: () => number): string {
  return generateUuidV7({
    timestampMs: now(),
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
}

function isoTime(now: () => number): string {
  return new Date(now()).toISOString();
}

export async function bootstrapAdminUser(
  deps: AdminDeps,
  input: { email: string; displayName: string; password: string },
): Promise<{
  outcome: "created" | "resumed" | "already-bootstrapped";
  authSubjectId: string;
  appUserId: string;
}> {
  assertPasswordLength(input.password);

  const { env, store, now = Date.now } = deps;
  const id = newId(now);
  const startedAt = isoTime(now);
  // 再開判定に必要なのは操作種別と、ユーザー作成後に記録する authSubjectId のみ。
  await store.append({
    id,
    type: "bootstrap",
    phase: "started",
    startedAt,
    updatedAt: startedAt,
  });

  const state = await classifyAdminState(deps);
  if (state.kind === "incomplete-unknown" || state.kind === "mismatch") {
    await store.update(id, { phase: "aborted", result: state.kind, updatedAt: isoTime(now) });
    throw new AdminStateError(state.kind);
  }

  if (state.kind === "complete") {
    const outcome = "already-bootstrapped";
    await store.update(id, {
      phase: "complete",
      authSubjectId: state.user.id,
      result: outcome,
      updatedAt: isoTime(now),
    });
    return { outcome, authSubjectId: state.user.id, appUserId: state.appUser.id };
  }

  let authSubjectId: string;
  let outcome: "created" | "resumed";
  if (state.kind === "empty") {
    const auth = createAuth(env, { allowSignUp: true });
    const { logger } = await auth.$context;
    // DB エラーの詳細に資格情報が含まれる可能性があるため、このインスタンスでは出力しない。
    const discardLog = () => undefined;
    Object.assign(logger, {
      debug: discardLog,
      info: discardLog,
      success: discardLog,
      warn: discardLog,
      error: discardLog,
    });

    const { user } = await auth.api.signUpEmail({
      body: { email: input.email, password: input.password, name: input.displayName },
    });
    authSubjectId = user.id;
    await store.update(id, {
      phase: "auth-created",
      authSubjectId,
      updatedAt: isoTime(now),
    });
    outcome = "created";
  } else if (state.kind === "auth-only-verified") {
    authSubjectId = state.user.id;
    outcome = "resumed";
  } else {
    // empty / complete / incomplete-unknown / mismatch は上で処理済みのため到達しない。
    throw new AdminStateError(state.kind);
  }

  const appUserId = newId(now);
  const timestamp = isoTime(now);
  await env.APP_DB.prepare(
    `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(appUserId, authSubjectId, input.displayName, timestamp, timestamp)
    .run();

  await store.update(id, {
    phase: "complete",
    authSubjectId,
    result: outcome,
    updatedAt: isoTime(now),
  });
  return { outcome, authSubjectId, appUserId };
}

// AUTH_DB の batch がパスワード更新と全セッション削除を原子的に適用する。
// 経路①の保守モードは不要で、経路②には影響しない。
export async function resetAdminPassword(
  deps: AdminDeps,
  input: { password: string },
): Promise<{
  outcome: "password-reset";
  authSubjectId: string;
  sessionsRevoked: number;
}> {
  assertPasswordLength(input.password);

  const { env, store, now = Date.now } = deps;
  const id = newId(now);
  const startedAt = isoTime(now);
  await store.append({
    id,
    type: "password-reset",
    phase: "started",
    startedAt,
    updatedAt: startedAt,
  });

  const state = await classifyAdminState(deps);
  if (state.kind !== "complete") {
    await store.update(id, { phase: "aborted", result: state.kind, updatedAt: isoTime(now) });
    throw new AdminStateError(state.kind);
  }

  const authSubjectId = state.user.id;
  const { results: accounts } = await env.AUTH_DB.prepare(
    `SELECT "id" FROM "account" WHERE "userId" = ? AND "providerId" = 'credential'`,
  )
    .bind(authSubjectId)
    .all<{ id: string }>();

  const [account] = accounts;
  if (accounts.length !== 1 || !account) {
    await store.update(id, {
      phase: "aborted",
      result: "credential-account-missing",
      updatedAt: isoTime(now),
    });
    throw new Error("Expected exactly one credential account");
  }

  const passwordHash = await hashPassword(input.password);
  // 事前確認後に対象が変化した場合は、更新もセッション削除も行わない。
  const [updated, deleted] = await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `UPDATE "account" SET "password" = ?, "updatedAt" = ?
       WHERE "userId" = ? AND "providerId" = 'credential' AND "id" = ?
         AND (SELECT COUNT(*) FROM "account" WHERE "userId" = ? AND "providerId" = 'credential') = 1`,
    ).bind(passwordHash, isoTime(now), authSubjectId, account.id, authSubjectId),
    env.AUTH_DB.prepare('DELETE FROM "session" WHERE "userId" = ? AND changes() = 1').bind(
      authSubjectId,
    ),
  ]);

  if (updated?.meta.changes !== 1 || !deleted) {
    throw new Error("Password reset did not update exactly one credential account");
  }

  const outcome = "password-reset";
  await store.update(id, {
    phase: "complete",
    authSubjectId,
    result: outcome,
    updatedAt: isoTime(now),
  });
  return { outcome, authSubjectId, sessionsRevoked: deleted.meta.changes };
}
