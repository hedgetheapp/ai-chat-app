import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import type { WorkerEnv } from "./env";

type AppUserRow = {
  auth_subject_id: string | null;
};

type SessionRow = {
  id: string;
  expiresAt: string | number | null;
};

export async function resolveWebSyncSession(
  env: WorkerEnv,
  appUserId: string,
  sessionHash: string,
): Promise<{ expiresAtMs: number } | null> {
  try {
    const appUser = await env.APP_DB.prepare(
      "SELECT auth_subject_id FROM app_users WHERE id = ?1",
    )
      .bind(appUserId)
      .first<AppUserRow>();

    const authSubjectId = appUser?.auth_subject_id;
    if (typeof authSubjectId !== "string" || authSubjectId.length === 0) {
      return null;
    }

    const { results } = await env.AUTH_DB.prepare(
      'SELECT id, expiresAt FROM "session" WHERE userId = ?1',
    )
      .bind(authSubjectId)
      .all<SessionRow>();

    for (const row of results) {
      if (typeof row.id !== "string" || row.id.length === 0) continue;

      const hash = await defaultWebCryptoSha256Hex(row.id);
      if (hash !== sessionHash) continue;

      const expiresAtMs =
        typeof row.expiresAt === "number"
          ? row.expiresAt
          : Date.parse(String(row.expiresAt));
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
        return null;
      }

      return { expiresAtMs };
    }

    return null;
  } catch {
    return null;
  }
}
