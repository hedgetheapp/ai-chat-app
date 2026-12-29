import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import * as members from "../src/settings/members";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

// EV-1a 配線の回帰テスト：provider_key === 'dots' のメンバー宛の受付だけが
// seat_event_outbox へ合図を積み、request_sha256 が依頼本文（origin メッセージの
// content_md）の SHA-256 と一致することを固定する（2026-12-26 配線時判断）。
// レビュー job-20261226-070645-46d3 の必須 R1（照合値の帰属）への対応を含む：
// 帰属は「同じ受付ハンドラ内で、保存した本文そのものから計算する」ことで担保する。

const initialTime = "2026-01-01T00:00:00.000Z";
const initialTimeMs = Date.parse(initialTime);
const hookTimeout = 120_000;
const testTimeout = 60_000;

function fixtureId(): string {
  return members.newId(initialTimeMs);
}

async function signInOwner(harness: Harness): Promise<string> {
  const email = "seat-events-owner@example.com";
  const password = "owner-test-password-1234";
  const auth = createAuth(harness.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });

  await harness.appDb
    .prepare(
      `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, 'Owner', ?, ?)`,
    )
    .bind(fixtureId(), user.id, initialTime, initialTime)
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
  if (!session) {
    throw new Error("Missing Better Auth session cookie");
  }
  return session.split(";", 1).join("");
}

