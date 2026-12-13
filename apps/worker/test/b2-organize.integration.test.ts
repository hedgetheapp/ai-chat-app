import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import * as members from "../src/settings/members";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const initialTime = "2026-05-01T15:30:00.000Z"; // JST: 2026-05-02 00:30:00
const initialTimeMs = Date.parse(initialTime);
const hookTimeout = 120_000;
const testTimeout = 60_000;

let idSeq = 0;
function fixtureId(ts = initialTimeMs): string {
  idSeq += 1;
  return members.newId(ts + idSeq);
}

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

async function signInOwner(harness: Harness): Promise<{ cookie: string; appUserId: string }> {
  const email = "b2-organize-owner@example.com";
  const password = "owner-test-password-1234";
  const auth = createAuth(harness.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
  const appUserId = fixtureId();

  await harness.appDb
    .prepare(
      `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, 'Owner', ?, ?)`,
    )
    .bind(appUserId, user.id, initialTime, initialTime)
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
  return { cookie: session.split(";", 1).join(""), appUserId };
}

type FixtureBundle = {
  providerId: string;
  memberId: string;
  delegateMemberId: string;
  projectId: string | null;
  conversationId: string;
};

async function seedFixtures(
  db: D1Database,
  options: { withProject?: boolean } = {},
): Promise<FixtureBundle> {
  const providerId = fixtureId();
  const memberId = fixtureId();
  const delegateMemberId = fixtureId();
  const projectId = options.withProject ? fixtureId() : null;
  const conversationId = fixtureId();

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, is_enabled,
           supports_model_selection, supports_effort_selection, supports_custom_prompt,
           created_at, updated_at
         ) VALUES (?, ?, 'Codex', 'codex_exec', 1, 1, 1, 1, ?, ?)`,
      )
      .bind(providerId, `prov-${providerId}`, initialTime, initialTime),
    db
      .prepare(
        `INSERT INTO ai_provider_models (
           id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled
         ) VALUES (?, ?, 'model-a', 'Model A', '["low","high"]', 1, 1)`,
      )
      .bind(fixtureId(), providerId),
    db
      .prepare(
        `INSERT INTO ai_members (
           id, name, provider_id, default_model, default_effort, default_custom_prompt,
           created_at, updated_at
         ) VALUES (?, 'Organizer', ?, 'model-a', 'high', 'Organize prompt', ?, ?)`,
      )
      .bind(memberId, providerId, initialTime, initialTime),
    db
      .prepare(
        `INSERT INTO ai_members (
           id, name, provider_id, default_model, default_effort, default_custom_prompt,
           created_at, updated_at
         ) VALUES (?, 'Delegate', ?, 'model-a', 'high', 'Delegate prompt', ?, ?)`,
      )
      .bind(delegateMemberId, providerId, initialTime, initialTime),
  ];

  if (projectId !== null) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO projects (id, name, status, created_at, updated_at)
           VALUES (?, 'Project Alpha', 'active', ?, ?)`,
        )
        .bind(projectId, initialTime, initialTime),
      db
        .prepare(
          `INSERT INTO project_members (
             id, project_id, member_id, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, 1, ?, ?)`,
        )
        .bind(fixtureId(), projectId, memberId, initialTime, initialTime),
      db
        .prepare(
          `INSERT INTO project_members (
             id, project_id, member_id, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, 1, ?, ?)`,
        )
        .bind(fixtureId(), projectId, delegateMemberId, initialTime, initialTime),
    );
  }

  stmts.push(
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

  await db.batch(stmts);
  return { providerId, memberId, delegateMemberId, projectId, conversationId };
}

async function insertUserTask(
  db: D1Database,
  params: {
    title: string;
    scheduledDate: string;
    sortOrder: number;
    projectId?: string | null;
    revision?: number;
  },
): Promise<string> {
  const id = fixtureId();
  await db
    .prepare(
      `INSERT INTO tasks (
         id, owner_type, owner_member_id, project_id, title, description_md,
         scheduled_date, sort_order, status, source_type, revision, created_at, updated_at
       ) VALUES (?, 'user', NULL, ?, ?, '', ?, ?, 'todo', 'user_manual', ?, ?, ?)`,
    )
    .bind(
      id,
      params.projectId ?? null,
      params.title,
      params.scheduledDate,
      params.sortOrder,
      params.revision ?? 1,
      initialTime,
      initialTime,
    )
    .run();
  return id;
}

