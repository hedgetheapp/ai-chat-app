import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import { getJob } from "../src/jobs/shared";
import * as members from "../src/settings/members";
import * as projects from "../src/settings/projects";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const initialTime = "2026-01-01T00:00:00.000Z";
const initialTimeMs = Date.parse(initialTime);
const hookTimeout = 120_000;
const testTimeout = 60_000;

function fixtureId(): string {
  return members.newId(initialTimeMs);
}

async function signInOwner(harness: Harness): Promise<string> {
  const email = "b1-owner@example.com";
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

type FixtureOptions = {
  providerEnabled?: 0 | 1;
  modelEnabled?: 0 | 1;
  projectStatus?: "active" | "archived";
  assignmentActive?: 0 | 1;
};

async function seedFixtures(
  db: D1Database,
  {
    providerEnabled = 1,
    modelEnabled = 1,
    projectStatus,
    assignmentActive = 1,
  }: FixtureOptions = {},
) {
  const providerId = fixtureId();
  const memberId = fixtureId();
  const conversationId = fixtureId();
  const projectId = projectStatus === undefined ? null : fixtureId();

  const statements = [
    db
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, is_enabled, supports_model_selection,
           supports_effort_selection, supports_custom_prompt, created_at, updated_at
         ) VALUES (?, ?, 'Codex', 'codex_exec', ?, 1, 1, 1, ?, ?)`,
      )
      .bind(providerId, `test-${providerId}`, providerEnabled, initialTime, initialTime),
    db
      .prepare(
        `INSERT INTO ai_provider_models (
           id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled
         ) VALUES (?, ?, 'model-a', 'Model A', ?, 1, ?)`,
      )
      .bind(fixtureId(), providerId, '["low","high"]', modelEnabled),
    db
      .prepare(
        `INSERT INTO ai_members (
           id, name, provider_id, default_model, default_effort, default_custom_prompt,
           created_at, updated_at
         ) VALUES (?, 'Member', ?, 'model-a', 'high', 'Member prompt', ?, ?)`,
      )
      .bind(memberId, providerId, initialTime, initialTime),
  ];

  if (projectId !== null) {
    statements.push(
      db
        .prepare(
          `INSERT INTO projects (id, name, status, created_at, updated_at)
           VALUES (?, 'Project', ?, ?, ?)`,
        )
        .bind(projectId, projectStatus, initialTime, initialTime),
      db
        .prepare(
          `INSERT INTO project_members (
             id, project_id, member_id, is_active, override_effort, project_prompt_append,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'low', 'Project prompt', ?, ?)`,
        )
        .bind(fixtureId(), projectId, memberId, assignmentActive, initialTime, initialTime),
    );
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO conversations (id, scope_type, project_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(
        conversationId,
        projectId === null ? "main" : "project_stream",
        projectId,
        initialTime,
        initialTime,
      ),
  );
  await db.batch(statements);
  return { providerId, memberId, conversationId, projectId };
}

type Fixtures = Awaited<ReturnType<typeof seedFixtures>>;

function messageBody({ memberId }: Fixtures) {
  return {
    message_id: fixtureId(),
    content_md: "  # 投稿\n本文  \n",
    recipients: [{ member_id: memberId }],
  };
}

describe("T-09 B1 メッセージ受付", () => {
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

  function post({ conversationId }: Fixtures, body: object) {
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

  function acceptanceState({ conversationId }: Fixtures) {
    return harness.appDb
      .prepare(
        `SELECT last_server_seq, last_turn_seq, updated_at,
           (SELECT count(*) FROM messages) AS messages,
           (SELECT count(*) FROM ai_jobs) AS jobs,
           (SELECT count(*) FROM operations) AS operations
         FROM conversations WHERE id = ?`,
      )
      .bind(conversationId)
      .first();
  }

  test(
    "メッセージと配属上書き込みの実効設定を保存して ACK を返す",
    async () => {
      const fixtures = await seedFixtures(harness.appDb, { projectStatus: "active" });
      const body = messageBody(fixtures);
      const response = await post(fixtures, body);
      expect(response.status).toBe(200);
      const ack = (await response.json()) as { job_ids: string[] };
      const [jobId] = ack.job_ids;
      if (!jobId) {
        throw new Error("Missing job ID in ACK");
      }
      expect(ack).toEqual({
        ack: true,
        message_id: body.message_id,
        job_ids: [jobId],
        server_seq: 1,
        turn_seq: 1,
      });

      const db = harness.appDb;
      expect(
        await db.prepare("SELECT * FROM messages WHERE id = ?").bind(body.message_id).first(),
      ).toMatchObject({
        conversation_id: fixtures.conversationId,
        project_id: fixtures.projectId,
        sender_type: "user",
        content_md: body.content_md,
        delivery_status: "accepted",
        server_seq: 1,
        turn_seq: 1,
      });

      const prompt = "Member prompt\n\nProject prompt";
      const configHash = await defaultWebCryptoSha256Hex(
        JSON.stringify({
          provider_id: fixtures.providerId,
          model: "model-a",
          effort: "low",
          custom_prompt: prompt,
        }),
      );
      expect(await getJob(db, jobId)).toMatchObject({
        message_id: body.message_id,
        project_id: fixtures.projectId,
        conversation_id: fixtures.conversationId,
        turn_group_id: body.message_id,
        turn_seq: 1,
        target_member_id: fixtures.memberId,
        provider_id: fixtures.providerId,
        effective_model: "model-a",
        effective_effort: "low",
        effective_custom_prompt: prompt,
        effective_config_hash: configHash,
        job_type: "chat_reply",
        status: "queued",
        retry_policy: "at_least_once",
        max_attempts: 3,
      });
    },
    testTimeout,
  );

  test(
    "同じ投稿を再送すると保存済み ACK を返し、行を追加しない",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const body = messageBody(fixtures);
      const original = await post(fixtures, body);
      expect(original.status).toBe(200);
      const originalAck: unknown = await original.json();

      const operation = await harness.appDb
        .prepare("SELECT command_type, response_json FROM operations WHERE operation_id = ?")
        .bind(body.message_id)
        .first<{ command_type: string; response_json: string }>();
      expect(operation?.command_type).toBe("post_message");
      expect(JSON.parse(operation?.response_json ?? "null")).toEqual(originalAck);

      const retry = await post(fixtures, { ...body, job_type: "chat_reply" });
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual(originalAck);

      const counts = await harness.appDb
        .prepare(
          `SELECT
           (SELECT count(*) FROM messages WHERE conversation_id = ?) AS messages,
           (SELECT count(*) FROM ai_jobs WHERE conversation_id = ?) AS jobs`,
        )
        .bind(fixtures.conversationId, fixtures.conversationId)
        .first();
      expect(counts).toEqual({ messages: 1, jobs: 1 });
    },
    testTimeout,
  );

  test(
    "同じ ID で本文またはジョブ種別が異なると fingerprint_mismatch を返す",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const body = messageBody(fixtures);
      expect((await post(fixtures, body)).status).toBe(200);
      const before = await acceptanceState(fixtures);

      for (const change of [{ content_md: "別の本文" }, { job_type: "task_organize" }]) {
        const response = await post(fixtures, { ...body, ...change });
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "fingerprint_mismatch" });
      }
      expect(await acceptanceState(fixtures)).toEqual(before);
    },
    testTimeout,
  );

  test(
    "宛先が 0 件または 2 件の投稿と、未統合ジョブ種別を拒否する",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const body = messageBody(fixtures);
      for (const recipients of [[], [...body.recipients, ...body.recipients]]) {
        const response = await post(fixtures, { ...body, recipients });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: "validation_error",
          details: [{ field: "recipients", reason: "phase1_single_recipient" }],
        });
      }

      const response = await post(fixtures, { ...body, job_type: "council_turn" });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "job_type_not_integrated" });
    },
    testTimeout,
  );

  const conflicts: { name: string; options: FixtureOptions; expected: object }[] = [
    {
      name: "接続が無効",
      options: { providerEnabled: 0 },
      expected: { error: "member_not_nominatable", reason: "provider_disabled" },
    },
    {
      name: "メンバーの既定モデルが無効",
      options: { modelEnabled: 0 },
      expected: {
        error: "settings_require_adjustment",
        adjustments: [{ field: "model", reason: "model_unavailable", savedValue: "model-a" }],
      },
    },
    {
      name: "プロジェクト配属が無効",
      options: { projectStatus: "active", assignmentActive: 0 },
      expected: { error: "member_not_nominatable", reason: "assignment_inactive" },
    },
    {
      name: "プロジェクトがアーカイブ済み",
      options: { projectStatus: "archived" },
      expected: { error: "project_archived" },
    },
  ];

  test.each(conflicts)(
    "$name の場合は 409 を返し、連番と受付テーブルを更新しない",
    async ({ options, expected }) => {
      const fixtures = await seedFixtures(harness.appDb, options);
      const before = await acceptanceState(fixtures);
      const response = await post(fixtures, messageBody(fixtures));
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual(expected);
      expect(await acceptanceState(fixtures)).toEqual(before);
    },
    testTimeout,
  );

  test(
    "最初のメンバー読み取りに古い既定モデルを返すと D1 の受付ガードが全書き込みを止める",
    async () => {
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const staleMember = await members.getMember(db, fixtures.memberId);
      expect(staleMember?.default_model).toBe("model-a");

      // 受付前に現在値をセットし、最初の読み取りだけに変更前の行を返す。
      // NULL は接続の既定モデルへ解決されるので、再検査でも設定自体は有効。
      await db
        .prepare("UPDATE ai_members SET default_model = NULL WHERE id = ?")
        .bind(fixtures.memberId)
        .run();
      const before = await acceptanceState(fixtures);
      const getMember = vi.spyOn(members, "getMember").mockResolvedValueOnce(staleMember);
      try {
        const response = await post(fixtures, messageBody(fixtures));
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "acceptance_conditions_changed" });
        expect(getMember).toHaveBeenCalledTimes(2);
        expect(await acceptanceState(fixtures)).toEqual(before);
      } finally {
        getMember.mockRestore();
      }
    },
    testTimeout,
  );

  test(
    "初回検査で active を読んでも、DB でアーカイブ済みなら受付ガードが全書き込みを止める",
    async () => {
      const db = harness.appDb;
      const fixtures = await seedFixtures(db, { projectStatus: "active" });
      if (fixtures.projectId === null) throw new Error("Missing project ID");
      const staleProject = await projects.getProject(db, fixtures.projectId);
      expect(staleProject?.status).toBe("active");

      await db
        .prepare("UPDATE projects SET status = 'archived' WHERE id = ?")
        .bind(fixtures.projectId)
        .run();
      const before = await acceptanceState(fixtures);
      const getProject = vi.spyOn(projects, "getProject").mockResolvedValueOnce(staleProject);
      try {
        const response = await post(fixtures, messageBody(fixtures));
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "project_archived" });
        // 初回検査を通過し、バッチ後の再検査でアーカイブを検出する。
        expect(getProject).toHaveBeenCalledTimes(2);
        expect(await acceptanceState(fixtures)).toEqual(before);
      } finally {
        getProject.mockRestore();
      }
    },
    testTimeout,
  );

  test(
    "初回検査で有効なモデルを読んでも、DB で無効なら受付ガードが全書き込みを止める",
    async () => {
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const staleConnection = await members.readConnection(db, fixtures.providerId);
      expect(staleConnection?.models).toMatchObject([{ model_slug: "model-a", is_enabled: 1 }]);

      await db
        .prepare(
          `UPDATE ai_provider_models SET is_enabled = 0
           WHERE provider_id = ? AND model_slug = ?`,
        )
        .bind(fixtures.providerId, "model-a")
        .run();
      const before = await acceptanceState(fixtures);
      const readConnection = vi
        .spyOn(members, "readConnection")
        .mockResolvedValueOnce(staleConnection);
      try {
        const response = await post(fixtures, messageBody(fixtures));
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({
          error: "settings_require_adjustment",
          adjustments: [{ field: "model", reason: "model_unavailable", savedValue: "model-a" }],
        });
        // 初回検査を通過し、バッチ後の再検査でモデルの無効化を検出する。
        expect(readConnection).toHaveBeenCalledTimes(2);
        expect(await acceptanceState(fixtures)).toEqual(before);
      } finally {
        readConnection.mockRestore();
      }
    },
    testTimeout,
  );

  test(
    "同じ会話への 2 件目の投稿で両方の連番と更新時刻が進む",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const firstBody = messageBody(fixtures);
      const first = await post(fixtures, firstBody);
      expect(first.status).toBe(200);
      const firstAck: unknown = await first.json();
      expect(firstAck).toMatchObject({ server_seq: 1, turn_seq: 1 });

      const second = await post(fixtures, messageBody(fixtures));
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({ server_seq: 2, turn_seq: 2 });

      expect(
        await harness.appDb
          .prepare("SELECT updated_at FROM conversations WHERE id = ?")
          .bind(fixtures.conversationId)
          .first("updated_at"),
      ).toBe(new Date(initialTimeMs + 2).toISOString());

      const retry = await post(fixtures, firstBody);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual(firstAck);
    },
    testTimeout,
  );

  function sync({ conversationId }: Fixtures) {
    return app.request(
      `${PUBLIC_ORIGIN}/api/v1/conversations/${conversationId}/sync?after_seq=0`,
      {
        method: "GET",
        headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN },
      },
      harness.env,
    );
  }

  test(
    "引用つき投稿で同一会話の実在メッセージを参照すると同期応答に quote_message_id が返る",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const targetBody = messageBody(fixtures);
      const targetRes = await post(fixtures, targetBody);
      expect(targetRes.status).toBe(200);

      const quotedBody = {
        ...messageBody(fixtures),
        quote_message_id: targetBody.message_id,
      };
      const quotedRes = await post(fixtures, quotedBody);
      expect(quotedRes.status).toBe(200);

      const syncRes = await sync(fixtures);
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as {
        messages: Array<{ id: string; quote_message_id: string | null }>;
      };
      expect(syncJson.messages.find((m) => m.id === targetBody.message_id)?.quote_message_id).toBe(
        null,
      );
      expect(syncJson.messages.find((m) => m.id === quotedBody.message_id)?.quote_message_id).toBe(
        targetBody.message_id,
      );

      // 同一内容の再送は冪等に同じ ACK を返す。
      const retry = await post(fixtures, quotedBody);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual(await quotedRes.json());
    },
    testTimeout,
  );

  test(
    "不正な quote_message_id（不存在・他会話・空文字・非文字列）は投稿を失敗させず null になる",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const otherFixtures = await seedFixtures(harness.appDb);
      const otherBody = messageBody(otherFixtures);
      expect((await post(otherFixtures, otherBody)).status).toBe(200);

      const cases = [
        { label: "nonexistent", quote_message_id: fixtureId() },
        { label: "other_conversation", quote_message_id: otherBody.message_id },
        { label: "empty", quote_message_id: "   " },
        { label: "non_string", quote_message_id: 12345 },
      ];
      const postedIds: string[] = [];
      for (const testCase of cases) {
        const body = {
          ...messageBody(fixtures),
          quote_message_id: testCase.quote_message_id,
        };
        const res = await post(fixtures, body);
        expect(res.status, testCase.label).toBe(200);
        postedIds.push(body.message_id);
      }

      const syncRes = await sync(fixtures);
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as {
        messages: Array<{ id: string; quote_message_id: string | null }>;
      };
      for (const id of postedIds) {
        const msg = syncJson.messages.find((m) => m.id === id);
        expect(msg, id).toBeDefined();
        expect(msg?.quote_message_id, id).toBe(null);
      }
    },
    testTimeout,
  );
});