async function seedFixtures(db: D1Database, providerKey: string) {
  const providerId = fixtureId();
  const memberId = fixtureId();
  const conversationId = fixtureId();

  await db.batch([
    db
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, is_enabled, supports_model_selection,
           supports_effort_selection, supports_custom_prompt, created_at, updated_at
         ) VALUES (?, ?, 'Seat', 'mcp_events', 1, 1, 1, 1, ?, ?)`,
      )
      .bind(providerId, providerKey, initialTime, initialTime),
    db
      .prepare(
        `INSERT INTO ai_provider_models (
           id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled
         ) VALUES (?, ?, 'model-a', 'Model A', ?, 1, 1)`,
      )
      .bind(fixtureId(), providerId, '["low","high"]'),
    db
      .prepare(
        `INSERT INTO ai_members (
           id, name, provider_id, default_model, default_effort, default_custom_prompt,
           created_at, updated_at
         ) VALUES (?, 'Member', ?, 'model-a', 'high', 'Member prompt', ?, ?)`,
      )
      .bind(memberId, providerId, initialTime, initialTime),
    db
      .prepare(
        `INSERT INTO conversations (id, scope_type, project_id, created_at, updated_at)
         VALUES (?, 'main', NULL, ?, ?)`,
      )
      .bind(conversationId, initialTime, initialTime),
  ]);
  return { providerId, memberId, conversationId };
}

describe("EV-1a 受付フック（seat_event_outbox）", () => {
  let harness: Harness;
  let cookie: string;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    harness = await createHarness();
    cookie = await signInOwner(harness);
    app = createApp({ now: () => initialTimeMs });
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  function post(conversationId: string, body: object) {
    return app.request(
      `${PUBLIC_ORIGIN}/api/v1/conversations/${conversationId}/messages`,
      {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: PUBLIC_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
      harness.env,
    );
  }

  test(
    "dots 宛の受付で outbox に1行積まれ、request_sha256 が本文の SHA-256 と一致する",
    async () => {
      const fixtures = await seedFixtures(harness.appDb, "dots");
      const content = "  # 依頼\nDots 席への本文  \n";
      const body = {
        message_id: fixtureId(),
        content_md: content,
        recipients: [{ member_id: fixtures.memberId }],
      };
      const response = await post(fixtures.conversationId, body);
      expect(response.status).toBe(200);
      const ack = (await response.json()) as { job_ids: string[] };
      const [jobId] = ack.job_ids;
      if (!jobId) throw new Error("Missing job ID in ACK");

      const row = await harness.appDb
        .prepare("SELECT * FROM seat_event_outbox WHERE job_id = ?")
        .bind(jobId)
        .first<{
          event_id: string;
          generation: number;
          request_sha256: string;
          kind: string;
          member_id: string;
          status: string;
        }>();
      expect(row).not.toBeNull();
      expect(row?.event_id).toMatch(/^evt_/);
      expect(row?.generation).toBe(0);
      expect(row?.request_sha256).toBe(await defaultWebCryptoSha256Hex(content));
      expect(row?.kind).toBe("job_assigned");
      expect(row?.member_id).toBe(fixtures.memberId);
      expect(row?.status).toBe("pending");

      // 再送（同一 message_id の再受付）では二重に積まれない。
      const replay = await post(fixtures.conversationId, body);
      expect(replay.status).toBe(200);
      const count = await harness.appDb
        .prepare("SELECT count(*) AS n FROM seat_event_outbox WHERE job_id = ?")
        .bind(jobId)
        .first<{ n: number }>();
      expect(count?.n).toBe(1);
    },
    testTimeout,
  );

  test(
    "dots 宛2件ではジョブ2件と配属イベント2件が同じ受付で確定し、再送でも増えない（必須9）",
    async () => {
      const db = harness.appDb;
      // provider_key='dots' は一意で、同一ハーネス内の先行テストが既に作っている場合は
      // その接続を再利用する（単独実行時は新規に作る）。接続はメンバー間で共有する。
      let fixtures: Awaited<ReturnType<typeof seedFixtures>>;
      const existingProvider = await db
        .prepare("SELECT id FROM ai_providers WHERE provider_key = 'dots'")
        .first<{ id: string }>();
      if (existingProvider) {
        const existingMember = await db
          .prepare("SELECT id FROM ai_members WHERE provider_id = ? LIMIT 1")
          .bind(existingProvider.id)
          .first<{ id: string }>();
        if (!existingMember) throw new Error("Missing existing dots member");
        const conversationId = fixtureId();
        await db
          .prepare(
            `INSERT INTO conversations (id, scope_type, project_id, created_at, updated_at)
             VALUES (?, 'main', NULL, ?, ?)`,
          )
          .bind(conversationId, initialTime, initialTime)
          .run();
        fixtures = {
          providerId: existingProvider.id,
          memberId: existingMember.id,
          conversationId,
        };
      } else {
        fixtures = await seedFixtures(db, "dots");
      }
      // 同じ dots 接続に2人目のメンバーを足す。
      const secondMemberId = fixtureId();
      await db
        .prepare(
          `INSERT INTO ai_members (
             id, name, provider_id, default_model, default_effort, default_custom_prompt,
             created_at, updated_at
           ) VALUES (?, 'Member2', ?, 'model-a', 'high', 'Member prompt', ?, ?)`,
        )
        .bind(secondMemberId, fixtures.providerId, initialTime, initialTime)
        .run();
      const content = "Dots 2人への本文";
      const body = {
        message_id: fixtureId(),
        content_md: content,
        recipients: [{ member_id: fixtures.memberId }, { member_id: secondMemberId }],
      };
      const response = await post(fixtures.conversationId, body);
      expect(response.status).toBe(200);
      const ack = (await response.json()) as { job_ids: string[] };
      expect(ack.job_ids).toHaveLength(2);

      const expectedSha = await defaultWebCryptoSha256Hex(content);
      const rows = await db
        .prepare(
          `SELECT job_id, member_id, generation, request_sha256, kind, status
           FROM seat_event_outbox WHERE job_id IN (?, ?) ORDER BY member_id ASC`,
        )
        .bind(ack.job_ids[0], ack.job_ids[1])
        .all<{
          job_id: string;
          member_id: string;
          generation: number;
          request_sha256: string;
          kind: string;
          status: string;
        }>();
      expect(rows.results).toHaveLength(2);
      expect(new Set(rows.results.map((row) => row.job_id))).toEqual(new Set(ack.job_ids));
      expect(new Set(rows.results.map((row) => row.member_id))).toEqual(
        new Set([fixtures.memberId, secondMemberId]),
      );
      for (const row of rows.results) {
        expect(row.generation).toBe(0);
        expect(row.request_sha256).toBe(expectedSha);
        expect(row.kind).toBe("job_assigned");
        expect(row.status).toBe("pending");
      }

      const replay = await post(fixtures.conversationId, body);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(ack);
      const count = await db
        .prepare(
          "SELECT count(*) AS n FROM seat_event_outbox WHERE job_id IN (?, ?)",
        )
        .bind(ack.job_ids[0], ack.job_ids[1])
        .first<{ n: number }>();
      expect(count?.n).toBe(2);
    },
    testTimeout,
  );

  test(
    "dots 以外の宛先では outbox に積まれない",
    async () => {
      const fixtures = await seedFixtures(harness.appDb, "codex_exec");
      const body = {
        message_id: fixtureId(),
        content_md: "通常メンバーへの本文",
        recipients: [{ member_id: fixtures.memberId }],
      };
      const response = await post(fixtures.conversationId, body);
      expect(response.status).toBe(200);
      const ack = (await response.json()) as { job_ids: string[] };
      const [jobId] = ack.job_ids;
      if (!jobId) throw new Error("Missing job ID in ACK");

      const row = await harness.appDb
        .prepare("SELECT * FROM seat_event_outbox WHERE job_id = ?")
        .bind(jobId)
        .first();
      expect(row).toBeNull();
    },
    testTimeout,
  );
});
