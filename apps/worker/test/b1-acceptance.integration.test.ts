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

// U-23 必須2の回帰用：1つのプロジェクトと会話を共有し、配属済みメンバーを count 人作る。
async function seedProjectMembers(db: D1Database, count: number) {
  const projectId = fixtureId();
  const conversationId = fixtureId();
  const memberIds: string[] = [];
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO projects (id, name, status, created_at, updated_at)
         VALUES (?, 'Project', 'active', ?, ?)`,
      )
      .bind(projectId, initialTime, initialTime),
    db
      .prepare(
        `INSERT INTO conversations (id, scope_type, project_id, created_at, updated_at)
         VALUES (?, 'project_stream', ?, ?, ?)`,
      )
      .bind(conversationId, projectId, initialTime, initialTime),
  ];
  for (let i = 0; i < count; i++) {
    const providerId = fixtureId();
    const memberId = fixtureId();
    memberIds.push(memberId);
    statements.push(
      db
        .prepare(
          `INSERT INTO ai_providers (
             id, provider_key, display_name, adapter_type, is_enabled, supports_model_selection,
             supports_effort_selection, supports_custom_prompt, created_at, updated_at
           ) VALUES (?, ?, 'Codex', 'codex_exec', 1, 1, 1, 1, ?, ?)`,
        )
        .bind(providerId, `test-${providerId}`, initialTime, initialTime),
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
          `INSERT INTO project_members (
             id, project_id, member_id, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, 1, ?, ?)`,
        )
        .bind(fixtureId(), projectId, memberId, initialTime, initialTime),
    );
  }
  await db.batch(statements);
  return { projectId, conversationId, memberIds };
}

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
    "U-34: quote_message_id を保存し、単一行取得で返却する。存在しない引用元は拒否する",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const first = messageBody(fixtures);
      const firstResponse = await post(fixtures, first);
      expect(firstResponse.status).toBe(200);

      const quoted = {
        ...messageBody(fixtures),
        quote_message_id: first.message_id,
      };
      const quotedResponse = await post(fixtures, quoted);
      expect(quotedResponse.status).toBe(200);
      const saved = await harness.appDb
        .prepare("SELECT quote_message_id FROM messages WHERE id = ?")
        .bind(quoted.message_id)
        .first<{ quote_message_id: string | null }>();
      expect(saved?.quote_message_id).toBe(first.message_id);

      const fetched = await app.request(
        `${PUBLIC_ORIGIN}/api/v1/conversations/${fixtures.conversationId}/messages/${quoted.message_id}`,
        { headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN } },
        harness.env,
      );
      expect(fetched.status).toBe(200);
      const row = (await fetched.json()) as { quote_message_id?: string | null };
      expect(row.quote_message_id).toBe(first.message_id);

      const bogus = { ...messageBody(fixtures), quote_message_id: fixtureId() };
      const bogusResponse = await post(fixtures, bogus);
      expect(bogusResponse.status).toBe(400);
      const bogusSaved = await harness.appDb
        .prepare("SELECT id FROM messages WHERE id = ?")
        .bind(bogus.message_id)
        .first();
      expect(bogusSaved).toBeNull();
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
    "宛先が 0 件の投稿と、未統合ジョブ種別を拒否する",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const body = messageBody(fixtures);
      const empty = await post(fixtures, { ...body, recipients: [] });
      expect(empty.status).toBe(400);
      expect(await empty.json()).toEqual({
        error: "validation_error",
        details: [{ field: "recipients", reason: "expected_nonempty_array" }],
      });

      const response = await post(fixtures, { ...body, job_type: "council_turn" });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "job_type_not_integrated" });
    },
    testTimeout,
  );

  test(
    "宛先が 2 件の投稿でメッセージ 1 件とジョブ 2 件を保存し、再送時は同じ ACK を返す",
    async () => {
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const second = await seedFixtures(db);
      const body = messageBody(fixtures);
      body.recipients.push({ member_id: second.memberId });

      const original = await post(fixtures, body);
      expect(original.status).toBe(200);
      const ack = (await original.json()) as { job_ids: string[] };
      expect(ack).toMatchObject({
        ack: true,
        message_id: body.message_id,
        server_seq: 1,
        turn_seq: 1,
      });
      expect(ack.job_ids).toHaveLength(2);
      const counts = await db
        .prepare(
          `SELECT
           (SELECT count(*) FROM messages WHERE conversation_id = ?) AS messages,
           (SELECT count(*) FROM ai_jobs WHERE message_id = ?) AS jobs`,
        )
        .bind(fixtures.conversationId, body.message_id)
        .first();
      expect(counts).toEqual({ messages: 1, jobs: 2 });

      for (const [index, recipient] of [fixtures, second].entries()) {
        const jobId = ack.job_ids[index];
        if (!jobId) throw new Error("Missing job ID in ACK");
        expect(await getJob(db, jobId)).toMatchObject({
          message_id: body.message_id,
          turn_group_id: body.message_id,
          turn_seq: 1,
          target_member_id: recipient.memberId,
          provider_id: recipient.providerId,
        });
      }

      const before = await acceptanceState(fixtures);
      const retry = await post(fixtures, body);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual(ack);
      expect(await acceptanceState(fixtures)).toEqual(before);
    },
    testTimeout,
  );

  test(
    "同じ宛先を複数回指定してもジョブを 1 件だけ保存する",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const body = messageBody(fixtures);
      const response = await post(fixtures, {
        ...body,
        recipients: [...body.recipients, ...body.recipients],
      });
      expect(response.status).toBe(200);
      const ack = (await response.json()) as { job_ids: string[] };
      expect(ack.job_ids).toHaveLength(1);
      const count = await harness.appDb
        .prepare("SELECT count(*) AS jobs FROM ai_jobs WHERE message_id = ?")
        .bind(body.message_id)
        .first("jobs");
      expect(count).toBe(1);
    },
    testTimeout,
  );

  test(
    "宛先に存在しないメンバーが含まれる場合は投稿全体を拒否する",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const body = messageBody(fixtures);
      body.recipients.push({ member_id: fixtureId() });
      const before = await acceptanceState(fixtures);
      const response = await post(fixtures, body);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: "member_not_nominatable",
        reason: "member_not_found",
      });
      expect(await acceptanceState(fixtures)).toEqual(before);
    },
    testTimeout,
  );

  test(
    "task_organize で宛先を 2 件指定すると拒否する",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const body = messageBody(fixtures);
      body.recipients.push({ member_id: fixtureId() });
      const response = await post(fixtures, { ...body, job_type: "task_organize" });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "validation_error",
        details: [{ field: "recipients", reason: "multi_recipient_chat_reply_only" }],
      });
    },
    testTimeout,
  );

  test(
    "異なる宛先を 33 件指定すると拒否する",
    async () => {
      const fixtures = await seedFixtures(harness.appDb);
      const response = await post(fixtures, {
        ...messageBody(fixtures),
        recipients: Array.from({ length: 33 }, () => ({ member_id: fixtureId() })),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "validation_error",
        details: [{ field: "recipients", reason: "too_many_recipients" }],
      });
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

  test("宛先 32 件でも D1 バインド上限を超えず受付できる（必須2）", async () => {
    const db = harness.appDb;
    const fixtures = await seedFixtures(db);
    const memberIds = [fixtures.memberId];
    for (let i = 1; i < 32; i++) {
      const extra = await seedFixtures(db);
      memberIds.push(extra.memberId);
    }
    const body = {
      message_id: fixtureId(),
      content_md: "32人への本文",
      recipients: memberIds.map((member_id) => ({ member_id })),
    };
    const response = await post(fixtures, body);
    expect(response.status).toBe(200);
    const ack = (await response.json()) as { job_ids: string[] };
    expect(ack.job_ids).toHaveLength(32);
    // job_ids は宛先順に並ぶ。
    for (const [index, memberId] of memberIds.entries()) {
      const jobId = ack.job_ids[index];
      if (!jobId) throw new Error("Missing job ID in ACK");
      expect(await getJob(db, jobId)).toMatchObject({ target_member_id: memberId });
    }
    const count = await db
      .prepare("SELECT count(*) AS jobs FROM ai_jobs WHERE message_id = ?")
      .bind(body.message_id)
      .first<{ jobs: number }>();
    expect(count?.jobs).toBe(32);
  }, 300_000);

  test("プロジェクト会話で宛先 9 件でも D1 バインド上限を超えず受付できる（必須2）", async () => {
    const db = harness.appDb;
    const seeded = await seedProjectMembers(db, 9);
    const body = {
      message_id: fixtureId(),
      content_md: "プロジェクト9人への本文",
      recipients: seeded.memberIds.map((member_id) => ({ member_id })),
    };
    const response = await post({ conversationId: seeded.conversationId } as Fixtures, body);
    expect(response.status).toBe(200);
    const ack = (await response.json()) as { job_ids: string[] };
    expect(ack.job_ids).toHaveLength(9);
    for (const [index, memberId] of seeded.memberIds.entries()) {
      const jobId = ack.job_ids[index];
      if (!jobId) throw new Error("Missing job ID in ACK");
      expect(await getJob(db, jobId)).toMatchObject({
        target_member_id: memberId,
        project_id: seeded.projectId,
      });
    }
  }, 180_000);

  test(
    "競合再送の後続 batch で片方の宛先設定が変わっても、既存メッセージを根拠にジョブが重複しない（必須1）",
    async () => {
      const db = harness.appDb;
      const first = await seedFixtures(db);
      const second = await seedFixtures(db);
      const body = messageBody(first);
      body.recipients.push({ member_id: second.memberId });
      const original = await post(first, body);
      expect(original.status).toBe(200);

      // 競合再送の再現：後続リクエストは先行確定前に事前検証へ入っていたものとして、
      // 受付記録（operations）だけを取り除き、後続 batch が走る状態を作る。
      // 先行確定済みのメッセージとジョブは残っている。
      await db.prepare("DELETE FROM operations WHERE operation_id = ?").bind(body.message_id).run();
      // 後続 batch の直前に B の設定が変わる。ただし B の初回読み取りだけには
      // 変更前の行を返し、後続リクエストの事前検証は通過した状態を再現する。
      const staleSecond = await members.getMember(db, second.memberId);
      expect(staleSecond?.default_model).toBe("model-a");
      await db
        .prepare("UPDATE ai_members SET default_model = NULL WHERE id = ?")
        .bind(second.memberId)
        .run();
      const originalGetMember = members.getMember;
      let staleUsed = false;
      const getMemberSpy = vi
        .spyOn(members, "getMember")
        .mockImplementation(async (dbArg: D1Database, memberId: string) => {
          if (memberId === second.memberId && !staleUsed) {
            staleUsed = true;
            return staleSecond;
          }
          return originalGetMember(dbArg, memberId);
        });
      try {
        const retry = await post(first, body);
        expect(retry.status).toBe(409);
        expect(await retry.json()).toEqual({ error: "acceptance_conditions_changed" });
      } finally {
        getMemberSpy.mockRestore();
      }
      const counts = await db
        .prepare(
          `SELECT
           (SELECT count(*) FROM messages WHERE id = ?) AS messages,
           (SELECT count(*) FROM ai_jobs WHERE message_id = ?) AS jobs,
           (SELECT count(*) FROM ai_jobs WHERE message_id = ? AND target_member_id = ?) AS jobs_a,
           (SELECT count(*) FROM ai_jobs WHERE message_id = ? AND target_member_id = ?) AS jobs_b`,
        )
        .bind(
          body.message_id,
          body.message_id,
          body.message_id,
          first.memberId,
          body.message_id,
          second.memberId,
        )
        .first();
      expect(counts).toEqual({ messages: 1, jobs: 2, jobs_a: 1, jobs_b: 1 });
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
});
