import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { deriveThreadTitle } from "../src/conversations/routes";
import * as members from "../src/settings/members";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const initialTime = "2026-01-01T00:00:00.000Z";
const initialTimeMs = Date.parse(initialTime);
const hookTimeout = 120_000;
const testTimeout = 60_000;

let idSeq = 0;
function nextId(): string {
  idSeq += 1;
  return members.newId(initialTimeMs + idSeq);
}

async function signInOwner(harness: Harness): Promise<string> {
  const email = "b5-owner@example.com";
  const password = "owner-test-password-1234";
  const auth = createAuth(harness.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });

  await harness.appDb
    .prepare(
      `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, 'Owner', ?, ?)`,
    )
    .bind(nextId(), user.id, initialTime, initialTime)
    .run();

  const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: PUBLIC_ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);

  const session = response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith("__Secure-better-auth.session_token="));
  if (!session) throw new Error("Missing Better Auth session cookie");
  return session.split(";", 1).join("");
}

function uiHeaders(cookie: string, json = true): Record<string, string> {
  return {
    Cookie: cookie,
    Origin: PUBLIC_ORIGIN,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

function runnerHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${RUNNER_AUTH_TOKEN}`,
    "Content-Type": "application/json",
  };
}

async function seedProviderAndMember(
  db: D1Database,
  opts: { supportsServerSession?: 0 | 1; providerKey?: string } = {},
) {
  const providerId = nextId();
  const memberId = nextId();
  const providerKey = opts.providerKey ?? `codex-${providerId}`;
  await db.batch([
    db
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, is_enabled,
           supports_model_selection, supports_effort_selection, supports_custom_prompt,
           supports_server_session, created_at, updated_at
         ) VALUES (?, ?, 'Codex', 'codex_exec', 1, 1, 1, 1, ?, ?, ?)`,
      )
      .bind(providerId, providerKey, opts.supportsServerSession ?? 1, initialTime, initialTime),
    db
      .prepare(
        `INSERT INTO ai_provider_models (
           id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled
         ) VALUES (?, ?, 'model-a', 'Model A', '["low","high"]', 1, 1)`,
      )
      .bind(nextId(), providerId),
    db
      .prepare(
        `INSERT INTO ai_members (
           id, name, provider_id, default_model, default_effort, default_custom_prompt,
           created_at, updated_at
         ) VALUES (?, 'Member', ?, 'model-a', 'high', 'Member prompt', ?, ?)`,
      )
      .bind(memberId, providerId, initialTime, initialTime),
  ]);
  return { providerId, memberId };
}

async function assignMemberToProject(db: D1Database, projectId: string, memberId: string) {
  await db
    .prepare(
      `INSERT INTO project_members (
         id, project_id, member_id, is_active, created_at, updated_at
       ) VALUES (?, ?, ?, 1, ?, ?)`,
    )
    .bind(nextId(), projectId, memberId, initialTime, initialTime)
    .run();
}

async function completePayloadHash(
  contentMd: string,
  outcome: Record<string, unknown>,
  runtimeEnvId: string | null,
) {
  return defaultWebCryptoSha256Hex(
    JSON.stringify({
      content_md: contentMd,
      runtime_env_id: runtimeEnvId,
      session_outcome: outcome,
    }),
  );
}