async function insertDocument(
  db: D1Database,
  params: { title: string; projectId?: string | null; docStatus?: string },
): Promise<string> {
  const id = fixtureId();
  await db
    .prepare(
      `INSERT INTO documents (
         id, project_id, doc_kind, title, content_md, author_type,
         doc_status, is_pinned_context, revision, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'body', 'user', ?, 0, 1, ?, ?)`,
    )
    .bind(
      id,
      params.projectId ?? null,
      params.projectId ? "project_note" : "standalone",
      params.title,
      params.docStatus ?? "draft",
      initialTime,
      initialTime,
    )
    .run();
  return id;
}

describe("B2 task organization & conditional approval apply integration", () => {
  let harness: Harness;
  let cookie: string;
  let currentNowMs = initialTimeMs;
  let app: ReturnType<typeof createApp>;

  function userRequest(path: string, body: unknown) {
    return app.fetch(
      new Request(`${PUBLIC_ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: PUBLIC_ORIGIN,
          Cookie: cookie,
        },
        body: JSON.stringify(body),
      }),
      harness.env,
    );
  }

  function runnerRequest(path: string, body: unknown) {
    return app.fetch(
      new Request(`${PUBLIC_ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${RUNNER_AUTH_TOKEN}`,
        },
        body: JSON.stringify(body),
      }),
      harness.env,
    );
  }

  async function completeJob(params: {
    jobId: string;
    leaseToken: string;
    generation: number;
    contentMd?: string;
    structuredActions?: unknown;
  }) {
    const contentMd = params.contentMd ?? "整理しました";
    const sessionOutcome = {
      mode: "fresh_initial",
      provider_session_id: null,
      discard_session_id: null,
      actual_model: "model-a",
      actual_effort: "high",
      observed_model: null,
      usage: null,
    };
    const hashInput: Record<string, unknown> = {
      content_md: contentMd,
      runtime_env_id: null,
      session_outcome: sessionOutcome,
    };
    if (params.structuredActions !== undefined && params.structuredActions !== null) {
      hashInput.structured_actions = params.structuredActions;
    }
    const payloadHash = await defaultWebCryptoSha256Hex(JSON.stringify(hashInput));
    const payload: Record<string, unknown> = { content_md: contentMd };
    if (params.structuredActions !== undefined) {
      payload.structured_actions = params.structuredActions;
    }

    return runnerRequest(`/api/v1/runner/jobs/${params.jobId}/complete`, {
      lease_token: params.leaseToken,
      attempt_generation: params.generation,
      result_id: `${params.jobId}:${params.generation}`,
      payload_hash: payloadHash,
      payload,
      session_outcome: sessionOutcome,
      runtime_env_id: null,
    });
  }

  async function runOrganizeRoundTrip(
    fixtures: FixtureBundle,
    options: {
      targetDate?: string;
      structuredActions: unknown;
      contentMd?: string;
    },
  ): Promise<{
    messageId: string;
    jobId: string;
    proposalMessageId: string;
    claimBody: Record<string, unknown>;
  }> {
    const messageId = fixtureId(currentNowMs);
    const acceptBody: Record<string, unknown> = {
      message_id: messageId,
      content_md: "タスクを整理して",
      job_type: "task_organize",
      recipients: [{ member_id: fixtures.memberId }],
    };
    if (options.targetDate !== undefined) {
      acceptBody.target_date = options.targetDate;
    }
    const acceptRes = await userRequest(
      `/api/v1/conversations/${fixtures.conversationId}/messages`,
      acceptBody,
    );
    expect(acceptRes.status).toBe(200);
    const accepted = (await acceptRes.json()) as { job_ids: string[] };
    const jobId = must(accepted.job_ids[0], "job_id");

    const claimRes = await runnerRequest("/api/v1/runner/jobs/claim", {
      runner_id: "runner-1",
      eligible_provider_ids: [fixtures.providerId],
    });
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as {
      job: { id: string };
      lease_token: string;
      attempt_generation: number;
      organize_context: unknown;
    };
    expect(claimBody.job.id).toBe(jobId);

    const completeRes = await completeJob({
      jobId,
      leaseToken: claimBody.lease_token,
      generation: claimBody.attempt_generation,
      contentMd: options.contentMd ?? "整理案です",
      structuredActions: options.structuredActions,
    });
    expect(completeRes.status).toBe(200);

    const jobRow = await harness.appDb
      .prepare("SELECT result_message_id FROM ai_jobs WHERE id = ?")
      .bind(jobId)
      .first<{ result_message_id: string }>();
    const proposalMessageId = must(jobRow?.result_message_id, "result_message_id");

    return {
      messageId,
      jobId,
      proposalMessageId,
      claimBody,
    };
  }

  beforeAll(async () => {
    harness = await createHarness();
    const signedIn = await signInOwner(harness);
    cookie = signedIn.cookie;
    app = createApp({ now: () => currentNowMs });
  }, hookTimeout);

  afterAll(async () => {
    await harness.dispose();
  }, hookTimeout);

  test(
    "受付〜claimスナップショット〜提案保存の通し（Asia/Tokyo 日付境界・AI申告値の上書き・無断挿入禁止・再送非再解決）",
    async () => {
      // UTC 2026-05-01T15:30:00Z = JST 2026-05-02 00:30:00
      currentNowMs = Date.parse("2026-05-01T15:30:00.000Z");
      const fixtures = await seedFixtures(harness.appDb);
      const task1 = await insertUserTask(harness.appDb, {
        title: "既存タスク1",
        scheduledDate: "2026-05-02",
        sortOrder: 1,
        revision: 3,
      });

      // chat_reply に target_date を渡すと 400
      const badChatRes = await userRequest(
        `/api/v1/conversations/${fixtures.conversationId}/messages`,
        {
          message_id: fixtureId(),
          content_md: "こんにちは",
          job_type: "chat_reply",
          target_date: "2026-05-02",
          recipients: [{ member_id: fixtures.memberId }],
        },
      );
      expect(badChatRes.status).toBe(400);

      // 不正な target_date 形式は 400
      const badDateRes = await userRequest(
        `/api/v1/conversations/${fixtures.conversationId}/messages`,
        {
          message_id: fixtureId(),
          content_md: "整理して",
          job_type: "task_organize",
          target_date: "2026-02-30",
          recipients: [{ member_id: fixtures.memberId }],
        },
      );
      expect(badDateRes.status).toBe(400);

      // target_date 省略で受付 -> JST の 2026-05-02 に解決される
      const msgId = fixtureId();
      const reqBody = {
        message_id: msgId,
        content_md: "今日のタスクを整理して",
        job_type: "task_organize",
        recipients: [{ member_id: fixtures.memberId }],
      };
      const acceptRes = await userRequest(
        `/api/v1/conversations/${fixtures.conversationId}/messages`,
        reqBody,
      );
      expect(acceptRes.status).toBe(200);
      const accepted = (await acceptRes.json()) as { job_ids: string[]; message_id: string };
      const jobId = must(accepted.job_ids[0], "job_id");

      const originMsg = await harness.appDb
        .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
        .bind(msgId)
        .first<{ structured_actions_json: string }>();
      expect(JSON.parse(must(originMsg, "originMsg").structured_actions_json)).toEqual({
        kind: "task_organize_request",
        target_date: "2026-05-02",
      });

      // 翌日（JST 2026-05-03）に同じ message_id を target_date 省略で再送しても保存応答を返し再解決しない
      currentNowMs = Date.parse("2026-05-02T16:00:00.000Z");
      const replayRes = await userRequest(
        `/api/v1/conversations/${fixtures.conversationId}/messages`,
        reqBody,
      );
      expect(replayRes.status).toBe(200);
      expect(await replayRes.json()).toEqual(accepted);

      // 異なる明示 target_date での再送は 409 fingerprint_mismatch
      const mismatchRes = await userRequest(
        `/api/v1/conversations/${fixtures.conversationId}/messages`,
        { ...reqBody, target_date: "2026-05-03" },
      );
      expect(mismatchRes.status).toBe(409);
      expect(await mismatchRes.json()).toEqual({ error: "fingerprint_mismatch" });

      // claim で organize_context とスナップショットが記録される
      const claimRes = await runnerRequest("/api/v1/runner/jobs/claim", {
        runner_id: "runner-1",
        eligible_provider_ids: [fixtures.providerId],
      });
      expect(claimRes.status).toBe(200);
      const claimed = (await claimRes.json()) as {
        job: { id: string };
        lease_token: string;
        attempt_generation: number;
        organize_context: {
          target_date: string;
          base_list_version: number;
          tasks: Array<{ id: string; title: string; revision: number }>;
        };
      };
      expect(claimed.job.id).toBe(jobId);
      expect(claimed.organize_context.target_date).toBe("2026-05-02");
      expect(claimed.organize_context.base_list_version).toBe(0);
      expect(claimed.organize_context.tasks).toHaveLength(1);
      expect(claimed.organize_context.tasks[0]?.id).toBe(task1);
      expect(claimed.organize_context.tasks[0]?.revision).toBe(3);

      // 起源メッセージにスナップショットがマージ保存されている
      const originAfterClaim = await harness.appDb
        .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
        .bind(msgId)
        .first<{ structured_actions_json: string }>();
      expect(
        JSON.parse(must(originAfterClaim, "originAfterClaim").structured_actions_json),
      ).toEqual({
        kind: "task_organize_request",
        target_date: "2026-05-02",
        snapshot: {
          base_list_version: 0,
          tasks: [{ id: task1, revision: 3 }],
        },
      });

      // complete：AI が異なる target_date・base_list_version・expected_revision を申告してもサーバー値に置換される
      const completeRes = await completeJob({
        jobId,
        leaseToken: claimed.lease_token,
        generation: claimed.attempt_generation,
        structuredActions: {
          target_date: "2099-12-31",
          base_list_version: 999,
          add_user_tasks: [{ item_key: "add-1", title: "新規タスク" }],
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [{ item_key: "add-1" }, { task_id: task1, expected_revision: 999 }],
            },
          ],
        },
      });
      expect(completeRes.status).toBe(200);

      const jobRow = await harness.appDb
        .prepare("SELECT result_message_id FROM ai_jobs WHERE id = ?")
        .bind(jobId)
        .first<{ result_message_id: string }>();
      const proposalMsg = await harness.appDb
        .prepare("SELECT structured_actions_json FROM messages WHERE id = ?")
        .bind(must(jobRow, "jobRow").result_message_id)
        .first<{ structured_actions_json: string }>();
      expect(JSON.parse(must(proposalMsg, "proposalMsg").structured_actions_json)).toEqual({
        target_date: "2026-05-02",
        base_list_version: 0,
        add_user_tasks: [{ item_key: "add-1", title: "新規タスク" }],
        reorder_user_tasks: [
          {
            item_key: "re-1",
            ordered_tasks: [{ item_key: "add-1" }, { task_id: task1, expected_revision: 3 }],
          },
        ],
        delegate_ai_tasks: [],
        link_documents: [],
      });

      // 無断挿入の禁止：提案保存だけでは tasks テーブルに新規タスクが追加されない
      const { results: tasksAfterProposal } = await harness.appDb
        .prepare("SELECT id FROM tasks WHERE owner_type = 'user' AND scheduled_date = '2026-05-02'")
        .all<{ id: string }>();
      expect(tasksAfterProposal.map((t) => t.id)).toEqual([task1]);
    },
    testTimeout,
  );

  test(
    "応答4配列の検証：item_key重複・スナップショット外タスク参照・reorderの委任仮キー参照は complete が400で拒否されジョブが完了しない",
    async () => {
      currentNowMs = Date.parse("2026-05-10T03:00:00.000Z");
      const fixtures = await seedFixtures(harness.appDb);
      const task1 = await insertUserTask(harness.appDb, {
        title: "検証用タスク",
        scheduledDate: "2026-05-10",
        sortOrder: 1,
      });

      const acceptRes = await userRequest(
        `/api/v1/conversations/${fixtures.conversationId}/messages`,
        {
          message_id: fixtureId(),
          content_md: "整理して",
          job_type: "task_organize",
          target_date: "2026-05-10",
          recipients: [{ member_id: fixtures.memberId }],
        },
      );
      expect(acceptRes.status).toBe(200);
      const { job_ids } = (await acceptRes.json()) as { job_ids: string[] };
      const jobId = must(job_ids[0], "job_id");

      const claimRes = await runnerRequest("/api/v1/runner/jobs/claim", {
        runner_id: "runner-1",
        eligible_provider_ids: [fixtures.providerId],
      });
      expect(claimRes.status).toBe(200);
      const claimed = (await claimRes.json()) as {
        lease_token: string;
        attempt_generation: number;
      };

      const invalidPayloads: unknown[] = [
        // 1. item_key 重複
        {
          add_user_tasks: [
            { item_key: "dup-1", title: "A" },
            { item_key: "dup-1", title: "B" },
          ],
        },
        // 2. スナップショットに無いタスクへの参照
        {
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [{ task_id: "nonexistent-task-id", expected_revision: 1 }],
            },
          ],
        },
        // 3. reorder の ordered_tasks が委任仮キーを参照
        {
          delegate_ai_tasks: [
            { item_key: "del-1", title: "委任", owner_member_id: fixtures.delegateMemberId },
          ],
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [{ task_id: task1, expected_revision: 1 }, { item_key: "del-1" }],
            },
          ],
        },
        // 4. 配列以外の型
        {
          add_user_tasks: "not-an-array",
        },
      ];

      for (const badStructured of invalidPayloads) {
        const res = await completeJob({
          jobId,
          leaseToken: claimed.lease_token,
          generation: claimed.attempt_generation,
          structuredActions: badStructured,
        });
        expect(res.status).toBe(400);
      }

      // ジョブは完了せず running のまま
      const jobRow = await harness.appDb
        .prepare("SELECT status, result_message_id FROM ai_jobs WHERE id = ?")
        .bind(jobId)
        .first<{ status: string; result_message_id: string | null }>();
      expect(jobRow?.status).toBe("running");
      expect(jobRow?.result_message_id).toBeNull();
    },
    testTimeout,
  );

  test(
    "代表シナリオ（B12 T-01）：追加成功＋並び替え競合＋追加したタスクへのリンク成功が1回の反映で同時に成立し、一覧版が1回だけ進む",
    async () => {
      currentNowMs = Date.parse("2026-05-11T03:00:00.000Z");
      const fixtures = await seedFixtures(harness.appDb);
      const targetDate = "2026-05-11";
      const existingTask = await insertUserTask(harness.appDb, {
        title: "既存タスク",
        scheduledDate: targetDate,
        sortOrder: 1,
      });
      const docId = await insertDocument(harness.appDb, { title: "関連ノート" });

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [{ item_key: "add-1", title: "追加タスク" }],
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [
                { item_key: "add-1" },
                { task_id: existingTask, expected_revision: 1 },
              ],
            },
          ],
          link_documents: [{ item_key: "link-1", task: { item_key: "add-1" }, document_id: docId }],
        },
      });

      // 対象日の版を 0 -> 1 に進めて並び替え競合を発生させる
      await harness.appDb
        .prepare(
          `INSERT INTO task_list_versions (owner_type, scheduled_date, version)
           VALUES ('user', ?, 1)`,
        )
        .bind(targetDate)
        .run();

      const operationId = fixtureId();
      const applyRes = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: proposalMessageId,
        expected_list_version: 0,
        operation_id: operationId,
        selection: { mode: "all" },
        approval_basis: { kind: "card" },
      });
      expect(applyRes.status).toBe(200);
      const body = (await applyRes.json()) as {
        proposal_id: string;
        operation_id: string;
        target_date: string;
        list_version: number;
        results: Array<{
          item_key: string;
          status: string;
          task_id?: string;
          document_id?: string;
          reason?: string;
        }>;
      };

      expect(body.proposal_id).toBe(proposalMessageId);
      expect(body.operation_id).toBe(operationId);
      expect(body.target_date).toBe(targetDate);
      // 版 1 -> 2 に1回だけ進む（追加とリンクの両方が成功しても1コミット1加算）
      expect(body.list_version).toBe(2);

      const addResult = body.results.find((r) => r.item_key === "add-1");
      const reorderResult = body.results.find((r) => r.item_key === "re-1");
      const linkResult = body.results.find((r) => r.item_key === "link-1");

      const addedTaskId = must(addResult?.task_id, "addResult.task_id");
      expect(addResult?.status).toBe("applied");
      expect(reorderResult?.status).toBe("conflict");
      expect(reorderResult?.reason).toBe("list_version_changed");
      expect(linkResult?.status).toBe("applied");
      expect(linkResult?.task_id).toBe(addedTaskId);
      expect(linkResult?.document_id).toBe(docId);

      // DB を読み戻して確認
      const versionRow = await harness.appDb
        .prepare(
          "SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ version: number }>();
      expect(versionRow?.version).toBe(2);

      const addedTaskRow = await harness.appDb
        .prepare("SELECT source_type, sort_order, revision FROM tasks WHERE id = ?")
        .bind(addedTaskId)
        .first<{ source_type: string; sort_order: number; revision: number }>();
      expect(addedTaskRow?.source_type).toBe("ai_organized_approved");
      expect(addedTaskRow?.sort_order).toBe(2); // 末尾に追加
      expect(addedTaskRow?.revision).toBe(2); // 作成(1) + リンク付与(+1)

      const linkRow = await harness.appDb
        .prepare(
          "SELECT task_id, document_id FROM task_document_links WHERE task_id = ? AND document_id = ?",
        )
        .bind(addedTaskId, docId)
        .first<{ task_id: string; document_id: string }>();
      expect(linkRow).toEqual({ task_id: addedTaskId, document_id: docId });
    },
    testTimeout,
  );

  test(
    "並び替えの正常系：版が一致し全件カバーする場合は 1..N で再採番され、sort_order が変わった行だけ revision が進む",
    async () => {
      currentNowMs = Date.parse("2026-05-12T03:00:00.000Z");
      const fixtures = await seedFixtures(harness.appDb);
      const targetDate = "2026-05-12";
      const t1 = await insertUserTask(harness.appDb, {
        title: "タスク1",
        scheduledDate: targetDate,
        sortOrder: 1,
      });
      const t2 = await insertUserTask(harness.appDb, {
        title: "タスク2",
        scheduledDate: targetDate,
        sortOrder: 2,
      });

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [{ item_key: "add-1", title: "割り込みタスク" }],
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [
                { item_key: "add-1" },
                { task_id: t2, expected_revision: 1 },
                { task_id: t1, expected_revision: 1 },
              ],
            },
          ],
        },
      });

      const applyRes = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: proposalMessageId,
        expected_list_version: 0,
        operation_id: fixtureId(),
        selection: { mode: "all" },
        approval_basis: { kind: "card" },
      });
      expect(applyRes.status).toBe(200);
      const body = (await applyRes.json()) as {
        list_version: number;
        results: Array<{ item_key: string; status: string; task_id?: string }>;
      };
      expect(body.list_version).toBe(1);
      expect(body.results.find((r) => r.item_key === "re-1")?.status).toBe("applied");
      const addedId = must(body.results.find((r) => r.item_key === "add-1")?.task_id, "addedId");

      const { results: rows } = await harness.appDb
        .prepare(
          `SELECT id, sort_order, revision FROM tasks
           WHERE owner_type = 'user' AND scheduled_date = ?
           ORDER BY sort_order ASC, id ASC`,
        )
        .bind(targetDate)
        .all<{ id: string; sort_order: number; revision: number }>();

      expect(rows).toEqual([
        { id: addedId, sort_order: 1, revision: 2 }, // 末尾(3)->1 に変わったので revision 2
        { id: t2, sort_order: 2, revision: 1 }, // 2->2 で変わらないので revision 1 のまま
        { id: t1, sort_order: 3, revision: 2 }, // 1->3 に変わったので revision 2
      ]);
    },
    testTimeout,
  );

  test(
    "委任（B12 T-03）と状態連動：正常委任・利用不可時の原子ロールバック・claim/complete/cancel/fail の状態連動",
    async () => {
      currentNowMs = Date.parse("2026-05-13T03:00:00.000Z");
      const fixtures = await seedFixtures(harness.appDb, { withProject: true });
      const targetDate = "2026-05-13";

      // アーカイブ済みメンバーを追加
      const archivedMemberId = fixtureId();
      await harness.appDb
        .prepare(
          `INSERT INTO ai_members (
             id, name, provider_id, default_model, default_effort, is_archived, created_at, updated_at
           ) VALUES (?, 'Archived', ?, 'model-a', 'high', 1, ?, ?)`,
        )
        .bind(archivedMemberId, fixtures.providerId, initialTime, initialTime)
        .run();

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          delegate_ai_tasks: [
            {
              item_key: "del-ok-complete",
              title: "完了させる委任タスク",
              description_md: "詳細説明",
              owner_member_id: fixtures.delegateMemberId,
            },
            {
              item_key: "del-ok-cancel",
              title: "キャンセルする委任タスク",
              owner_member_id: fixtures.delegateMemberId,
            },
            {
              item_key: "del-ok-fail",
              title: "最終失敗する委任タスク",
              owner_member_id: fixtures.delegateMemberId,
            },
            {
              item_key: "del-ng-archived",
              title: "利用不可メンバーへの委任",
              owner_member_id: archivedMemberId,
            },
          ],
        },
      });

      const applyRes = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: proposalMessageId,
        expected_list_version: 0,
        operation_id: fixtureId(),
        selection: { mode: "all" },
        approval_basis: { kind: "card" },
      });
      expect(applyRes.status).toBe(200);
      const body = (await applyRes.json()) as {
        results: Array<{
          item_key: string;
          status: string;
          task_id?: string;
          job_id?: string;
          reason?: string;
        }>;
      };

      const rComplete = must(
        body.results.find((r) => r.item_key === "del-ok-complete"),
        "rComplete",
      );
      const rCancel = must(
        body.results.find((r) => r.item_key === "del-ok-cancel"),
        "rCancel",
      );
      const rFail = must(
        body.results.find((r) => r.item_key === "del-ok-fail"),
        "rFail",
      );
      const rNg = must(
        body.results.find((r) => r.item_key === "del-ng-archived"),
        "rNg",
      );

      expect(rComplete.status).toBe("applied");
      expect(rComplete.task_id).toBeTruthy();
      expect(rComplete.job_id).toBeTruthy();
      expect(rCancel.status).toBe("applied");
      expect(rFail.status).toBe("applied");
      expect(rNg.status).toBe("conflict");
      expect(rNg.reason).toBe("member_not_available");

      // 利用不可メンバー分はタスクもジョブも片側だけ残っていない
      const ngTasks = await harness.appDb
        .prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE owner_member_id = ?")
        .bind(archivedMemberId)
        .first<{ cnt: number }>();
      const ngJobs = await harness.appDb
        .prepare("SELECT COUNT(*) AS cnt FROM ai_jobs WHERE target_member_id = ?")
        .bind(archivedMemberId)
        .first<{ cnt: number }>();
      expect(ngTasks?.cnt).toBe(0);
      expect(ngJobs?.cnt).toBe(0);

      // 委任タスクとジョブの結びつき・プロジェクト既定解決を確認
      const delTaskRow = await harness.appDb
        .prepare(
          `SELECT owner_type, owner_member_id, project_id, source_type, status, linked_job_id, scheduled_date
           FROM tasks WHERE id = ?`,
        )
        .bind(rComplete.task_id)
        .first<{
          owner_type: string;
          owner_member_id: string;
          project_id: string | null;
          source_type: string;
          status: string;
          linked_job_id: string;
          scheduled_date: string;
        }>();
      expect(delTaskRow).toEqual({
        owner_type: "ai_member",
        owner_member_id: fixtures.delegateMemberId,
        project_id: fixtures.projectId,
        source_type: "ai_delegated",
        status: "todo",
        linked_job_id: rComplete.job_id,
        scheduled_date: targetDate,
      });

      // 状態連動 1: del-ok-complete を claim -> in_progress -> complete -> done
      const claim1 = await runnerRequest("/api/v1/runner/jobs/claim", {
        runner_id: "runner-1",
        eligible_provider_ids: [fixtures.providerId],
      });
      expect(claim1.status).toBe(200);
      const claimed1 = (await claim1.json()) as {
        job: { id: string };
        lease_token: string;
        attempt_generation: number;
      };
      expect(claimed1.job.id).toBe(rComplete.job_id);

      const statusAfterClaim = await harness.appDb
        .prepare("SELECT status FROM tasks WHERE id = ?")
        .bind(rComplete.task_id)
        .first<{ status: string }>();
      expect(statusAfterClaim?.status).toBe("in_progress");

      const comp1 = await completeJob({
        jobId: claimed1.job.id,
        leaseToken: claimed1.lease_token,
        generation: claimed1.attempt_generation,
        contentMd: "委任タスク完了",
      });
      expect(comp1.status).toBe(200);

      const statusAfterComplete = await harness.appDb
        .prepare("SELECT status FROM tasks WHERE id = ?")
        .bind(rComplete.task_id)
        .first<{ status: string }>();
      expect(statusAfterComplete?.status).toBe("done");

      // 状態連動 2: del-ok-cancel を手動キャンセル（queued -> cancelled）-> tasks.status = cancelled
      const cancelRes = await userRequest(`/api/v1/jobs/${rCancel.job_id}/cancel`, {});
      expect(cancelRes.status).toBe(200);
      const statusAfterCancel = await harness.appDb
        .prepare("SELECT status FROM tasks WHERE id = ?")
        .bind(rCancel.task_id)
        .first<{ status: string }>();
      expect(statusAfterCancel?.status).toBe("cancelled");

      // 状態連動 3: del-ok-fail を claim -> 恒久エラーで最終失敗 -> tasks.status は in_progress のまま変わらない
      const claim3 = await runnerRequest("/api/v1/runner/jobs/claim", {
        runner_id: "runner-1",
        eligible_provider_ids: [fixtures.providerId],
      });
      expect(claim3.status).toBe(200);
      const claimed3 = (await claim3.json()) as {
        job: { id: string };
        lease_token: string;
        attempt_generation: number;
      };
      expect(claimed3.job.id).toBe(rFail.job_id);

      const failRes = await runnerRequest(`/api/v1/runner/jobs/${claimed3.job.id}/fail`, {
        lease_token: claimed3.lease_token,
        attempt_generation: claimed3.attempt_generation,
        error_code: "PROVIDER_CONFIG_INVALID",
        error_message: "permanent failure",
      });
      expect(failRes.status).toBe(200);

      const statusAfterFail = await harness.appDb
        .prepare("SELECT status FROM tasks WHERE id = ?")
        .bind(rFail.task_id)
        .first<{ status: string }>();
      expect(statusAfterFail?.status).toBe("in_progress");
    },
    testTimeout,
  );

  test(
    "冪等・already_applied・D-5b 監査記録（再送非重複・指示経路の承認根拠検証）・上限超過（41件）",
    async () => {
      currentNowMs = Date.parse("2026-05-14T03:00:00.000Z");
      const fixtures = await seedFixtures(harness.appDb);
      const targetDate = "2026-05-14";

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [{ item_key: "add-1", title: "冪等テストタスク" }],
        },
      });

      // 承認根拠（instruction）：提案メッセージより後の本人発言を作成
      const approvalMsgId = fixtureId();
      await harness.appDb
        .prepare(
          `INSERT INTO messages (
             id, conversation_id, project_id, server_seq, turn_seq,
             sender_type, content_md, delivery_status, created_at, updated_at
           ) VALUES (?, ?, NULL, 999, 999, 'user', 'これで反映して', 'accepted', ?, ?)`,
        )
        .bind(
          approvalMsgId,
          fixtures.conversationId,
          "2026-05-14T03:05:00.000Z",
          "2026-05-14T03:05:00.000Z",
        )
        .run();

      // 不正な承認根拠（提案メッセージ自身＝AI発言を指定）は 409 approval_basis_invalid
      const badApprovalRes = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: proposalMessageId,
        expected_list_version: 0,
        operation_id: fixtureId(),
        selection: { mode: "all" },
        approval_basis: { kind: "instruction", approval_message_id: proposalMessageId },
      });
      expect(badApprovalRes.status).toBe(409);
      expect(await badApprovalRes.json()).toEqual({ error: "approval_basis_invalid" });

      // 1回目の反映（instruction 経路）
      const op1 = fixtureId();
      const applyBody = {
        proposal_id: proposalMessageId,
        expected_list_version: 0,
        operation_id: op1,
        selection: { mode: "all" },
        approval_basis: { kind: "instruction", approval_message_id: approvalMsgId },
      };
      const res1 = await userRequest("/api/v1/tasks/apply-organization", applyBody);
      expect(res1.status).toBe(200);
      const json1 = (await res1.json()) as {
        list_version: number;
        results: Array<{ item_key: string; status: string; task_id?: string }>;
      };
      expect(json1.results).toEqual([
        { item_key: "add-1", status: "applied", task_id: expect.any(String) },
      ]);

      // 同一 operation_id の再送：保存応答をそのまま返し、タスクも監査記録も増えない
      const res1Replay = await userRequest("/api/v1/tasks/apply-organization", applyBody);
      expect(res1Replay.status).toBe(200);
      expect(await res1Replay.json()).toEqual(json1);

      const auditsAfterReplay = await harness.appDb
        .prepare(
          `SELECT event_type, target_type, target_id, trace_id, summary_json
           FROM audit_logs WHERE target_id = ?`,
        )
        .bind(proposalMessageId)
        .all<{
          event_type: string;
          target_type: string;
          target_id: string;
          trace_id: string;
          summary_json: string;
        }>();
      expect(auditsAfterReplay.results).toHaveLength(1);
      expect(auditsAfterReplay.results[0]).toMatchObject({
        event_type: "task.organization_applied",
        target_type: "message",
        target_id: proposalMessageId,
        trace_id: approvalMsgId,
      });
      const summary = JSON.parse(
        must(auditsAfterReplay.results[0], "auditRow").summary_json,
      ) as Record<string, unknown>;
      expect(summary.operation_id).toBe(op1);
      expect(summary.approval_basis_kind).toBe("instruction");
      expect(summary.applied_item_keys).toEqual(["add-1"]);
      expect(typeof summary.approved_at).toBe("string");

      // 新しい operation_id で同じ提案を再選択すると already_applied となり重複作成されない
      const op2 = fixtureId();
      const res2 = await userRequest("/api/v1/tasks/apply-organization", {
        ...applyBody,
        operation_id: op2,
      });
      expect(res2.status).toBe(200);
      const json2 = (await res2.json()) as {
        results: Array<{ item_key: string; status: string; task_id?: string }>;
      };
      expect(json2.results).toEqual([
        {
          item_key: "add-1",
          status: "already_applied",
          task_id: must(json1.results[0], "json1.results[0]").task_id,
        },
      ]);

      const taskCount = await harness.appDb
        .prepare(
          "SELECT COUNT(*) AS cnt FROM tasks WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ cnt: number }>();
      expect(taskCount?.cnt).toBe(1);

      // 上限超過テスト：41件の項目を持つ提案に対して一括選択すると 400 apply_limit_exceeded で何も書かない
      const fixturesLimit = await seedFixtures(harness.appDb);
      const limitDate = "2026-05-15";
      const manyItems = Array.from({ length: 41 }, (_, i) => ({
        item_key: `item-${i + 1}`,
        title: `大量タスク ${i + 1}`,
      }));
      const { proposalMessageId: limitProposalId } = await runOrganizeRoundTrip(fixturesLimit, {
        targetDate: limitDate,
        structuredActions: { add_user_tasks: manyItems },
      });

      const limitRes = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: limitProposalId,
        expected_list_version: 0,
        operation_id: fixtureId(),
        selection: { mode: "all" },
        approval_basis: { kind: "card" },
      });
      expect(limitRes.status).toBe(400);
      expect(await limitRes.json()).toMatchObject({ error: "apply_limit_exceeded" });

      const limitTasks = await harness.appDb
        .prepare(
          "SELECT COUNT(*) AS cnt FROM tasks WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(limitDate)
        .first<{ cnt: number }>();
      expect(limitTasks?.cnt).toBe(0);
    },
    testTimeout,
  );
});
