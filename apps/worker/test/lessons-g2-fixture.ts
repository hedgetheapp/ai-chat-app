/**
 * G2 HTTP テスト（lessons-g2-http.test.ts）用の隔離フィクスチャ接続。
 *
 * 候補側が設計した接続点 Symbol.for("ai-chat-app:test:G2:isolated-fixture") へ、
 * 既存の隔離ハーネス（createHarness：esbuild バンドル＋Miniflare D1＋全マイグレーション適用）を
 * 接続する。調整役が検証工程で用意したテスト基盤であり、製品コードではない。
 * 実アカウント・実トークン・実 DB は使わない（認証は authFor の隔離スタブで、
 * セッション主体はこのフィクスチャ内だけの固定値）。
 */

import type { createApp } from "../src";
import type { Auth } from "../src/auth";
import type { WorkerEnv } from "../src/env";
import { createHarness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

/** All values originate in the coordinator's disposable in-memory integration fixture.
 * No tokens in source, network request, production bindings, or substituted authorization middleware.
 * session/runner headers must be issued in this fixture; unauthenticated headers contain neither.
 * authFor is the standard harness's optional isolated identity provider, not a replacement for origin/single-user checks.
 */
export type G2IsolatedFixture = {
  env: WorkerEnv;
  origin: string;
  apiBase: string;
  authFor?: NonNullable<Parameters<typeof createApp>[0]>["authFor"];
  headers(cred: "session" | "runner" | "none"): Headers;
  projectId: string;
  userId: string;
  memberId: string;
  jobId: string;
  userMessageId: string;
  aiOnlyMessageId: string;
  dispose(): Promise<void>;
};

const NOW = "2026-12-22T00:00:00.000Z";
const SESSION_TOKEN = "g2-isolated-session-token";
const SUBJECT_ID = "g2-subject";

const IDS = {
  providerId: "g2-provider",
  projectId: "g2-project",
  userId: "g2-user",
  memberId: "g2-member",
  conversationId: "g2-conversation",
  jobId: "g2-job",
  userMessageId: "g2-user-message",
  aiOnlyMessageId: "g2-ai-message",
} as const;

function fixtureAuthFor(): (env: WorkerEnv) => Auth {
  return (() => ({
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const cookie = headers.get("cookie") ?? "";
        const signedIn = cookie.includes(SESSION_TOKEN);
        return {
          response: signedIn ? { user: { id: SUBJECT_ID } } : null,
          headers: new Headers(),
        };
      },
    },
    handler: async () => new Response(null, { status: 404 }),
  })) as unknown as (env: WorkerEnv) => Auth;
}

async function makeFixture(): Promise<G2IsolatedFixture> {
  const harness = await createHarness();
  const db = harness.appDb;
  const batch = (sql: string, ...binds: unknown[]) =>
    db
      .prepare(sql)
      .bind(...binds)
      .run();

  await batch(
    `INSERT INTO ai_providers (id, provider_key, display_name, adapter_type, created_at, updated_at)
     VALUES (?, 'g2-provider-key', 'G2 Provider', 'gemini_agy', ?, ?)`,
    IDS.providerId,
    NOW,
    NOW,
  );
  await batch(
    `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
     VALUES (?, 'G2 Project', '', 'active', 0, ?, ?)`,
    IDS.projectId,
    NOW,
    NOW,
  );
  // requireSingleUser は app_users がちょうど1行であることを要求する。
  await batch(
    `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
     VALUES (?, ?, 'G2 User', ?, ?)`,
    IDS.userId,
    SUBJECT_ID,
    NOW,
    NOW,
  );
  await batch(
    `INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
     VALUES (?, 'G2 Member', ?, ?, ?)`,
    IDS.memberId,
    IDS.providerId,
    NOW,
    NOW,
  );
  await batch(
    `INSERT INTO conversations (id, scope_type, project_id, title, created_at, updated_at)
     VALUES (?, 'project_stream', ?, '', ?, ?)`,
    IDS.conversationId,
    IDS.projectId,
    NOW,
    NOW,
  );
  await batch(
    `INSERT INTO messages (id, conversation_id, project_id, server_seq, turn_seq, sender_type, content_md, delivery_status, created_at, updated_at)
     VALUES (?, ?, ?, 1, 1, 'user', 'G2 correction from the user', 'completed', ?, ?)`,
    IDS.userMessageId,
    IDS.conversationId,
    IDS.projectId,
    NOW,
    NOW,
  );
  await batch(
    `INSERT INTO messages (id, conversation_id, project_id, server_seq, turn_seq, sender_type, sender_member_id, content_md, delivery_status, created_at, updated_at)
     VALUES (?, ?, ?, 2, 1, 'ai_member', ?, 'AI self report only', 'completed', ?, ?)`,
    IDS.aiOnlyMessageId,
    IDS.conversationId,
    IDS.projectId,
    IDS.memberId,
    NOW,
    NOW,
  );
  await batch(
    `INSERT INTO ai_jobs (id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
        target_member_id, provider_id, effective_config_hash, job_type, status, result_message_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'g2-config', 'chat_reply', 'completed', ?, ?, ?)`,
    IDS.jobId,
    IDS.userMessageId,
    IDS.projectId,
    IDS.conversationId,
    IDS.userMessageId,
    IDS.memberId,
    IDS.providerId,
    IDS.userMessageId,
    NOW,
    NOW,
  );

  return {
    env: harness.env,
    origin: PUBLIC_ORIGIN,
    apiBase: PUBLIC_ORIGIN,
    authFor: fixtureAuthFor(),
    headers(cred) {
      const headers = new Headers();
      if (cred === "session") {
        headers.set("Cookie", `__Secure-better-auth.session_token=${SESSION_TOKEN}`);
      } else if (cred === "runner") {
        headers.set("Authorization", `Bearer ${RUNNER_AUTH_TOKEN}`);
      }
      return headers;
    },
    projectId: IDS.projectId,
    userId: IDS.userId,
    memberId: IDS.memberId,
    jobId: IDS.jobId,
    userMessageId: IDS.userMessageId,
    aiOnlyMessageId: IDS.aiOnlyMessageId,
    dispose: () => harness.dispose(),
  };
}

const key = Symbol.for("ai-chat-app:test:G2:isolated-fixture");
(globalThis as unknown as Record<symbol, unknown>)[key] = makeFixture;