describe("B5 conversations, threads, sync, thread-replies, and auxiliary context", () => {
  let harness: Harness;
  let cookie: string;

  beforeAll(async () => {
    harness = await createHarness();
    cookie = await signInOwner(harness);
  }, hookTimeout);

  afterAll(async () => {
    await harness.dispose();
  }, hookTimeout);

  test(
    "F-01: concurrent main init, project creation, thread branching, atomic reply_count, and S11 pagination",
    async () => {
      const { providerId, memberId } = await seedProviderAndMember(harness.appDb);

      // 1. main 初期化の並行実行で件数保証（1件のみ）
      const mainResList = await Promise.all([
        harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/conversations/main`, {
          method: "POST",
          headers: uiHeaders(cookie),
        }),
        harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/conversations/main`, {
          method: "POST",
          headers: uiHeaders(cookie),
        }),
        harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/conversations/main`, {
          method: "POST",
          headers: uiHeaders(cookie),
        }),
      ]);
      const mainBodies = await Promise.all(
        mainResList.map((r) => r.json() as Promise<{ id: string; scope_type: string }>),
      );
      for (const r of mainResList) expect(r.status).toBe(200);
      const mainId = mainBodies[0]!.id;
      expect(mainBodies.every((b) => b.id === mainId && b.scope_type === "main")).toBe(true);

      const mainCount = await harness.appDb
        .prepare("SELECT COUNT(*) AS cnt FROM conversations WHERE scope_type = 'main'")
        .first<{ cnt: number }>();
      expect(mainCount?.cnt).toBe(1);

      // GET /api/v1/conversations/main
      const getMain = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/conversations/main`, {
        headers: uiHeaders(cookie, false),
      });
      expect(getMain.status).toBe(200);
      expect(((await getMain.json()) as { id: string }).id).toBe(mainId);

      // 2. プロジェクト作成（ストリーム同時作成）の並行実行
      const projResList = await Promise.all([
        harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/projects`, {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ name: "Proj Alpha", description: "Alpha desc" }),
        }),
        harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/projects`, {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ name: "Proj Beta", description: "Beta desc" }),
        }),
      ]);
      for (const r of projResList) expect(r.status).toBe(201);
      const projAlpha = (await projResList[0]!.json()) as { id: string; conversation_id: string };
      const projBeta = (await projResList[1]!.json()) as { id: string; conversation_id: string };
      await assignMemberToProject(harness.appDb, projAlpha.id, memberId);
      await assignMemberToProject(harness.appDb, projBeta.id, memberId);

      const streamCount = await harness.appDb
        .prepare(
          "SELECT COUNT(*) AS cnt FROM conversations WHERE scope_type = 'project_stream' AND project_id IN (?, ?)",
        )
        .bind(projAlpha.id, projBeta.id)
        .first<{ cnt: number }>();
      expect(streamCount?.cnt).toBe(2);

      // 3. プロジェクトストリームに投稿してスレッドを並行分岐（最大1件）
      const rootMsgId = nextId();
      const postRoot = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${projAlpha.conversation_id}/messages`,
        {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({
            message_id: rootMsgId,
            content_md: "分岐元の最初の投稿です",
            recipients: [{ member_id: memberId }],
          }),
        },
      );
      expect(postRoot.status).toBe(200);

      // 完了させる（後続テストの妨げにならないように）
      const claimRoot = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
        method: "POST",
        headers: runnerHeaders(),
        body: JSON.stringify({
          runner_id: "r1",
          runtime_env_id: "env1",
          eligible_provider_ids: [providerId],
        }),
      });
      expect(claimRoot.status).toBe(200);
      const claimedRoot = (await claimRoot.json()) as {
        job: { id: string };
        lease_token: string;
        attempt_generation: number;
      };
      const outcome = {
        mode: "fresh_initial",
        provider_session_id: "ps-1",
        actual_model: "model-a",
        usage: null,
      };
      const completeRoot = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claimedRoot.job.id}/complete`,
        {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            lease_token: claimedRoot.lease_token,
            attempt_generation: claimedRoot.attempt_generation,
            result_id: `${claimedRoot.job.id}:${claimedRoot.attempt_generation}`,
            payload_hash: await completePayloadHash("親ストリーム応答", outcome, "env1"),
            payload: { content_md: "親ストリーム応答" },
            session_outcome: outcome,
            runtime_env_id: "env1",
          }),
        },
      );
      expect(completeRoot.status).toBe(200);

      const branchResList = await Promise.all([
        harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${projAlpha.conversation_id}/threads`,
          {
            method: "POST",
            headers: uiHeaders(cookie),
            body: JSON.stringify({ root_message_id: rootMsgId }),
          },
        ),
        harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${projAlpha.conversation_id}/threads`,
          {
            method: "POST",
            headers: uiHeaders(cookie),
            body: JSON.stringify({ root_message_id: rootMsgId }),
          },
        ),
      ]);
      const statuses = branchResList.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 201]);
      const branchBodies = await Promise.all(
        branchResList.map(
          (r) =>
            r.json() as Promise<{
              id: string;
              project_id: string;
              parent_conversation_id: string;
              root_message_id: string;
              title: string;
            }>,
        ),
      );
      const threadId = branchBodies[0]!.id;
      expect(branchBodies[1]!.id).toBe(threadId);
      expect(branchBodies[0]!.project_id).toBe(projAlpha.id);
      expect(branchBodies[0]!.parent_conversation_id).toBe(projAlpha.conversation_id);
      expect(branchBodies[0]!.root_message_id).toBe(rootMsgId);

      const threadDbCount = await harness.appDb
        .prepare(
          "SELECT COUNT(*) AS cnt FROM conversations WHERE scope_type = 'thread' AND root_message_id = ?",
        )
        .bind(rootMsgId)
        .first<{ cnt: number }>();
      expect(threadDbCount?.cnt).toBe(1);

      // 4. reply_count 連動：受付(+1)、再送(+0)、complete(+1)、complete再送(+0)、cancelled途中本文(+1)、cancelled本文なし(+0)、fail(+0)
      const threadMsg1 = nextId();
      const post1Payload = JSON.stringify({
        message_id: threadMsg1,
        content_md: "スレッド返信1",
        recipients: [{ member_id: memberId }],
      });
      const rPost1 = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${threadId}/messages`,
        { method: "POST", headers: uiHeaders(cookie), body: post1Payload },
      );
      expect(rPost1.status).toBe(200);
      // 同一 message_id 再送では reply_count が増えない
      const rPost1Replay = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${threadId}/messages`,
        { method: "POST", headers: uiHeaders(cookie), body: post1Payload },
      );
      expect(rPost1Replay.status).toBe(200);

      let convRow = await harness.appDb
        .prepare("SELECT reply_count FROM conversations WHERE id = ?")
        .bind(threadId)
        .first<{ reply_count: number }>();
      expect(convRow?.reply_count).toBe(1);

      // complete で +1、再送で +0
      const claim1 = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env1",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as { job: { id: string }; lease_token: string; attempt_generation: number };
      const outcome1 = {
        mode: "fresh_with_history",
        provider_session_id: "ps-2",
        actual_model: "model-a",
        usage: null,
      };
      const comp1Body = JSON.stringify({
        lease_token: claim1.lease_token,
        attempt_generation: claim1.attempt_generation,
        result_id: `${claim1.job.id}:${claim1.attempt_generation}`,
        payload_hash: await completePayloadHash("スレッドAI応答1", outcome1, "env1"),
        payload: { content_md: "スレッドAI応答1" },
        session_outcome: outcome1,
        runtime_env_id: "env1",
      });
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claim1.job.id}/complete`,
            {
              method: "POST",
              headers: runnerHeaders(),
              body: comp1Body,
            },
          )
        ).status,
      ).toBe(200);
      // 再送
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claim1.job.id}/complete`,
            {
              method: "POST",
              headers: runnerHeaders(),
              body: comp1Body,
            },
          )
        ).status,
      ).toBe(200);

      convRow = await harness.appDb
        .prepare("SELECT reply_count FROM conversations WHERE id = ?")
        .bind(threadId)
        .first<{ reply_count: number }>();
      expect(convRow?.reply_count).toBe(2);

      // 2件目投稿 (+1 -> 3)、正常中断（途中本文あり）で +1 -> 4
      const threadMsg2 = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${threadId}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: threadMsg2,
                content_md: "スレッド返信2",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);
      const claim2 = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env1",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as { job: { id: string }; lease_token: string; attempt_generation: number };
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claim2.job.id}/cancelled`,
            {
              method: "POST",
              headers: runnerHeaders(),
              body: JSON.stringify({
                lease_token: claim2.lease_token,
                attempt_generation: claim2.attempt_generation,
                partial_content_md: "途中までの本文",
              }),
            },
          )
        ).status,
      ).toBe(200);
      convRow = await harness.appDb
        .prepare("SELECT reply_count FROM conversations WHERE id = ?")
        .bind(threadId)
        .first<{ reply_count: number }>();
      expect(convRow?.reply_count).toBe(4);

      // 3件目投稿 (+1 -> 5)、本文なしキャンセル（system 到達記録のみ）は +0 -> 5 のまま
      const threadMsg3 = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${threadId}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: threadMsg3,
                content_md: "スレッド返信3",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);
      const claim3 = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env1",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as { job: { id: string }; lease_token: string; attempt_generation: number };
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claim3.job.id}/cancelled`,
            {
              method: "POST",
              headers: runnerHeaders(),
              body: JSON.stringify({
                lease_token: claim3.lease_token,
                attempt_generation: claim3.attempt_generation,
                partial_content_md: null,
              }),
            },
          )
        ).status,
      ).toBe(200);
      convRow = await harness.appDb
        .prepare("SELECT reply_count FROM conversations WHERE id = ?")
        .bind(threadId)
        .first<{ reply_count: number }>();
      expect(convRow?.reply_count).toBe(5);

      // 5. S11 スレッド返信一覧のページング（境界トークン固定で重複・欠落なし）
      const page1Res = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/projects/${projAlpha.id}/thread-replies?limit=2`,
        { headers: uiHeaders(cookie, false) },
      );
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as {
        items: Array<{
          id: string;
          sender_type: string;
          delivery_status: string;
          thread_title: string;
          thread_is_archived: number;
          root_message_id: string;
        }>;
        boundary_token: string;
        next_cursor: string | null;
        has_more: boolean;
      };
      expect(page1.items).toHaveLength(2);
      expect(page1.has_more).toBe(true);
      expect(page1.next_cursor).toBeTruthy();
      expect(page1.items[0]!.root_message_id).toBe(rootMsgId);
      expect(page1.items[0]!.thread_title).toBe("分岐元の最初の投稿です");

      // ページ取得の途中で新規返信を1件追加する（旧境界には混入しないこと）
      const midMsgId = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${threadId}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: midMsgId,
                content_md: "ページング途中の新着返信",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);

      const collectedIds = page1.items.map((i) => i.id);
      let cursor = page1.next_cursor;
      while (cursor) {
        const nextRes = await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/projects/${projAlpha.id}/thread-replies?limit=2&boundary_token=${encodeURIComponent(page1.boundary_token)}&cursor=${encodeURIComponent(cursor)}`,
          { headers: uiHeaders(cookie, false) },
        );
        expect(nextRes.status).toBe(200);
        const page = (await nextRes.json()) as typeof page1;
        for (const item of page.items) {
          expect(item.sender_type).not.toBe("system");
          collectedIds.push(item.id);
        }
        cursor = page.next_cursor;
      }

      // 初回境界時点の5件のみ、重複・欠落なし（途中追加の midMsgId は含まれない）
      expect(collectedIds).toHaveLength(5);
      expect(new Set(collectedIds).size).toBe(5);
      expect(collectedIds).not.toContain(midMsgId);

      // 境界トークンなしで先頭再取得すれば6件になる
      const refreshed = (await (
        await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/projects/${projAlpha.id}/thread-replies?limit=50`,
          { headers: uiHeaders(cookie, false) },
        )
      ).json()) as typeof page1;
      expect(refreshed.items).toHaveLength(6);
      expect(refreshed.items.map((i) => i.id)).toContain(midMsgId);
    },
    testTimeout,
  );

  test(
    "Thread branching validation: non-branchable rows, 40-codepoint title, archive rules, and replay-before-archive",
    async () => {
      // タイトル生成：40 コードポイント規則とサロゲートペア保護
      const emojiPrefix = "😀".repeat(39);
      const longTitle = deriveThreadTitle(`\n\n  ${emojiPrefix}🚀余分な文字  \n2行目`);
      expect(Array.from(longTitle)).toHaveLength(40);
      expect(longTitle).toBe(`${emojiPrefix}🚀`);
      expect(deriveThreadTitle("   \n\t\n   ")).toBe("スレッド");

      const { providerId, memberId } = await seedProviderAndMember(harness.appDb);
      const proj = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/projects`, {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ name: "Archive Test Proj" }),
        })
      ).json()) as { id: string; conversation_id: string };
      await assignMemberToProject(harness.appDb, proj.id, memberId);

      // 1. 途中本文（cancelled）と到達記録（system）と失敗行（failed）は分岐不可（409 root_not_branchable）
      const userMsgId = nextId();
      const postBody = JSON.stringify({
        message_id: userMsgId,
        content_md: `${emojiPrefix}🚀後続テキスト`,
        recipients: [{ member_id: memberId }],
      });
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/messages`,
            { method: "POST", headers: uiHeaders(cookie), body: postBody },
          )
        ).status,
      ).toBe(200);

      const claimed = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env1",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as { job: { id: string }; lease_token: string; attempt_generation: number };
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claimed.job.id}/cancelled`,
            {
              method: "POST",
              headers: runnerHeaders(),
              body: JSON.stringify({
                lease_token: claimed.lease_token,
                attempt_generation: claimed.attempt_generation,
                partial_content_md: "途中本文のみ",
              }),
            },
          )
        ).status,
      ).toBe(200);

      const partialRow = await harness.appDb
        .prepare(
          "SELECT id FROM messages WHERE conversation_id = ? AND delivery_status = 'cancelled'",
        )
        .bind(proj.conversation_id)
        .first<{ id: string }>();
      expect(partialRow).toBeTruthy();

      const branchPartial = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/threads`,
        {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ root_message_id: partialRow!.id }),
        },
      );
      expect(branchPartial.status).toBe(409);
      expect(((await branchPartial.json()) as { error: string }).error).toBe("root_not_branchable");

      // 到達記録行・失敗行も 409 root_not_branchable
      const sysMsgId = nextId();
      const failMsgId = nextId();
      await harness.appDb.batch([
        harness.appDb
          .prepare(
            `INSERT INTO messages (id, conversation_id, project_id, server_seq, turn_seq, sender_type, content_md, delivery_status, created_at, updated_at)
             VALUES (?, ?, ?, 90, 90, 'system', '', 'completed', ?, ?)`,
          )
          .bind(sysMsgId, proj.conversation_id, proj.id, initialTime, initialTime),
        harness.appDb
          .prepare(
            `INSERT INTO messages (id, conversation_id, project_id, server_seq, turn_seq, sender_type, content_md, delivery_status, created_at, updated_at)
             VALUES (?, ?, ?, 91, 91, 'ai_member', 'err', 'failed', ?, ?)`,
          )
          .bind(failMsgId, proj.conversation_id, proj.id, initialTime, initialTime),
      ]);
      for (const badId of [sysMsgId, failMsgId, "nonexistent-msg-id"]) {
        const res = await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/threads`,
          {
            method: "POST",
            headers: uiHeaders(cookie),
            body: JSON.stringify({ root_message_id: badId }),
          },
        );
        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: string }).error).toBe("root_not_branchable");
      }

      // 正常な分岐（タイトルが 40 コードポイント）
      const threadRes = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/threads`,
        {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ root_message_id: userMsgId }),
        },
      );
      expect(threadRes.status).toBe(201);
      const thread = (await threadRes.json()) as { id: string; title: string };
      expect(thread.title).toBe(`${emojiPrefix}🚀`);

      // main / project_stream はアーカイブ不可（409 not_archivable）
      const archStream = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/archive`,
        {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ is_archived: true }),
        },
      );
      expect(archStream.status).toBe(409);
      expect(((await archStream.json()) as { error: string }).error).toBe("not_archivable");

      // スレッドのアーカイブ後、新規投稿は 409 conversation_archived
      const archThread = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${thread.id}/archive`,
        {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ is_archived: true }),
        },
      );
      expect(archThread.status).toBe(200);
      expect(((await archThread.json()) as { is_archived: number }).is_archived).toBe(1);

      const postToArchivedThread = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${thread.id}/messages`,
        {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({
            message_id: nextId(),
            content_md: "アーカイブ後の新規投稿",
            recipients: [{ member_id: memberId }],
          }),
        },
      );
      expect(postToArchivedThread.status).toBe(409);
      expect(((await postToArchivedThread.json()) as { error: string }).error).toBe(
        "conversation_archived",
      );

      // プロジェクトをアーカイブすると、そのストリームでの新規分岐は 409 conversation_archived
      const rootMsg2 = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: rootMsg2,
                content_md: "アーカイブ前投稿",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);

      expect(
        (
          await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/projects/${proj.id}/archive`, {
            method: "POST",
            headers: uiHeaders(cookie),
            body: JSON.stringify({ status: "archived" }),
          })
        ).status,
      ).toBe(200);

      const branchAfterArchive = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/threads`,
        {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ root_message_id: rootMsg2 }),
        },
      );
      expect(branchAfterArchive.status).toBe(409);
      expect(((await branchAfterArchive.json()) as { error: string }).error).toBe(
        "conversation_archived",
      );

      // アーカイブ後でも、受付済み投稿の再送（同じ message_id・同じ内容）は操作照合が先に行われ保存 ACK (200) が返る
      const replayAfterArchive = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/messages`,
        { method: "POST", headers: uiHeaders(cookie), body: postBody },
      );
      expect(replayAfterArchive.status).toBe(200);
      expect(((await replayAfterArchive.json()) as { ack: boolean; message_id: string }).ack).toBe(
        true,
      );
    },
    testTimeout,
  );

  test(
    "F-02 & J-06 (API): sync boundary, arrival record ordering, cursor reset, and past/single/around reads",
    async () => {
      const { providerId, memberId } = await seedProviderAndMember(harness.appDb);
      const proj = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/projects`, {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ name: "Sync Test Proj" }),
        })
      ).json()) as { id: string; conversation_id: string };
      await assignMemberToProject(harness.appDb, proj.id, memberId);

      // 1件目投稿＋失敗到達記録（waiting_approval / manual_review による順序ガード確認も兼ねる）
      const m1 = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: m1,
                content_md: "ターン1",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);

      // 初回同期（queued -> auto_progressing: true）
      const sync1 = (await (
        await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/sync?after_seq=0`,
          { headers: uiHeaders(cookie, false) },
        )
      ).json()) as {
        boundary_seq: number;
        applied_last_seq: number | null;
        has_more: boolean;
        reset_required: boolean;
        messages: Array<{
          id: string;
          server_seq: number;
          sender_type: string;
          structured_actions_json: string | null;
        }>;
        job_snapshot: Array<{ job_id: string; status: string; turn_seq: number }>;
        summary: { needs_attention: boolean; auto_progressing: boolean };
      };
      expect(sync1.boundary_seq).toBe(1);
      expect(sync1.applied_last_seq).toBe(1);
      expect(sync1.reset_required).toBe(false);
      expect(sync1.messages).toHaveLength(1);
      expect(sync1.summary).toEqual({ needs_attention: false, auto_progressing: true });

      // ターン1のジョブを waiting_approval にし、ターン2を queued にする -> 順序ガードで阻まれているため auto_progressing: false
      const job1Id = sync1.job_snapshot[0]!.job_id;
      await harness.appDb
        .prepare("UPDATE ai_jobs SET status = 'waiting_approval' WHERE id = ?")
        .bind(job1Id)
        .run();

      const m2 = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: m2,
                content_md: "ターン2（待機）",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);

      const syncBlocked = (await (
        await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/sync?after_seq=1`,
          { headers: uiHeaders(cookie, false) },
        )
      ).json()) as typeof sync1;
      expect(syncBlocked.summary).toEqual({ needs_attention: true, auto_progressing: false });

      // J-06: 205件のダミー確定行を挿入してページ境界（200件）を作り、ページ取得の間に状態到達記録を確定させる
      const extraStmts: D1PreparedStatement[] = [];
      for (let seq = 3; seq <= 207; seq += 1) {
        extraStmts.push(
          harness.appDb
            .prepare(
              `INSERT INTO messages (id, conversation_id, project_id, server_seq, turn_seq, sender_type, content_md, delivery_status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'user', ?, 'accepted', ?, ?)`,
            )
            .bind(
              nextId(),
              proj.conversation_id,
              proj.id,
              seq,
              seq,
              `msg-${seq}`,
              initialTime,
              initialTime,
            ),
        );
      }
      extraStmts.push(
        harness.appDb
          .prepare(
            "UPDATE conversations SET last_server_seq = 207, last_turn_seq = 207 WHERE id = ?",
          )
          .bind(proj.conversation_id),
      );
      await harness.appDb.batch(extraStmts);

      // ページ1 (after_seq=0) -> 200件、has_more=true、applied_last_seq=200（boundary_seq=207 へ飛ばない）
      const page1 = (await (
        await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/sync?after_seq=0`,
          { headers: uiHeaders(cookie, false) },
        )
      ).json()) as typeof sync1;
      expect(page1.boundary_seq).toBe(207);
      expect(page1.has_more).toBe(true);
      expect(page1.messages).toHaveLength(200);
      expect(page1.applied_last_seq).toBe(200);

      // ページ1とページ2の間に、ジョブを claim -> fail(limit_breakdown 付き) して到達記録を確定させる
      await harness.appDb
        .prepare("UPDATE ai_jobs SET status = 'completed' WHERE id = ?")
        .bind(job1Id)
        .run();
      const claimT2 = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env1",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as { job: { id: string }; lease_token: string; attempt_generation: number };

      const diagMessage = JSON.stringify({
        stage: "prepare",
        reason: "history_limit_exceeded",
        side_effect: "confirmed_not_started",
        child: "not_started",
        measurement: {
          category: "history_reconstruction",
          measured: 70000,
          limit: 65536,
          unit: "utf8_bytes",
          breakdown: { history: 20000, auxiliary: 50000, limit: 65536, unit: "utf8_bytes" },
        },
      });
      const failRes = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claimT2.job.id}/fail`,
        {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            lease_token: claimT2.lease_token,
            attempt_generation: claimT2.attempt_generation,
            error_code: "SESSION_UNRESUMABLE",
            error_message: diagMessage,
          }),
        },
      );
      expect(failRes.status).toBe(200);

      // ページ2 (after_seq=200) -> 201..208 を取得し、到達記録（208）が欠落せず limit_breakdown も保持されている
      const page2 = (await (
        await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/sync?after_seq=${page1.applied_last_seq}`,
          { headers: uiHeaders(cookie, false) },
        )
      ).json()) as typeof sync1;
      expect(page2.has_more).toBe(false);
      expect(page2.boundary_seq).toBe(208);
      expect(page2.applied_last_seq).toBe(208);
      expect(page2.messages).toHaveLength(8);
      const arrival = page2.messages.find((m) => m.sender_type === "system");
      expect(arrival).toBeTruthy();
      const arrivalActions = JSON.parse(arrival!.structured_actions_json ?? "{}") as {
        status?: string;
        limit_breakdown?: { history: number; auxiliary: number; limit: number; unit: string };
      };
      expect(arrivalActions.status).toBe("unresumable");
      expect(arrivalActions.limit_breakdown).toEqual({
        history: 20000,
        auxiliary: 50000,
        limit: 65536,
        unit: "utf8_bytes",
      });

      // カーソル再構築：after_seq > boundary_seq -> reset_required: true
      const resetRes = (await (
        await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/sync?after_seq=999`,
          { headers: uiHeaders(cookie, false) },
        )
      ).json()) as typeof sync1;
      expect(resetRes.reset_required).toBe(true);
      expect(resetRes.messages).toEqual([]);
      expect(resetRes.job_snapshot.length).toBeGreaterThan(0);

      // 過去ページ・特定行・起点周辺取得（カーソル非干渉）
      const pastRes = (await (
        await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/messages?before_seq=10&limit=5`,
          { headers: uiHeaders(cookie, false) },
        )
      ).json()) as { messages: Array<{ server_seq: number }>; has_more: boolean };
      expect(pastRes.messages.map((m) => m.server_seq)).toEqual([5, 6, 7, 8, 9]);
      expect(pastRes.has_more).toBe(true);

      const singleRes = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/messages/${m1}`,
        { headers: uiHeaders(cookie, false) },
      );
      expect(singleRes.status).toBe(200);
      expect(((await singleRes.json()) as { id: string; server_seq: number }).server_seq).toBe(1);

      const aroundRes = (await (
        await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${proj.conversation_id}/messages/around/${m2}?radius=2`,
          { headers: uiHeaders(cookie, false) },
        )
      ).json()) as { anchor_seq: number; messages: Array<{ server_seq: number }> };
      expect(aroundRes.anchor_seq).toBe(2);
      expect(aroundRes.messages.map((m) => m.server_seq)).toEqual([1, 2, 3, 4]);
    },
    testTimeout,
  );

  test(
    "F-03 & claim auxiliary_context: project_stream auto-ref, main cross-ref pack & filter, thread root_message, missing data -> unresumable",
    async () => {
      const { providerId, memberId } = await seedProviderAndMember(harness.appDb, {
        supportsServerSession: 1,
      });

      // 新規プロジェクト2件（active）と1件（archived）を用意
      const projA = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/projects`, {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ name: "CrossRef A", description: "Desc A" }),
        })
      ).json()) as { id: string; conversation_id: string };
      const projB = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/projects`, {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ name: "CrossRef B", description: "Desc B" }),
        })
      ).json()) as { id: string; conversation_id: string };
      const projArch = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/projects`, {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ name: "CrossRef Archived", description: "Desc Arch" }),
        })
      ).json()) as { id: string; conversation_id: string };
      await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/projects/${projArch.id}/archive`, {
        method: "POST",
        headers: uiHeaders(cookie),
        body: JSON.stringify({ status: "archived" }),
      });
      await assignMemberToProject(harness.appDb, projA.id, memberId);
      await assignMemberToProject(harness.appDb, projB.id, memberId);

      // 1. project_stream：補助コンテキストが空（pinned canonical なし）なら reuse_provider_session が維持される
      const msgEmpty1 = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${projA.conversation_id}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: msgEmpty1,
                content_md: "初回メッセージ",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);
      const claimEmpty1 = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env-reuse",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as {
        job: { id: string };
        lease_token: string;
        attempt_generation: number;
        session_plan: { mode: string };
        auxiliary_context?: unknown;
      };
      expect(claimEmpty1.auxiliary_context).toBeUndefined();
      expect(claimEmpty1.session_plan.mode).toBe("fresh_initial");

      const outEmpty1 = {
        mode: "fresh_initial",
        provider_session_id: "ps-reuse-1",
        actual_model: "model-a",
        usage: null,
      };
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claimEmpty1.job.id}/complete`,
            {
              method: "POST",
              headers: runnerHeaders(),
              body: JSON.stringify({
                lease_token: claimEmpty1.lease_token,
                attempt_generation: claimEmpty1.attempt_generation,
                result_id: `${claimEmpty1.job.id}:${claimEmpty1.attempt_generation}`,
                payload_hash: await completePayloadHash("初回応答", outEmpty1, "env-reuse"),
                payload: { content_md: "初回応答" },
                session_outcome: outEmpty1,
                runtime_env_id: "env-reuse",
              }),
            },
          )
        ).status,
      ).toBe(200);

      // 2ターン目も空集合なので reuse_provider_session になる
      const msgEmpty2 = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${projA.conversation_id}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: msgEmpty2,
                content_md: "2ターン目",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);
      const claimEmpty2 = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env-reuse",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as typeof claimEmpty1;
      expect(claimEmpty2.auxiliary_context).toBeUndefined();
      expect(claimEmpty2.session_plan.mode).toBe("reuse_provider_session");
      const outEmpty2 = {
        mode: "reuse_provider_session",
        provider_session_id: "ps-reuse-1",
        actual_model: "model-a",
        usage: null,
      };
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claimEmpty2.job.id}/complete`,
            {
              method: "POST",
              headers: runnerHeaders(),
              body: JSON.stringify({
                lease_token: claimEmpty2.lease_token,
                attempt_generation: claimEmpty2.attempt_generation,
                result_id: `${claimEmpty2.job.id}:${claimEmpty2.attempt_generation}`,
                payload_hash: await completePayloadHash("2ターン応答", outEmpty2, "env-reuse"),
                payload: { content_md: "2ターン応答" },
                session_outcome: outEmpty2,
                runtime_env_id: "env-reuse",
              }),
            },
          )
        ).status,
      ).toBe(200);

      // 2. 文書を追加：canonical+pinned、canonical+unpinned、draft+pinned
      const pinnedDocId = nextId();
      const unpinnedDocId = nextId();
      const draftDocId = nextId();
      await harness.appDb.batch([
        harness.appDb
          .prepare(
            `INSERT INTO documents (id, project_id, doc_kind, title, content_md, author_type, doc_status, is_pinned_context, created_at, updated_at)
             VALUES (?, ?, 'project_note', 'Pinned Spec', '# Heading\n\nこれは正本仕様の本文です。', 'user', 'canonical', 1, ?, ?)`,
          )
          .bind(pinnedDocId, projA.id, initialTime, "2026-01-02T00:00:00.000Z"),
        harness.appDb
          .prepare(
            `INSERT INTO documents (id, project_id, doc_kind, title, content_md, author_type, doc_status, is_pinned_context, created_at, updated_at)
             VALUES (?, ?, 'project_note', 'Unpinned Canonical', '未指定の正本文書です。', 'user', 'canonical', 0, ?, ?)`,
          )
          .bind(unpinnedDocId, projA.id, initialTime, "2026-01-01T00:00:00.000Z"),
        harness.appDb
          .prepare(
            `INSERT INTO documents (id, project_id, doc_kind, title, content_md, author_type, doc_status, is_pinned_context, created_at, updated_at)
             VALUES (?, ?, 'project_note', 'Draft Pinned', '下書き本文', 'user', 'draft', 1, ?, ?)`,
          )
          .bind(draftDocId, projA.id, initialTime, "2026-01-03T00:00:00.000Z"),
        harness.appDb
          .prepare(
            `INSERT INTO tasks (id, owner_type, project_id, title, status, created_at, updated_at)
             VALUES (?, 'user', ?, 'Task A1', 'todo', ?, ?)`,
          )
          .bind(nextId(), projA.id, initialTime, initialTime),
      ]);

      // 3ターン目：pinned canonical のみ渡り、session_plan.mode は fresh_with_history に強制される
      const msgPinned = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${projA.conversation_id}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: msgPinned,
                content_md: "3ターン目",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);
      const claimPinned = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env-reuse",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as {
        job: { id: string };
        lease_token: string;
        attempt_generation: number;
        session_plan: { mode: string };
        auxiliary_context?: {
          project_documents?: Array<{ id: string; title: string; content_md: string }>;
        };
      };
      expect(claimPinned.session_plan.mode).toBe("fresh_with_history");
      expect(claimPinned.auxiliary_context?.project_documents?.map((d) => d.id)).toEqual([
        pinnedDocId,
      ]);

      // project_stream で cross_reference_project_id を指定すると 400
      const badCrossRefOnProj = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${projA.conversation_id}/messages`,
        {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({
            message_id: nextId(),
            content_md: "不正指定",
            recipients: [{ member_id: memberId }],
            cross_reference_project_id: projA.id,
          }),
        },
      );
      expect(badCrossRefOnProj.status).toBe(400);

      // 3. main 会話の claim：横断参照パック（active プロジェクトのみ、canonical 全件に summary あり）
      const mainConv = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/conversations/main`, {
          method: "POST",
          headers: uiHeaders(cookie),
        })
      ).json()) as { id: string };

      const mainMsg1 = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${mainConv.id}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: mainMsg1,
                content_md: "全プロジェクト確認",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);

      const claimMainAll = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env-reuse",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as {
        job: { id: string };
        lease_token: string;
        attempt_generation: number;
        session_plan: { mode: string };
        auxiliary_context?: {
          cross_reference_pack?: Array<{
            project: { id: string; name: string };
            tasks: { counts_by_status: Record<string, number>; items: Array<{ title: string }> };
            documents: Array<{ id: string; summary?: string }>;
          }>;
        };
      };
      expect(claimMainAll.session_plan.mode).toBe("fresh_with_history");
      const packIds =
        claimMainAll.auxiliary_context?.cross_reference_pack?.map((p) => p.project.id) ?? [];
      expect(packIds).toContain(projA.id);
      expect(packIds).toContain(projB.id);
      expect(packIds).not.toContain(projArch.id);
      const packA = claimMainAll.auxiliary_context?.cross_reference_pack?.find(
        (p) => p.project.id === projA.id,
      );
      expect(packA?.tasks.counts_by_status.todo).toBe(1);
      expect(packA?.documents.map((d) => d.id).sort()).toEqual([pinnedDocId, unpinnedDocId].sort());
      expect(packA?.documents.find((d) => d.id === pinnedDocId)?.summary).toBe(
        "これは正本仕様の本文です。",
      );

      // 完了させて次ターンへ
      const outMain = {
        mode: "fresh_with_history",
        provider_session_id: "ps-main-1",
        actual_model: "model-a",
        usage: null,
      };
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/runner/jobs/${claimMainAll.job.id}/complete`,
            {
              method: "POST",
              headers: runnerHeaders(),
              body: JSON.stringify({
                lease_token: claimMainAll.lease_token,
                attempt_generation: claimMainAll.attempt_generation,
                result_id: `${claimMainAll.job.id}:${claimMainAll.attempt_generation}`,
                payload_hash: await completePayloadHash("横断応答", outMain, "env-reuse"),
                payload: { content_md: "横断応答" },
                session_outcome: outMain,
                runtime_env_id: "env-reuse",
              }),
            },
          )
        ).status,
      ).toBe(200);

      // F-03: cross_reference_project_id で対象プロジェクトを絞った再実行
      const mainMsgFiltered = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${mainConv.id}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: mainMsgFiltered,
                content_md: "Proj A だけに絞って確認",
                recipients: [{ member_id: memberId }],
                cross_reference_project_id: projA.id,
              }),
            },
          )
        ).status,
      ).toBe(200);

      const claimMainFiltered = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env-reuse",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as typeof claimMainAll;
      expect(
        claimMainFiltered.auxiliary_context?.cross_reference_pack?.map((p) => p.project.id),
      ).toEqual([projA.id]);

      // 4. thread で分岐元が出典付きで渡り、confirmed_history には混ざらない
      const threadRes = await harness.dispatchFetch(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${projA.conversation_id}/threads`,
        {
          method: "POST",
          headers: uiHeaders(cookie),
          body: JSON.stringify({ root_message_id: msgEmpty1 }),
        },
      );
      expect(threadRes.status).toBe(201);
      const threadConv = (await threadRes.json()) as { id: string };

      const threadPostId = nextId();
      expect(
        (
          await harness.dispatchFetch(
            `${PUBLIC_ORIGIN}/api/v1/conversations/${threadConv.id}/messages`,
            {
              method: "POST",
              headers: uiHeaders(cookie),
              body: JSON.stringify({
                message_id: threadPostId,
                content_md: "スレッドの質問",
                recipients: [{ member_id: memberId }],
              }),
            },
          )
        ).status,
      ).toBe(200);

      const claimThread = (await (
        await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            runner_id: "r1",
            runtime_env_id: "env-reuse",
            eligible_provider_ids: [providerId],
          }),
        })
      ).json()) as {
        confirmed_history: Array<{ id: string }>;
        session_plan: { mode: string };
        auxiliary_context?: {
          root_message?: { id: string; content_md: string };
          project_documents?: Array<{ id: string }>;
        };
      };
      expect(claimThread.session_plan.mode).toBe("fresh_with_history");
      expect(claimThread.auxiliary_context?.root_message?.id).toBe(msgEmpty1);
      expect(claimThread.auxiliary_context?.root_message?.content_md).toBe("初回メッセージ");
      expect(claimThread.auxiliary_context?.project_documents?.map((d) => d.id)).toEqual([
        pinnedDocId,
      ]);
      expect(claimThread.confirmed_history.map((m) => m.id)).toEqual([threadPostId]);

      // 5. 分岐元が欠落した thread ジョブは claim 時に unresumable + 到達記録となり、次候補の claim を継続する
      const brokenThreadId = nextId();
      await harness.appDb
        .prepare(
          `INSERT INTO conversations (id, scope_type, project_id, parent_conversation_id, root_message_id, title, created_at, updated_at)
           VALUES (?, 'thread', ?, ?, 'missing-root-msg', 'Broken', ?, ?)`,
        )
        .bind(brokenThreadId, projB.id, projB.conversation_id, initialTime, initialTime)
        .run();

      const brokenPostId = nextId();
      const brokenPostAck = (await (
        await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${brokenThreadId}/messages`,
          {
            method: "POST",
            headers: uiHeaders(cookie),
            body: JSON.stringify({
              message_id: brokenPostId,
              content_md: "欠落スレッドへの投稿",
              recipients: [{ member_id: memberId }],
            }),
          },
        )
      ).json()) as { job_ids: string[] };
      const brokenJobId = brokenPostAck.job_ids[0]!;

      const healthyPostId = nextId();
      const healthyPostAck = (await (
        await harness.dispatchFetch(
          `${PUBLIC_ORIGIN}/api/v1/conversations/${projB.conversation_id}/messages`,
          {
            method: "POST",
            headers: uiHeaders(cookie),
            body: JSON.stringify({
              message_id: healthyPostId,
              content_md: "正常ジョブ",
              recipients: [{ member_id: memberId }],
            }),
          },
        )
      ).json()) as { job_ids: string[] };
      const healthyJobId = healthyPostAck.job_ids[0]!;

      const claimNext = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
        method: "POST",
        headers: runnerHeaders(),
        body: JSON.stringify({
          runner_id: "r1",
          runtime_env_id: "env-reuse",
          eligible_provider_ids: [providerId],
        }),
      });
      expect(claimNext.status).toBe(200);
      const claimedHealthy = (await claimNext.json()) as { job: { id: string } };
      expect(claimedHealthy.job.id).toBe(healthyJobId);

      // 欠落ジョブは unresumable になり、到達記録が残っている
      const brokenJobRow = await harness.appDb
        .prepare("SELECT status, error_code, ended_at FROM ai_jobs WHERE id = ?")
        .bind(brokenJobId)
        .first<{ status: string; error_code: string | null; ended_at: string | null }>();
      expect(brokenJobRow?.status).toBe("unresumable");
      expect(brokenJobRow?.error_code).toBe("SESSION_UNRESUMABLE");
      expect(brokenJobRow?.ended_at).toBeTruthy();

      const brokenArrival = await harness.appDb
        .prepare(
          "SELECT sender_type, structured_actions_json FROM messages WHERE conversation_id = ? AND sender_type = 'system'",
        )
        .bind(brokenThreadId)
        .first<{ sender_type: string; structured_actions_json: string | null }>();
      expect(brokenArrival).toBeTruthy();
      expect(JSON.parse(brokenArrival!.structured_actions_json ?? "{}")).toMatchObject({
        type: "job_state",
        job_id: brokenJobId,
        status: "unresumable",
        error_code: "SESSION_UNRESUMABLE",
      });
    },
    testTimeout,
  );
});
