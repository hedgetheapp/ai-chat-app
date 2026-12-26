import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import { checkMemberAcceptance } from "../src/jobs/acceptance";
import * as jobsShared from "../src/jobs/shared";
import { AUDIT_EVENT_TYPES } from "../src/observability/audit";
import * as members from "../src/settings/members";
import { SERVER_GENERATED_MESSAGE_KINDS } from "../src/tasks/organize-proposal";
import { buildApplyOrganizationWriteBatch } from "../src/tasks/organize-write-batch";
import * as webSyncNotify from "../src/web-sync-notify";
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
  providerKey: string;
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
  const providerKey = `prov-${providerId}`;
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
      .bind(providerId, providerKey, initialTime, initialTime),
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
  return { providerId, providerKey, memberId, delegateMemberId, projectId, conversationId };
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
  let appUserId: string;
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
      eligible_provider_ids: [fixtures.providerKey],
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
    appUserId = signedIn.appUserId;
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
        eligible_provider_ids: [fixtures.providerKey],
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
          tasks: [
            {
              id: task1,
              title: "既存タスク1",
              description_md: "",
              project_id: null,
              status: "todo",
              sort_order: 1,
              revision: 3,
              scheduled_date: "2026-05-02",
            },
          ],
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
          delegate_ai_tasks: [],
          link_documents: [],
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
        eligible_provider_ids: [fixtures.providerKey],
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
          delegate_ai_tasks: [],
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
          delegate_ai_tasks: [],
          link_documents: [],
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
          add_user_tasks: [],
          reorder_user_tasks: [],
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
          link_documents: [],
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
        eligible_provider_ids: [fixtures.providerKey],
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
        eligible_provider_ids: [fixtures.providerKey],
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
          reorder_user_tasks: [],
          delegate_ai_tasks: [],
          link_documents: [],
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
        structuredActions: {
          add_user_tasks: manyItems,
          reorder_user_tasks: [],
          delegate_ai_tasks: [],
          link_documents: [],
        },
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

  test(
    "R-01 & M-01: 同一 operation_id・同一内容の並行反映はタスク1件・一覧版+1・監査1件・応答一致（command_type 不一致は 409）",
    async () => {
      currentNowMs = Date.parse("2026-06-01T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const targetDate = "2026-06-01";

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [{ item_key: "add-1", title: "R-01 タスク" }],
          reorder_user_tasks: [],
          delegate_ai_tasks: [],
          link_documents: [],
        },
      });

      const operationId = fixtureId();
      const fingerprint = await defaultWebCryptoSha256Hex(
        JSON.stringify({
          proposal_id: proposalMessageId,
          expected_list_version: 0,
          selection: { mode: "all" },
          approval_basis: { kind: "card" },
        }),
      );

      // 古いスナップショットから同一 operation_id・同一内容の2バッチを構築
      const taskIdA = fixtureId();
      const taskIdB = fixtureId();
      const batchA = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId,
        fingerprint,
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [
          {
            itemKey: "add-1",
            taskId: taskIdA,
            title: "R-01 タスク",
            descriptionMd: "",
            projectId: null,
            estimatedSec: null,
            scheduledDate: targetDate,
            linkedConversationId: fixtures.conversationId,
          },
        ],
        delegations: [],
        reorder: null,
        links: [],
        plannedOutcomes: [{ seq: 0, item_key: "add-1", planned_status: "applied" }],
      });
      const batchB = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId,
        fingerprint,
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [
          {
            itemKey: "add-1",
            taskId: taskIdB,
            title: "R-01 タスク",
            descriptionMd: "",
            projectId: null,
            estimatedSec: null,
            scheduledDate: targetDate,
            linkedConversationId: fixtures.conversationId,
          },
        ],
        delegations: [],
        reorder: null,
        links: [],
        plannedOutcomes: [{ seq: 0, item_key: "add-1", planned_status: "applied" }],
      });

      // A が先にコミット、B は operations 一意制約で全体ロールバック
      await db.batch(batchA.statements);
      await expect(db.batch(batchB.statements)).rejects.toThrow(
        /UNIQUE constraint failed|SQLITE_CONSTRAINT/i,
      );

      const tasks = await db
        .prepare("SELECT id FROM tasks WHERE owner_type = 'user' AND scheduled_date = ?")
        .bind(targetDate)
        .all<{ id: string }>();
      expect(tasks.results.map((r) => r.id)).toEqual([taskIdA]);

      const ver = await db
        .prepare(
          "SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ version: number }>();
      expect(ver?.version).toBe(1);

      const audits = await db
        .prepare("SELECT summary_json FROM audit_logs WHERE target_id = ?")
        .bind(proposalMessageId)
        .all<{ summary_json: string }>();
      expect(audits.results).toHaveLength(1);
      expect(JSON.parse(must(audits.results[0], "audit").summary_json).applied_item_keys).toEqual([
        "add-1",
      ]);

      // HTTP 再送は勝者の保存応答を返す
      const replayRes = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: proposalMessageId,
        expected_list_version: 0,
        operation_id: operationId,
        selection: { mode: "all" },
        approval_basis: { kind: "card" },
      });
      expect(replayRes.status).toBe(200);
      expect(await replayRes.json()).toEqual({
        proposal_id: proposalMessageId,
        operation_id: operationId,
        target_date: targetDate,
        list_version: 1,
        results: [{ item_key: "add-1", status: "applied", task_id: taskIdA }],
      });

      // M-01: 別 command_type の operations 行が同じ operation_id・同一 fingerprint で存在しても 409
      const otherOpId = fixtureId();
      await db
        .prepare(
          `INSERT INTO operations (
             app_user_id, operation_id, command_type, request_fingerprint, response_json, created_at
           ) VALUES (?, ?, 'other_command', ?, '{}', ?)`,
        )
        .bind(appUserId, otherOpId, fingerprint, nowIso)
        .run();
      const cmdMismatchRes = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: proposalMessageId,
        expected_list_version: 0,
        operation_id: otherOpId,
        selection: { mode: "all" },
        approval_basis: { kind: "card" },
      });
      expect(cmdMismatchRes.status).toBe(409);
      expect(await cmdMismatchRes.json()).toEqual({ error: "fingerprint_mismatch" });
    },
    testTimeout,
  );

  test(
    "R-02: 同一 operation_id・異なる選択の並行反映は敗者がロールバック＋409で変更ゼロ",
    async () => {
      currentNowMs = Date.parse("2026-06-02T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const targetDate = "2026-06-02";

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [
            { item_key: "add-x", title: "タスク X" },
            { item_key: "add-y", title: "タスク Y" },
          ],
          reorder_user_tasks: [],
          delegate_ai_tasks: [],
          link_documents: [],
        },
      });

      const operationId = fixtureId();
      const fpX = await defaultWebCryptoSha256Hex(
        JSON.stringify({
          proposal_id: proposalMessageId,
          expected_list_version: 0,
          selection: { mode: "selected", item_keys: ["add-x"] },
          approval_basis: { kind: "card" },
        }),
      );
      const fpY = await defaultWebCryptoSha256Hex(
        JSON.stringify({
          proposal_id: proposalMessageId,
          expected_list_version: 0,
          selection: { mode: "selected", item_keys: ["add-y"] },
          approval_basis: { kind: "card" },
        }),
      );

      const taskIdX = fixtureId();
      const taskIdY = fixtureId();
      const batchX = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId,
        fingerprint: fpX,
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [
          {
            itemKey: "add-x",
            taskId: taskIdX,
            title: "タスク X",
            descriptionMd: "",
            projectId: null,
            estimatedSec: null,
            scheduledDate: targetDate,
            linkedConversationId: fixtures.conversationId,
          },
        ],
        delegations: [],
        reorder: null,
        links: [],
        plannedOutcomes: [{ seq: 0, item_key: "add-x", planned_status: "applied" }],
      });
      const batchY = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId,
        fingerprint: fpY,
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [
          {
            itemKey: "add-y",
            taskId: taskIdY,
            title: "タスク Y",
            descriptionMd: "",
            projectId: null,
            estimatedSec: null,
            scheduledDate: targetDate,
            linkedConversationId: fixtures.conversationId,
          },
        ],
        delegations: [],
        reorder: null,
        links: [],
        plannedOutcomes: [{ seq: 0, item_key: "add-y", planned_status: "applied" }],
      });

      await db.batch(batchX.statements);
      await expect(db.batch(batchY.statements)).rejects.toThrow(
        /UNIQUE constraint failed|SQLITE_CONSTRAINT/i,
      );

      // 敗者 Y のタスク・反映済み記録・一覧版加算・監査は一切残っていない
      const tasks = await db
        .prepare("SELECT id FROM tasks WHERE owner_type = 'user' AND scheduled_date = ?")
        .bind(targetDate)
        .all<{ id: string }>();
      expect(tasks.results.map((r) => r.id)).toEqual([taskIdX]);

      const applied = await db
        .prepare(
          "SELECT item_key FROM task_organization_applied_items WHERE proposal_message_id = ?",
        )
        .bind(proposalMessageId)
        .all<{ item_key: string }>();
      expect(applied.results.map((r) => r.item_key)).toEqual(["add-x"]);

      const ver = await db
        .prepare(
          "SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ version: number }>();
      expect(ver?.version).toBe(1);

      const audits = await db
        .prepare("SELECT id FROM audit_logs WHERE target_id = ?")
        .bind(proposalMessageId)
        .all<{ id: string }>();
      expect(audits.results).toHaveLength(1);

      // HTTP レベルでも 409 fingerprint_mismatch となり変更ゼロ
      const conflictRes = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: proposalMessageId,
        expected_list_version: 0,
        operation_id: operationId,
        selection: { mode: "selected", item_keys: ["add-y"] },
        approval_basis: { kind: "card" },
      });
      expect(conflictRes.status).toBe(409);
      expect(await conflictRes.json()).toEqual({ error: "fingerprint_mismatch" });
    },
    testTimeout,
  );

  test(
    "R-03: 異なる operation_id・同一追加項目の並行反映は実タスク1件、後続は already_applied で同一 task_id を返す",
    async () => {
      currentNowMs = Date.parse("2026-06-03T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const targetDate = "2026-06-03";

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [{ item_key: "add-1", title: "R-03 タスク" }],
          reorder_user_tasks: [],
          delegate_ai_tasks: [],
          link_documents: [],
        },
      });

      const opA = fixtureId();
      const opB = fixtureId();
      const fp = await defaultWebCryptoSha256Hex(
        JSON.stringify({
          proposal_id: proposalMessageId,
          expected_list_version: 0,
          selection: { mode: "all" },
          approval_basis: { kind: "card" },
        }),
      );
      const taskIdA = fixtureId();
      const taskIdB = fixtureId();

      const batchA = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opA,
        fingerprint: fp,
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [
          {
            itemKey: "add-1",
            taskId: taskIdA,
            title: "R-03 タスク",
            descriptionMd: "",
            projectId: null,
            estimatedSec: null,
            scheduledDate: targetDate,
            linkedConversationId: fixtures.conversationId,
          },
        ],
        delegations: [],
        reorder: null,
        links: [],
        plannedOutcomes: [{ seq: 0, item_key: "add-1", planned_status: "applied" }],
      });
      const batchB = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opB,
        fingerprint: fp,
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [
          {
            itemKey: "add-1",
            taskId: taskIdB,
            title: "R-03 タスク",
            descriptionMd: "",
            projectId: null,
            estimatedSec: null,
            scheduledDate: targetDate,
            linkedConversationId: fixtures.conversationId,
          },
        ],
        delegations: [],
        reorder: null,
        links: [],
        plannedOutcomes: [{ seq: 0, item_key: "add-1", planned_status: "applied" }],
      });

      await db.batch(batchA.statements);
      await db.batch(batchB.statements);

      // 実タスクは T-A のみ1件、一覧版も1のまま
      const tasks = await db
        .prepare("SELECT id FROM tasks WHERE owner_type = 'user' AND scheduled_date = ?")
        .bind(targetDate)
        .all<{ id: string }>();
      expect(tasks.results.map((r) => r.id)).toEqual([taskIdA]);

      const ver = await db
        .prepare(
          "SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ version: number }>();
      expect(ver?.version).toBe(1);

      // 後続 B の保存応答は already_applied で T-A を返す（存在しない T-B ではない）
      const opBRow = await db
        .prepare("SELECT response_json FROM operations WHERE app_user_id = ? AND operation_id = ?")
        .bind(appUserId, opB)
        .first<{ response_json: string }>();
      expect(JSON.parse(must(opBRow, "opBRow").response_json)).toEqual({
        proposal_id: proposalMessageId,
        operation_id: opB,
        target_date: targetDate,
        list_version: 1,
        results: [{ item_key: "add-1", status: "already_applied", task_id: taskIdA }],
      });

      // 後続 B の監査記録の applied_item_keys は空配列
      const auditB = await db
        .prepare(
          `SELECT summary_json FROM audit_logs
           WHERE target_id = ? AND json_extract(summary_json, '$.operation_id') = ?`,
        )
        .bind(proposalMessageId, opB)
        .first<{ summary_json: string }>();
      expect(JSON.parse(must(auditB, "auditB").summary_json).applied_item_keys).toEqual([]);
    },
    testTimeout,
  );

  test(
    "R-04: 計画後に別操作が一覧版を変更した場合、reorder は conflict、独立した追加は成立",
    async () => {
      currentNowMs = Date.parse("2026-06-04T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const targetDate = "2026-06-04";
      const t1 = await insertUserTask(db, { title: "T1", scheduledDate: targetDate, sortOrder: 1 });
      const t2 = await insertUserTask(db, { title: "T2", scheduledDate: targetDate, sortOrder: 2 });

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [{ item_key: "add-1", title: "独立追加" }],
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [
                { task_id: t2, expected_revision: 1 },
                { task_id: t1, expected_revision: 1 },
                { item_key: "add-1" },
              ],
            },
          ],
          delegate_ai_tasks: [],
          link_documents: [],
        },
      });

      const opId = fixtureId();
      const addedTaskId = fixtureId();
      const staleBatch = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opId,
        fingerprint: "fp-r04",
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [
          {
            itemKey: "add-1",
            taskId: addedTaskId,
            title: "独立追加",
            descriptionMd: "",
            projectId: null,
            estimatedSec: null,
            scheduledDate: targetDate,
            linkedConversationId: fixtures.conversationId,
          },
        ],
        delegations: [],
        reorder: {
          itemKey: "re-1",
          scheduledDate: targetDate,
          baseListVersion: 0,
          dependentAddItemKeys: ["add-1"],
          expectedTasks: [
            { taskId: t2, expectedRevision: 1 },
            { taskId: t1, expectedRevision: 1 },
            { taskId: addedTaskId, expectedRevision: 1 },
          ],
          updates: [
            { taskId: t2, newSortOrder: 1 },
            { taskId: t1, newSortOrder: 2 },
          ],
        },
        links: [],
        plannedOutcomes: [
          { seq: 0, item_key: "add-1", planned_status: "applied" },
          { seq: 1, item_key: "re-1", planned_status: "applied" },
        ],
      });

      // 計画後に別操作が一覧版を 0 -> 1 に進める
      await db
        .prepare(
          "INSERT INTO task_list_versions (owner_type, scheduled_date, version) VALUES ('user', ?, 1)",
        )
        .bind(targetDate)
        .run();

      await db.batch(staleBatch.statements);

      // 独立追加は成立、一覧版は 1 -> 2、既存 t1/t2 の順序と revision は不変
      const rows = await db
        .prepare(
          `SELECT id, sort_order, revision FROM tasks
           WHERE owner_type = 'user' AND scheduled_date = ? ORDER BY sort_order ASC, id ASC`,
        )
        .bind(targetDate)
        .all<{ id: string; sort_order: number; revision: number }>();
      expect(rows.results).toEqual([
        { id: t1, sort_order: 1, revision: 1 },
        { id: t2, sort_order: 2, revision: 1 },
        { id: addedTaskId, sort_order: 3, revision: 1 },
      ]);

      const opRow = await db
        .prepare("SELECT response_json FROM operations WHERE app_user_id = ? AND operation_id = ?")
        .bind(appUserId, opId)
        .first<{ response_json: string }>();
      expect(JSON.parse(must(opRow, "opRow").response_json)).toEqual({
        proposal_id: proposalMessageId,
        operation_id: opId,
        target_date: targetDate,
        list_version: 2,
        results: [
          { item_key: "add-1", status: "applied", task_id: addedTaskId },
          { item_key: "re-1", status: "conflict", reason: "write_condition_not_met" },
        ],
      });

      const auditRow = await db
        .prepare("SELECT summary_json FROM audit_logs WHERE target_id = ?")
        .bind(proposalMessageId)
        .first<{ summary_json: string }>();
      expect(JSON.parse(must(auditRow, "auditRow").summary_json).applied_item_keys).toEqual([
        "add-1",
      ]);
    },
    testTimeout,
  );

  test(
    "R-05: 追加の書き込み条件が不成立なら追加行なし・依存リンクなし・依存 reorder の部分更新なし",
    async () => {
      currentNowMs = Date.parse("2026-06-05T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db, { withProject: true });
      const projectId = must(fixtures.projectId, "projectId");
      const targetDate = "2026-06-05";
      const t1 = await insertUserTask(db, { title: "T1", scheduledDate: targetDate, sortOrder: 1 });
      const t2 = await insertUserTask(db, { title: "T2", scheduledDate: targetDate, sortOrder: 2 });
      const docId = await insertDocument(db, { title: "P-Doc", projectId });

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [{ item_key: "add-1", title: "PJ追加", project_id: projectId }],
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [
                { task_id: t2, expected_revision: 1 },
                { item_key: "add-1" },
                { task_id: t1, expected_revision: 1 },
              ],
            },
          ],
          delegate_ai_tasks: [],
          link_documents: [{ item_key: "link-1", task: { item_key: "add-1" }, document_id: docId }],
        },
      });

      const opId = fixtureId();
      const addedTaskId = fixtureId();
      const staleBatch = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opId,
        fingerprint: "fp-r05",
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [
          {
            itemKey: "add-1",
            taskId: addedTaskId,
            title: "PJ追加",
            descriptionMd: "",
            projectId,
            estimatedSec: null,
            scheduledDate: targetDate,
            linkedConversationId: fixtures.conversationId,
          },
        ],
        delegations: [],
        reorder: {
          itemKey: "re-1",
          scheduledDate: targetDate,
          baseListVersion: 0,
          dependentAddItemKeys: ["add-1"],
          expectedTasks: [
            { taskId: t2, expectedRevision: 1 },
            { taskId: addedTaskId, expectedRevision: 1 },
            { taskId: t1, expectedRevision: 1 },
          ],
          updates: [
            { taskId: t2, newSortOrder: 1 },
            { taskId: addedTaskId, newSortOrder: 2 },
            { taskId: t1, newSortOrder: 3 },
          ],
        },
        links: [
          {
            itemKey: "link-1",
            taskId: addedTaskId,
            documentId: docId,
            projectId,
            baseExpectedRevision: 1,
            dependentItemKey: "add-1",
            alreadyLinked: false,
            affectedUserDate: targetDate,
          },
        ],
        plannedOutcomes: [
          { seq: 0, item_key: "add-1", planned_status: "applied" },
          { seq: 1, item_key: "re-1", planned_status: "applied" },
          { seq: 2, item_key: "link-1", planned_status: "applied", document_id: docId },
        ],
      });

      // 一覧版を変えずにプロジェクトをアーカイブして追加の書き込み条件を不成立にする
      await db
        .prepare("UPDATE projects SET status = 'archived' WHERE id = ?")
        .bind(projectId)
        .run();

      await db.batch(staleBatch.statements);

      // 追加行なし・reorder 部分更新なし（t1/t2 不変）・依存リンクなし・一覧版不変・反映済み記録なし
      const rows = await db
        .prepare(
          `SELECT id, sort_order, revision FROM tasks
           WHERE owner_type = 'user' AND scheduled_date = ? ORDER BY sort_order ASC, id ASC`,
        )
        .bind(targetDate)
        .all<{ id: string; sort_order: number; revision: number }>();
      expect(rows.results).toEqual([
        { id: t1, sort_order: 1, revision: 1 },
        { id: t2, sort_order: 2, revision: 1 },
      ]);

      const linkCount = await db
        .prepare("SELECT COUNT(*) AS cnt FROM task_document_links WHERE document_id = ?")
        .bind(docId)
        .first<{ cnt: number }>();
      expect(linkCount?.cnt).toBe(0);

      const appliedCount = await db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM task_organization_applied_items WHERE proposal_message_id = ?",
        )
        .bind(proposalMessageId)
        .first<{ cnt: number }>();
      expect(appliedCount?.cnt).toBe(0);

      const ver = await db
        .prepare(
          "SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ version: number }>();
      expect(ver).toBeNull();

      const opRow = await db
        .prepare("SELECT response_json FROM operations WHERE app_user_id = ? AND operation_id = ?")
        .bind(appUserId, opId)
        .first<{ response_json: string }>();
      expect(JSON.parse(must(opRow, "opRow").response_json)).toEqual({
        proposal_id: proposalMessageId,
        operation_id: opId,
        target_date: targetDate,
        list_version: 0,
        results: [
          { item_key: "add-1", status: "conflict", reason: "write_condition_not_met" },
          { item_key: "re-1", status: "conflict", reason: "write_condition_not_met" },
          { item_key: "link-1", status: "conflict", reason: "write_condition_not_met" },
        ],
      });
    },
    testTimeout,
  );

  test(
    "R-06: 委任計画後に受付条件が不成立ならタスク・指示メッセージ・ジョブ・反映済み記録が残らず結果も未反映",
    async () => {
      currentNowMs = Date.parse("2026-06-06T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db, { withProject: true });
      const projectId = must(fixtures.projectId, "projectId");
      const targetDate = "2026-06-06";

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [],
          reorder_user_tasks: [],
          delegate_ai_tasks: [
            {
              item_key: "del-1",
              title: "R-06 委任タスク",
              owner_member_id: fixtures.delegateMemberId,
            },
          ],
          link_documents: [],
        },
      });

      const acceptance = await checkMemberAcceptance(db, projectId, fixtures.delegateMemberId);
      if (acceptance instanceof Response) {
        throw new Error("expected delegate member to be available before archiving");
      }

      const convBefore = await db
        .prepare("SELECT last_server_seq, last_turn_seq FROM conversations WHERE id = ?")
        .bind(fixtures.conversationId)
        .first<{ last_server_seq: number; last_turn_seq: number }>();

      const opId = fixtureId();
      const taskId = fixtureId();
      const instructionMessageId = fixtureId();
      const jobId = fixtureId();
      const staleBatch = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opId,
        fingerprint: "fp-r06",
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [],
        delegations: [
          {
            itemKey: "del-1",
            taskId,
            instructionMessageId,
            jobId,
            title: "R-06 委任タスク",
            descriptionMd: "",
            ownerMemberId: fixtures.delegateMemberId,
            projectId,
            estimatedSec: null,
            scheduledDate: targetDate,
            conversationId: fixtures.conversationId,
            conversationProjectId: projectId,
            acceptance,
            retryPolicy: "at_least_once",
            maxAttempts: 3,
          },
        ],
        reorder: null,
        links: [],
        plannedOutcomes: [{ seq: 0, item_key: "del-1", planned_status: "applied" }],
      });

      // 計画後に委任先メンバーをアーカイブして受付条件を不成立にする
      await db
        .prepare("UPDATE ai_members SET is_archived = 1 WHERE id = ?")
        .bind(fixtures.delegateMemberId)
        .run();

      await db.batch(staleBatch.statements);

      const convAfter = await db
        .prepare("SELECT last_server_seq, last_turn_seq FROM conversations WHERE id = ?")
        .bind(fixtures.conversationId)
        .first<{ last_server_seq: number; last_turn_seq: number }>();
      expect(convAfter).toEqual(convBefore);

      const msgRow = await db
        .prepare("SELECT id FROM messages WHERE id = ?")
        .bind(instructionMessageId)
        .first();
      const jobRow = await db.prepare("SELECT id FROM ai_jobs WHERE id = ?").bind(jobId).first();
      const taskRow = await db.prepare("SELECT id FROM tasks WHERE id = ?").bind(taskId).first();
      const appliedRow = await db
        .prepare(
          "SELECT item_key FROM task_organization_applied_items WHERE proposal_message_id = ?",
        )
        .bind(proposalMessageId)
        .first();
      expect(msgRow).toBeNull();
      expect(jobRow).toBeNull();
      expect(taskRow).toBeNull();
      expect(appliedRow).toBeNull();

      const opRow = await db
        .prepare("SELECT response_json FROM operations WHERE app_user_id = ? AND operation_id = ?")
        .bind(appUserId, opId)
        .first<{ response_json: string }>();
      expect(JSON.parse(must(opRow, "opRow").response_json)).toEqual({
        proposal_id: proposalMessageId,
        operation_id: opId,
        target_date: targetDate,
        list_version: 0,
        results: [{ item_key: "del-1", status: "conflict", reason: "write_condition_not_met" }],
      });
    },
    testTimeout,
  );

  test(
    "R-07: reorder 予定後に外部操作が対象 revision を+1 してもリンクが予定 revision で成立しない（reorder 成立時は R+1 で成立）",
    async () => {
      currentNowMs = Date.parse("2026-06-07T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const targetDate = "2026-06-07";
      const t1 = await insertUserTask(db, {
        title: "T1",
        scheduledDate: targetDate,
        sortOrder: 1,
        revision: 5,
      });
      const t2 = await insertUserTask(db, {
        title: "T2",
        scheduledDate: targetDate,
        sortOrder: 2,
        revision: 1,
      });
      await db
        .prepare(
          "INSERT INTO task_list_versions (owner_type, scheduled_date, version) VALUES ('user', ?, 10)",
        )
        .bind(targetDate)
        .run();
      const doc1 = await insertDocument(db, { title: "Doc1" });
      const doc2 = await insertDocument(db, { title: "Doc2" });

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [],
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [
                { task_id: t2, expected_revision: 1 },
                { task_id: t1, expected_revision: 5 },
              ],
            },
          ],
          delegate_ai_tasks: [],
          link_documents: [
            { item_key: "link-d2", task: { task_id: t1, expected_revision: 5 }, document_id: doc2 },
          ],
        },
      });

      const opId = fixtureId();
      const staleBatch = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opId,
        fingerprint: "fp-r07",
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [],
        delegations: [],
        reorder: {
          itemKey: "re-1",
          scheduledDate: targetDate,
          baseListVersion: 10,
          dependentAddItemKeys: [],
          expectedTasks: [
            { taskId: t2, expectedRevision: 1 },
            { taskId: t1, expectedRevision: 5 },
          ],
          updates: [
            { taskId: t2, newSortOrder: 1 },
            { taskId: t1, newSortOrder: 2 },
          ],
        },
        links: [
          {
            itemKey: "link-d2",
            taskId: t1,
            documentId: doc2,
            projectId: null,
            baseExpectedRevision: 5,
            dependentItemKey: null,
            alreadyLinked: false,
            affectedUserDate: targetDate,
          },
        ],
        plannedOutcomes: [
          { seq: 0, item_key: "re-1", planned_status: "applied" },
          { seq: 1, item_key: "link-d2", planned_status: "applied", document_id: doc2 },
        ],
      });

      // 外部操作 Q が t1 に別文書 doc1 をリンクし、t1.revision 5->6・一覧版 10->11 にする
      await db.batch([
        db
          .prepare(
            `INSERT INTO task_document_links (task_id, document_id, link_type, created_by_type, created_at)
             VALUES (?, ?, 'manual', 'user', ?)`,
          )
          .bind(t1, doc1, nowIso),
        db.prepare("UPDATE tasks SET revision = 6 WHERE id = ?").bind(t1),
        db
          .prepare(
            "UPDATE task_list_versions SET version = 11 WHERE owner_type = 'user' AND scheduled_date = ?",
          )
          .bind(targetDate),
      ]);

      await db.batch(staleBatch.statements);

      // doc2 リンクは成立せず、t1.revision は 6 のまま、一覧版も 11 のまま
      const d2Link = await db
        .prepare("SELECT task_id FROM task_document_links WHERE task_id = ? AND document_id = ?")
        .bind(t1, doc2)
        .first();
      expect(d2Link).toBeNull();

      const t1After = await db
        .prepare("SELECT revision, sort_order FROM tasks WHERE id = ?")
        .bind(t1)
        .first<{ revision: number; sort_order: number }>();
      expect(t1After).toEqual({ revision: 6, sort_order: 1 });

      const verAfter = await db
        .prepare(
          "SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ version: number }>();
      expect(verAfter?.version).toBe(11);

      const opRow = await db
        .prepare("SELECT response_json FROM operations WHERE app_user_id = ? AND operation_id = ?")
        .bind(appUserId, opId)
        .first<{ response_json: string }>();
      expect(JSON.parse(must(opRow, "opRow").response_json)).toEqual({
        proposal_id: proposalMessageId,
        operation_id: opId,
        target_date: targetDate,
        list_version: 11,
        results: [
          { item_key: "re-1", status: "conflict", reason: "write_condition_not_met" },
          { item_key: "link-d2", status: "conflict", reason: "write_condition_not_met" },
        ],
      });

      // 対照：外部変更が無い場合は同一バッチの reorder(R->R+1) に続いて link(R+1->R+2) が成立する
      const cleanDate = "2026-06-08";
      const c1 = await insertUserTask(db, {
        title: "C1",
        scheduledDate: cleanDate,
        sortOrder: 1,
        revision: 5,
      });
      const c2 = await insertUserTask(db, {
        title: "C2",
        scheduledDate: cleanDate,
        sortOrder: 2,
        revision: 1,
      });
      const { proposalMessageId: cleanProposal } = await runOrganizeRoundTrip(fixtures, {
        targetDate: cleanDate,
        structuredActions: {
          add_user_tasks: [],
          reorder_user_tasks: [
            {
              item_key: "re-clean",
              ordered_tasks: [
                { task_id: c2, expected_revision: 1 },
                { task_id: c1, expected_revision: 5 },
              ],
            },
          ],
          delegate_ai_tasks: [],
          link_documents: [
            {
              item_key: "link-clean",
              task: { task_id: c1, expected_revision: 5 },
              document_id: doc2,
            },
          ],
        },
      });
      const cleanApply = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: cleanProposal,
        expected_list_version: 0,
        operation_id: fixtureId(),
        selection: { mode: "all" },
        approval_basis: { kind: "card" },
      });
      expect(cleanApply.status).toBe(200);
      const cleanJson = (await cleanApply.json()) as {
        list_version: number;
        results: Array<{ item_key: string; status: string }>;
      };
      expect(cleanJson.list_version).toBe(1);
      expect(cleanJson.results.map((r) => [r.item_key, r.status])).toEqual([
        ["re-clean", "applied"],
        ["link-clean", "applied"],
      ]);
      const c1After = await db
        .prepare("SELECT sort_order, revision FROM tasks WHERE id = ?")
        .bind(c1)
        .first<{ sort_order: number; revision: number }>();
      expect(c1After).toEqual({ sort_order: 2, revision: 7 });
    },
    testTimeout,
  );

  test(
    "R-08 & Q-02: 同一リンクの並行作成はリンク1件・revision+1・一覧版+1、既存リンクはアーカイブ後でも最優先で成功（changed=0）",
    async () => {
      currentNowMs = Date.parse("2026-06-09T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const targetDate = "2026-06-09";
      const t1 = await insertUserTask(db, {
        title: "LinkTask",
        scheduledDate: targetDate,
        sortOrder: 1,
        revision: 1,
      });
      const docId = await insertDocument(db, { title: "SharedDoc" });

      const { proposalMessageId: propA } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [],
          reorder_user_tasks: [],
          delegate_ai_tasks: [],
          link_documents: [
            { item_key: "link-a", task: { task_id: t1, expected_revision: 1 }, document_id: docId },
          ],
        },
      });
      const { proposalMessageId: propB } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [],
          reorder_user_tasks: [],
          delegate_ai_tasks: [],
          link_documents: [
            { item_key: "link-b", task: { task_id: t1, expected_revision: 1 }, document_id: docId },
          ],
        },
      });

      const opA = fixtureId();
      const opB = fixtureId();
      const batchA = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opA,
        fingerprint: "fp-r08-a",
        proposalId: propA,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: propA,
        nowIso,
        adds: [],
        delegations: [],
        reorder: null,
        links: [
          {
            itemKey: "link-a",
            taskId: t1,
            documentId: docId,
            projectId: null,
            baseExpectedRevision: 1,
            dependentItemKey: null,
            alreadyLinked: false,
            affectedUserDate: targetDate,
          },
        ],
        plannedOutcomes: [
          { seq: 0, item_key: "link-a", planned_status: "applied", document_id: docId },
        ],
      });
      const batchB = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opB,
        fingerprint: "fp-r08-b",
        proposalId: propB,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: propB,
        nowIso,
        adds: [],
        delegations: [],
        reorder: null,
        links: [
          {
            itemKey: "link-b",
            taskId: t1,
            documentId: docId,
            projectId: null,
            baseExpectedRevision: 1,
            dependentItemKey: null,
            alreadyLinked: false,
            affectedUserDate: targetDate,
          },
        ],
        plannedOutcomes: [
          { seq: 0, item_key: "link-b", planned_status: "applied", document_id: docId },
        ],
      });

      await db.batch(batchA.statements);
      await db.batch(batchB.statements);

      const linkCount = await db
        .prepare("SELECT COUNT(*) AS cnt FROM task_document_links WHERE task_id = ?")
        .bind(t1)
        .first<{ cnt: number }>();
      expect(linkCount?.cnt).toBe(1);

      const t1Row = await db
        .prepare("SELECT revision FROM tasks WHERE id = ?")
        .bind(t1)
        .first<{ revision: number }>();
      expect(t1Row?.revision).toBe(2);

      const verRow = await db
        .prepare(
          "SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ version: number }>();
      expect(verRow?.version).toBe(1);

      // Q-02: 既存リンクがある文書をアーカイブした後でも、整理経路のリンクは既存優先で成功し一覧版は進まない
      await db
        .prepare("UPDATE documents SET doc_status = 'archived' WHERE id = ?")
        .bind(docId)
        .run();
      const { proposalMessageId: propC } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [],
          reorder_user_tasks: [],
          delegate_ai_tasks: [],
          link_documents: [
            { item_key: "link-c", task: { task_id: t1, expected_revision: 2 }, document_id: docId },
          ],
        },
      });
      const resC = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: propC,
        expected_list_version: 1,
        operation_id: fixtureId(),
        selection: { mode: "all" },
        approval_basis: { kind: "card" },
      });
      expect(resC.status).toBe(200);
      const jsonC = (await resC.json()) as {
        list_version: number;
        results: Array<{
          item_key: string;
          status: string;
          task_id?: string;
          document_id?: string;
        }>;
      };
      expect(jsonC.list_version).toBe(1);
      expect(jsonC.results).toEqual([
        { item_key: "link-c", status: "applied", task_id: t1, document_id: docId },
      ]);
    },
    testTimeout,
  );

  test(
    "R-09: サーバー生成の委任指示メッセージを承認根拠に指定すると 409 で反映なし",
    async () => {
      currentNowMs = Date.parse("2026-06-10T03:00:00.000Z");
      const db = harness.appDb;
      const fixtures = await seedFixtures(db, { withProject: true });
      const targetDate = "2026-06-10";

      expect(SERVER_GENERATED_MESSAGE_KINDS).toEqual(["delegation_instruction"]);

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [{ item_key: "add-1", title: "後続追加タスク" }],
          reorder_user_tasks: [],
          delegate_ai_tasks: [
            {
              item_key: "del-1",
              title: "先行委任",
              owner_member_id: fixtures.delegateMemberId,
            },
          ],
          link_documents: [],
        },
      });

      // 先に del-1 をカード承認し、サーバー生成の委任指示メッセージを作成させる
      const firstApply = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: proposalMessageId,
        expected_list_version: 0,
        operation_id: fixtureId(),
        selection: { mode: "selected", item_keys: ["del-1"] },
        approval_basis: { kind: "card" },
      });
      expect(firstApply.status).toBe(200);

      const delegationMsg = await db
        .prepare(
          `SELECT id FROM messages
           WHERE conversation_id = ?
             AND json_extract(structured_actions_json, '$.kind') = 'delegation_instruction'`,
        )
        .bind(fixtures.conversationId)
        .first<{ id: string }>();
      const delegationMsgId = must(delegationMsg?.id, "delegationMsgId");

      // サーバー生成の委任指示メッセージを承認根拠に指定して add-1 を反映しようとする -> 409
      const badApply = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: proposalMessageId,
        expected_list_version: 0,
        operation_id: fixtureId(),
        selection: { mode: "selected", item_keys: ["add-1"] },
        approval_basis: { kind: "instruction", approval_message_id: delegationMsgId },
      });
      expect(badApply.status).toBe(409);
      expect(await badApply.json()).toEqual({ error: "approval_basis_invalid" });

      const userTaskCount = await db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM tasks WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ cnt: number }>();
      expect(userTaskCount?.cnt).toBe(0);
    },
    testTimeout,
  );

  test(
    "R-10 & Q-01: 会話所属と異なる委任所属は未反映（project_mismatch）・明示 null と省略の区別",
    async () => {
      currentNowMs = Date.parse("2026-06-11T03:00:00.000Z");
      const db = harness.appDb;
      const fixtures = await seedFixtures(db, { withProject: true });
      const projectA = must(fixtures.projectId, "projectA");
      const targetDate = "2026-06-11";

      // 別プロジェクト B を作成し、delegateMemberId を配属（B でも利用可能な状態にする）
      const projectB = fixtureId();
      await db
        .prepare(
          `INSERT INTO projects (id, name, status, created_at, updated_at)
           VALUES (?, 'Project B', 'active', ?, ?)`,
        )
        .bind(projectB, initialTime, initialTime)
        .run();
      await db
        .prepare(
          `INSERT INTO project_members (id, project_id, member_id, is_active, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)`,
        )
        .bind(fixtureId(), projectB, fixtures.delegateMemberId, initialTime, initialTime)
        .run();

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [
            { item_key: "add-default", title: "省略でA所属" },
            { item_key: "add-null", title: "明示nullで未所属", project_id: null },
          ],
          reorder_user_tasks: [],
          delegate_ai_tasks: [
            {
              item_key: "del-other-proj",
              title: "別PJへの委任",
              owner_member_id: fixtures.delegateMemberId,
              project_id: projectB,
            },
            {
              item_key: "del-explicit-null",
              title: "未所属への委任",
              owner_member_id: fixtures.delegateMemberId,
              project_id: null,
            },
            {
              item_key: "del-omitted",
              title: "省略でA所属の委任",
              owner_member_id: fixtures.delegateMemberId,
            },
          ],
          link_documents: [],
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

      const byKey = new Map(body.results.map((r) => [r.item_key, r]));
      expect(byKey.get("add-default")?.status).toBe("applied");
      expect(byKey.get("add-null")?.status).toBe("applied");
      expect(byKey.get("del-other-proj")).toEqual({
        item_key: "del-other-proj",
        status: "invalid_item",
        reason: "project_mismatch",
      });
      expect(byKey.get("del-explicit-null")).toEqual({
        item_key: "del-explicit-null",
        status: "invalid_item",
        reason: "project_mismatch",
      });
      expect(byKey.get("del-omitted")?.status).toBe("applied");

      // Q-01: add-default は projectA、add-null は NULL
      const addDefaultTask = await db
        .prepare("SELECT project_id FROM tasks WHERE id = ?")
        .bind(byKey.get("add-default")?.task_id)
        .first<{ project_id: string | null }>();
      const addNullTask = await db
        .prepare("SELECT project_id FROM tasks WHERE id = ?")
        .bind(byKey.get("add-null")?.task_id)
        .first<{ project_id: string | null }>();
      expect(addDefaultTask?.project_id).toBe(projectA);
      expect(addNullTask?.project_id).toBeNull();

      // I-04: 委任ジョブ・委任タスクは del-omitted（projectA）の1件のみ
      const delJobs = await db
        .prepare(
          "SELECT id, project_id FROM ai_jobs WHERE conversation_id = ? AND job_type = 'chat_reply'",
        )
        .bind(fixtures.conversationId)
        .all<{ id: string; project_id: string | null }>();
      expect(delJobs.results).toEqual([
        { id: byKey.get("del-omitted")?.job_id, project_id: projectA },
      ]);
    },
    testTimeout,
  );

  test(
    "R-11: 初回 claim 後にタスクを変更・削除して再試行 claim しても初回スナップショットと完全整合",
    async () => {
      currentNowMs = Date.parse("2026-06-12T03:00:00.000Z");
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const targetDate = "2026-06-12";
      const t1 = await insertUserTask(db, {
        title: "初回タイトル1",
        scheduledDate: targetDate,
        sortOrder: 1,
        revision: 2,
      });
      const t2 = await insertUserTask(db, {
        title: "初回タイトル2",
        scheduledDate: targetDate,
        sortOrder: 2,
        revision: 1,
      });

      const acceptRes = await userRequest(
        `/api/v1/conversations/${fixtures.conversationId}/messages`,
        {
          message_id: fixtureId(),
          content_md: "整理して",
          job_type: "task_organize",
          target_date: targetDate,
          recipients: [{ member_id: fixtures.memberId }],
        },
      );
      expect(acceptRes.status).toBe(200);

      const claim1Res = await runnerRequest("/api/v1/runner/jobs/claim", {
        runner_id: "runner-1",
        eligible_provider_ids: [fixtures.providerKey],
      });
      expect(claim1Res.status).toBe(200);
      const claim1 = (await claim1Res.json()) as {
        attempt_generation: number;
        organize_context: unknown;
      };
      expect(claim1.attempt_generation).toBe(1);
      expect(claim1.organize_context).toEqual({
        target_date: targetDate,
        base_list_version: 0,
        tasks: [
          {
            id: t1,
            title: "初回タイトル1",
            description_md: "",
            project_id: null,
            status: "todo",
            sort_order: 1,
            revision: 2,
            scheduled_date: targetDate,
          },
          {
            id: t2,
            title: "初回タイトル2",
            description_md: "",
            project_id: null,
            status: "todo",
            sort_order: 2,
            revision: 1,
            scheduled_date: targetDate,
          },
        ],
      });

      // 初回 claim 後に t1 を更新、t2 を削除、一覧版を 2 に変更
      await db.batch([
        db
          .prepare(
            "UPDATE tasks SET title = '変更後タイトル', status = 'done', revision = 5 WHERE id = ?",
          )
          .bind(t1),
        db.prepare("DELETE FROM tasks WHERE id = ?").bind(t2),
        db
          .prepare(
            "INSERT INTO task_list_versions (owner_type, scheduled_date, version) VALUES ('user', ?, 2)",
          )
          .bind(targetDate),
      ]);

      // リース失効後に再試行 claim
      currentNowMs += 65_000;
      const claim2Res = await runnerRequest("/api/v1/runner/jobs/claim", {
        runner_id: "runner-2",
        eligible_provider_ids: [fixtures.providerKey],
      });
      expect(claim2Res.status).toBe(200);
      const claim2 = (await claim2Res.json()) as {
        attempt_generation: number;
        organize_context: unknown;
      };
      expect(claim2.attempt_generation).toBe(2);
      expect(claim2.organize_context).toEqual(claim1.organize_context);
    },
    testTimeout,
  );

  test(
    "R-12 & M-03: 配列欠落・基準タスク欠落の提案は complete 拒否・ジョブ未完了、item_key の trim 正規化も統一",
    async () => {
      currentNowMs = Date.parse("2026-06-13T03:00:00.000Z");
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const targetDate = "2026-06-13";
      const t1 = await insertUserTask(db, { title: "T1", scheduledDate: targetDate, sortOrder: 1 });
      const t2 = await insertUserTask(db, { title: "T2", scheduledDate: targetDate, sortOrder: 2 });
      const docId = await insertDocument(db, { title: "TrimDoc" });

      const acceptRes = await userRequest(
        `/api/v1/conversations/${fixtures.conversationId}/messages`,
        {
          message_id: fixtureId(),
          content_md: "整理して",
          job_type: "task_organize",
          target_date: targetDate,
          recipients: [{ member_id: fixtures.memberId }],
        },
      );
      expect(acceptRes.status).toBe(200);
      const { job_ids } = (await acceptRes.json()) as { job_ids: string[] };
      const jobId = must(job_ids[0], "job_id");

      const claimRes = await runnerRequest("/api/v1/runner/jobs/claim", {
        runner_id: "runner-1",
        eligible_provider_ids: [fixtures.providerKey],
      });
      expect(claimRes.status).toBe(200);
      const claimed = (await claimRes.json()) as {
        lease_token: string;
        attempt_generation: number;
      };

      // 1. 4配列のいずれかが欠落 -> 400
      for (const missingPayload of [
        {},
        { add_user_tasks: [], reorder_user_tasks: [], delegate_ai_tasks: [] },
        { add_user_tasks: [], reorder_user_tasks: [], link_documents: [] },
      ]) {
        const res = await completeJob({
          jobId,
          leaseToken: claimed.lease_token,
          generation: claimed.attempt_generation,
          structuredActions: missingPayload,
        });
        expect(res.status).toBe(400);
      }

      // 2. reorder が基準タスク t2 を欠落 -> 400
      const partialReorderRes = await completeJob({
        jobId,
        leaseToken: claimed.lease_token,
        generation: claimed.attempt_generation,
        structuredActions: {
          add_user_tasks: [],
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [{ task_id: t1, expected_revision: 1 }],
            },
          ],
          delegate_ai_tasks: [],
          link_documents: [],
        },
      });
      expect(partialReorderRes.status).toBe(400);

      // ジョブは未完了のまま
      const jobRow = await db
        .prepare("SELECT status, result_message_id FROM ai_jobs WHERE id = ?")
        .bind(jobId)
        .first<{ status: string; result_message_id: string | null }>();
      expect(jobRow).toEqual({ status: "running", result_message_id: null });

      // M-03: 前後空白を含む item_key でも定義・参照・選択が trim 統一されて正常に完了・反映できる
      const trimCompleteRes = await completeJob({
        jobId,
        leaseToken: claimed.lease_token,
        generation: claimed.attempt_generation,
        structuredActions: {
          add_user_tasks: [{ item_key: " add-trim ", title: "Trim追加" }],
          reorder_user_tasks: [
            {
              item_key: " re-trim ",
              ordered_tasks: [
                { item_key: " add-trim " },
                { task_id: t1, expected_revision: 1 },
                { task_id: t2, expected_revision: 1 },
              ],
            },
          ],
          delegate_ai_tasks: [],
          link_documents: [
            { item_key: " link-trim ", task: { item_key: " add-trim " }, document_id: docId },
          ],
        },
      });
      expect(trimCompleteRes.status).toBe(200);

      const completedJob = await db
        .prepare("SELECT result_message_id FROM ai_jobs WHERE id = ?")
        .bind(jobId)
        .first<{ result_message_id: string }>();
      const applyRes = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: must(completedJob?.result_message_id, "result_message_id"),
        expected_list_version: 0,
        operation_id: fixtureId(),
        selection: { mode: "selected", item_keys: [" add-trim ", " link-trim "] },
        approval_basis: { kind: "card" },
      });
      expect(applyRes.status).toBe(200);
      const applyJson = (await applyRes.json()) as {
        results: Array<{ item_key: string; status: string }>;
      };
      expect(applyJson.results.map((r) => [r.item_key, r.status])).toEqual([
        ["add-trim", "applied"],
        ["link-trim", "applied"],
      ]);
    },
    testTimeout,
  );

  test(
    "R-13: 監査記録の書き込み失敗（故障注入）で全反映対象・一覧版・反映済み記録・operations がロールバックされる",
    async () => {
      currentNowMs = Date.parse("2026-06-14T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db, { withProject: true });
      const projectId = must(fixtures.projectId, "projectId");
      const targetDate = "2026-06-14";
      const t1 = await insertUserTask(db, {
        title: "T1",
        scheduledDate: targetDate,
        sortOrder: 1,
        projectId,
      });
      const t2 = await insertUserTask(db, {
        title: "T2",
        scheduledDate: targetDate,
        sortOrder: 2,
        projectId,
      });
      const docId = await insertDocument(db, { title: "R13-Doc", projectId });

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [{ item_key: "add-1", title: "R13追加" }],
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [
                { task_id: t2, expected_revision: 1 },
                { task_id: t1, expected_revision: 1 },
                { item_key: "add-1" },
              ],
            },
          ],
          delegate_ai_tasks: [
            {
              item_key: "del-1",
              title: "R13委任",
              owner_member_id: fixtures.delegateMemberId,
            },
          ],
          link_documents: [{ item_key: "link-1", task: { item_key: "add-1" }, document_id: docId }],
        },
      });

      const acceptance = await checkMemberAcceptance(db, projectId, fixtures.delegateMemberId);
      if (acceptance instanceof Response) {
        throw new Error("expected delegate member to be available");
      }

      const opId = fixtureId();
      const addedTaskId = fixtureId();
      const delTaskId = fixtureId();
      const delMsgId = fixtureId();
      const delJobId = fixtureId();

      const batch = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opId,
        fingerprint: "fp-r13",
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [
          {
            itemKey: "add-1",
            taskId: addedTaskId,
            title: "R13追加",
            descriptionMd: "",
            projectId,
            estimatedSec: null,
            scheduledDate: targetDate,
            linkedConversationId: fixtures.conversationId,
          },
        ],
        delegations: [
          {
            itemKey: "del-1",
            taskId: delTaskId,
            instructionMessageId: delMsgId,
            jobId: delJobId,
            title: "R13委任",
            descriptionMd: "",
            ownerMemberId: fixtures.delegateMemberId,
            projectId,
            estimatedSec: null,
            scheduledDate: targetDate,
            conversationId: fixtures.conversationId,
            conversationProjectId: projectId,
            acceptance,
            retryPolicy: "at_least_once",
            maxAttempts: 3,
          },
        ],
        reorder: {
          itemKey: "re-1",
          scheduledDate: targetDate,
          baseListVersion: 0,
          dependentAddItemKeys: ["add-1"],
          expectedTasks: [
            { taskId: t2, expectedRevision: 1 },
            { taskId: t1, expectedRevision: 1 },
            { taskId: addedTaskId, expectedRevision: 1 },
          ],
          updates: [
            { taskId: t2, newSortOrder: 1 },
            { taskId: t1, newSortOrder: 2 },
          ],
        },
        links: [
          {
            itemKey: "link-1",
            taskId: addedTaskId,
            documentId: docId,
            projectId,
            baseExpectedRevision: 1,
            dependentItemKey: "add-1",
            alreadyLinked: false,
            affectedUserDate: targetDate,
          },
        ],
        plannedOutcomes: [
          { seq: 0, item_key: "add-1", planned_status: "applied" },
          { seq: 1, item_key: "del-1", planned_status: "applied" },
          { seq: 2, item_key: "re-1", planned_status: "applied" },
          { seq: 3, item_key: "link-1", planned_status: "applied", document_id: docId },
        ],
      });

      await db
        .prepare(
          `CREATE TRIGGER test_fail_organize_audit_insert
           BEFORE INSERT ON audit_logs
           WHEN NEW.event_type = '${AUDIT_EVENT_TYPES.taskOrganizationApplied}'
           BEGIN
             SELECT RAISE(ABORT, 'injected_audit_failure');
           END`,
        )
        .run();

      try {
        await expect(db.batch(batch.statements)).rejects.toThrow(/injected_audit_failure/i);
      } finally {
        await db.prepare("DROP TRIGGER IF EXISTS test_fail_organize_audit_insert").run();
      }

      // 全テーブルがロールバックされていることを読み戻し確認
      const userTasks = await db
        .prepare(
          `SELECT id, sort_order, revision FROM tasks
           WHERE owner_type = 'user' AND scheduled_date = ? ORDER BY sort_order ASC, id ASC`,
        )
        .bind(targetDate)
        .all<{ id: string; sort_order: number; revision: number }>();
      expect(userTasks.results).toEqual([
        { id: t1, sort_order: 1, revision: 1 },
        { id: t2, sort_order: 2, revision: 1 },
      ]);

      expect(
        await db.prepare("SELECT id FROM tasks WHERE id = ?").bind(delTaskId).first(),
      ).toBeNull();
      expect(
        await db.prepare("SELECT id FROM messages WHERE id = ?").bind(delMsgId).first(),
      ).toBeNull();
      expect(
        await db.prepare("SELECT id FROM ai_jobs WHERE id = ?").bind(delJobId).first(),
      ).toBeNull();
      expect(
        await db
          .prepare("SELECT task_id FROM task_document_links WHERE document_id = ?")
          .bind(docId)
          .first(),
      ).toBeNull();
      expect(
        await db
          .prepare(
            "SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?",
          )
          .bind(targetDate)
          .first(),
      ).toBeNull();
      expect(
        await db
          .prepare(
            "SELECT item_key FROM task_organization_applied_items WHERE proposal_message_id = ?",
          )
          .bind(proposalMessageId)
          .first(),
      ).toBeNull();
      expect(
        await db
          .prepare("SELECT id FROM audit_logs WHERE target_id = ?")
          .bind(proposalMessageId)
          .first(),
      ).toBeNull();
      expect(
        await db
          .prepare("SELECT operation_id FROM operations WHERE app_user_id = ? AND operation_id = ?")
          .bind(appUserId, opId)
          .first(),
      ).toBeNull();
    },
    testTimeout,
  );

  test(
    "R-14: reorder 計画後に外部操作が更新後期待値と同一の sort_order・revision を成立させても（一覧版不変）、当該 UPDATE が0件なら反映済み記録を作成しない",
    async () => {
      currentNowMs = Date.parse("2026-06-20T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const targetDate = "2026-06-20";
      const t1 = await insertUserTask(db, {
        title: "Task A",
        scheduledDate: targetDate,
        sortOrder: 1,
        revision: 5,
      });
      const t2 = await insertUserTask(db, {
        title: "Task B",
        scheduledDate: targetDate,
        sortOrder: 2,
        revision: 8,
      });
      await db
        .prepare(
          "INSERT INTO task_list_versions (owner_type, scheduled_date, version) VALUES ('user', ?, 10)",
        )
        .bind(targetDate)
        .run();
      const doc1 = await insertDocument(db, { title: "Doc R14" });

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [],
          reorder_user_tasks: [
            {
              item_key: "re-1",
              ordered_tasks: [
                { task_id: t2, expected_revision: 8 },
                { task_id: t1, expected_revision: 5 },
              ],
            },
          ],
          delegate_ai_tasks: [],
          link_documents: [
            { item_key: "link-1", task: { task_id: t1, expected_revision: 5 }, document_id: doc1 },
          ],
        },
      });

      const opId = fixtureId();
      const fingerprint = await defaultWebCryptoSha256Hex(
        JSON.stringify({
          proposal_id: proposalMessageId,
          expected_list_version: 10,
          selection: { mode: "all" },
          approval_basis: { kind: "card" },
        }),
      );

      const staleBatch = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opId,
        fingerprint,
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [],
        delegations: [],
        reorder: {
          itemKey: "re-1",
          scheduledDate: targetDate,
          baseListVersion: 10,
          dependentAddItemKeys: [],
          expectedTasks: [
            { taskId: t2, expectedRevision: 8 },
            { taskId: t1, expectedRevision: 5 },
          ],
          updates: [
            { taskId: t2, newSortOrder: 1 },
            { taskId: t1, newSortOrder: 2 },
          ],
        },
        links: [
          {
            itemKey: "link-1",
            taskId: t1,
            documentId: doc1,
            projectId: null,
            baseExpectedRevision: 5,
            dependentItemKey: null,
            alreadyLinked: false,
            affectedUserDate: targetDate,
          },
        ],
        plannedOutcomes: [
          { seq: 0, item_key: "re-1", planned_status: "applied" },
          { seq: 1, item_key: "link-1", planned_status: "applied", document_id: doc1 },
        ],
      });

      // 計画後、バッチ実行前に外部書き込みが reorder の更新後期待値と同一の sort_order・revision を成立させる（一覧版は 10 のまま不変）
      await db.batch([
        db.prepare("UPDATE tasks SET sort_order = 2, revision = 6 WHERE id = ?").bind(t1),
        db.prepare("UPDATE tasks SET sort_order = 1, revision = 9 WHERE id = ?").bind(t2),
      ]);

      await db.batch(staleBatch.statements);

      // reorder・後続リンクともに反映済み記録なし
      const appliedRows = await db
        .prepare(
          "SELECT item_key FROM task_organization_applied_items WHERE proposal_message_id = ?",
        )
        .bind(proposalMessageId)
        .all<{ item_key: string }>();
      expect(appliedRows.results).toEqual([]);

      // 外部加算を利用した後続リンクが成立しない
      const linkRow = await db
        .prepare("SELECT task_id FROM task_document_links WHERE task_id = ? AND document_id = ?")
        .bind(t1, doc1)
        .first();
      expect(linkRow).toBeNull();

      // タスク状態と一覧版は当該操作によって変化しない
      const t1After = await db
        .prepare("SELECT sort_order, revision FROM tasks WHERE id = ?")
        .bind(t1)
        .first<{ sort_order: number; revision: number }>();
      expect(t1After).toEqual({ sort_order: 2, revision: 6 });

      const t2After = await db
        .prepare("SELECT sort_order, revision FROM tasks WHERE id = ?")
        .bind(t2)
        .first<{ sort_order: number; revision: number }>();
      expect(t2After).toEqual({ sort_order: 1, revision: 9 });

      const verAfter = await db
        .prepare(
          "SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ version: number }>();
      expect(verAfter?.version).toBe(10);

      // 監査の applied_item_keys に reorder を含まない
      const auditRows = await db
        .prepare("SELECT summary_json FROM audit_logs WHERE target_id = ?")
        .bind(proposalMessageId)
        .all<{ summary_json: string }>();
      expect(auditRows.results).toHaveLength(1);
      expect(
        JSON.parse(must(auditRows.results[0], "audit").summary_json).applied_item_keys,
      ).toEqual([]);

      // 保存応答は reorder・link ともに conflict（write_condition_not_met）
      const expectedResponse = {
        proposal_id: proposalMessageId,
        operation_id: opId,
        target_date: targetDate,
        list_version: 10,
        results: [
          { item_key: "re-1", status: "conflict", reason: "write_condition_not_met" },
          { item_key: "link-1", status: "conflict", reason: "write_condition_not_met" },
        ],
      };
      const opRow = await db
        .prepare("SELECT response_json FROM operations WHERE app_user_id = ? AND operation_id = ?")
        .bind(appUserId, opId)
        .first<{ response_json: string }>();
      expect(JSON.parse(must(opRow, "opRow").response_json)).toEqual(expectedResponse);

      // 再送応答が保存応答と一致する
      const replayRes = await userRequest("/api/v1/tasks/apply-organization", {
        proposal_id: proposalMessageId,
        expected_list_version: 10,
        operation_id: opId,
        selection: { mode: "all" },
        approval_basis: { kind: "card" },
      });
      expect(replayRes.status).toBe(200);
      expect(await replayRes.json()).toEqual(expectedResponse);
    },
    testTimeout,
  );

  test(
    "同一タスクへの複数リンク（新規成功・既存成功・書き込み不成立の混在）で新規成功件数分だけ revision が加算され、一覧版が +1 になる",
    async () => {
      currentNowMs = Date.parse("2026-06-21T03:00:00.000Z");
      const nowIso = new Date(currentNowMs).toISOString();
      const db = harness.appDb;
      const fixtures = await seedFixtures(db);
      const targetDate = "2026-06-21";
      const t1 = await insertUserTask(db, {
        title: "Multi-Link Task",
        scheduledDate: targetDate,
        sortOrder: 1,
        revision: 1,
      });
      const docA = await insertDocument(db, { title: "Doc A" });
      const docB = await insertDocument(db, { title: "Doc B" });
      const docC = await insertDocument(db, { title: "Doc C" });
      const docD = await insertDocument(db, { title: "Doc D" });

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [],
          reorder_user_tasks: [],
          delegate_ai_tasks: [],
          link_documents: [
            { item_key: "link-a", task: { task_id: t1, expected_revision: 1 }, document_id: docA },
            { item_key: "link-b", task: { task_id: t1, expected_revision: 1 }, document_id: docB },
            { item_key: "link-c", task: { task_id: t1, expected_revision: 1 }, document_id: docC },
            { item_key: "link-d", task: { task_id: t1, expected_revision: 1 }, document_id: docD },
          ],
        },
      });

      const opId = fixtureId();
      const fingerprint = await defaultWebCryptoSha256Hex(
        JSON.stringify({
          proposal_id: proposalMessageId,
          expected_list_version: 0,
          selection: { mode: "all" },
          approval_basis: { kind: "card" },
        }),
      );

      // 計画時点では 4 件とも新規作成予定としてバッチを構築
      const batch = buildApplyOrganizationWriteBatch(db, {
        appUserId,
        operationId: opId,
        fingerprint,
        proposalId: proposalMessageId,
        targetDate,
        approvalBasisKind: "card",
        approvalRef: proposalMessageId,
        nowIso,
        adds: [],
        delegations: [],
        reorder: null,
        links: [
          {
            itemKey: "link-a",
            taskId: t1,
            documentId: docA,
            projectId: null,
            baseExpectedRevision: 1,
            dependentItemKey: null,
            alreadyLinked: false,
            affectedUserDate: targetDate,
          },
          {
            itemKey: "link-b",
            taskId: t1,
            documentId: docB,
            projectId: null,
            baseExpectedRevision: 1,
            dependentItemKey: null,
            alreadyLinked: false,
            affectedUserDate: targetDate,
          },
          {
            itemKey: "link-c",
            taskId: t1,
            documentId: docC,
            projectId: null,
            baseExpectedRevision: 1,
            dependentItemKey: null,
            alreadyLinked: false,
            affectedUserDate: targetDate,
          },
          {
            itemKey: "link-d",
            taskId: t1,
            documentId: docD,
            projectId: null,
            baseExpectedRevision: 1,
            dependentItemKey: null,
            alreadyLinked: false,
            affectedUserDate: targetDate,
          },
        ],
        plannedOutcomes: [
          { seq: 0, item_key: "link-a", planned_status: "applied", document_id: docA },
          { seq: 1, item_key: "link-b", planned_status: "applied", document_id: docB },
          { seq: 2, item_key: "link-c", planned_status: "applied", document_id: docC },
          { seq: 3, item_key: "link-d", planned_status: "applied", document_id: docD },
        ],
      });

      // バッチ実行前に Link B を既存リンク化（revision は変えない）、Doc C をアーカイブ化して Link C を不成立にする
      await db.batch([
        db
          .prepare(
            `INSERT INTO task_document_links (task_id, document_id, link_type, created_by_type, created_at)
             VALUES (?, ?, 'manual', 'user', ?)`,
          )
          .bind(t1, docB, nowIso),
        db.prepare("UPDATE documents SET doc_status = 'archived' WHERE id = ?").bind(docC),
      ]);

      await db.batch(batch.statements);

      // タスク revision は新規成功 2 件（Link A, Link D）分だけ +2（1 -> 3）
      const t1After = await db
        .prepare("SELECT revision FROM tasks WHERE id = ?")
        .bind(t1)
        .first<{ revision: number }>();
      expect(t1After?.revision).toBe(3);

      // 一覧版は +1（0 -> 1）
      const verAfter = await db
        .prepare(
          "SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?",
        )
        .bind(targetDate)
        .first<{ version: number }>();
      expect(verAfter?.version).toBe(1);

      // 実リンクは A, B, D が存在し、C は存在しない
      const linkedDocs = await db
        .prepare("SELECT document_id FROM task_document_links WHERE task_id = ?")
        .bind(t1)
        .all<{ document_id: string }>();
      expect(new Set(linkedDocs.results.map((r) => r.document_id))).toEqual(
        new Set([docA, docB, docD]),
      );

      // 反映済み記録：Link B は changed=0、Link A/D は changed=1、Link C は記録なし
      const appliedRows = await db
        .prepare(
          `SELECT item_key, result_json FROM task_organization_applied_items
           WHERE proposal_message_id = ? ORDER BY item_key ASC`,
        )
        .bind(proposalMessageId)
        .all<{ item_key: string; result_json: string }>();
      expect(
        appliedRows.results.map((r) => ({
          item_key: r.item_key,
          changed: JSON.parse(r.result_json).changed,
          already_linked: JSON.parse(r.result_json).already_linked ?? false,
        })),
      ).toEqual([
        { item_key: "link-a", changed: 1, already_linked: false },
        { item_key: "link-b", changed: 0, already_linked: true },
        { item_key: "link-d", changed: 1, already_linked: false },
      ]);

      // 監査の applied_item_keys には A, B, D が含まれ、不成立の C は含まれない
      const auditRows = await db
        .prepare("SELECT summary_json FROM audit_logs WHERE target_id = ?")
        .bind(proposalMessageId)
        .all<{ summary_json: string }>();
      expect(auditRows.results).toHaveLength(1);
      expect(
        JSON.parse(must(auditRows.results[0], "audit").summary_json).applied_item_keys,
      ).toEqual(["link-a", "link-b", "link-d"]);

      // 保存応答の確認
      const opRow = await db
        .prepare("SELECT response_json FROM operations WHERE app_user_id = ? AND operation_id = ?")
        .bind(appUserId, opId)
        .first<{ response_json: string }>();
      expect(JSON.parse(must(opRow, "opRow").response_json)).toEqual({
        proposal_id: proposalMessageId,
        operation_id: opId,
        target_date: targetDate,
        list_version: 1,
        results: [
          { item_key: "link-a", status: "applied", task_id: t1, document_id: docA },
          { item_key: "link-b", status: "applied", task_id: t1, document_id: docB },
          { item_key: "link-c", status: "conflict", reason: "write_condition_not_met" },
          { item_key: "link-d", status: "applied", task_id: t1, document_id: docD },
        ],
      });
    },
    testTimeout,
  );

  test(
    "委任通知の会話ID解決（resolveNotifyConversationIds）が例外を投げても確定済みの業務応答は200で返り、その会話は通知されない",
    async () => {
      currentNowMs = Date.parse("2026-06-22T03:00:00.000Z");
      const fixtures = await seedFixtures(harness.appDb, { withProject: true });
      const targetDate = "2026-06-22";

      const { proposalMessageId } = await runOrganizeRoundTrip(fixtures, {
        targetDate,
        structuredActions: {
          add_user_tasks: [],
          reorder_user_tasks: [],
          delegate_ai_tasks: [
            {
              item_key: "del-notify-fail",
              title: "通知解決が失敗する委任タスク",
              owner_member_id: fixtures.delegateMemberId,
            },
          ],
          link_documents: [],
        },
      });

      const opId = fixtureId(currentNowMs);
      const resolveSpy = vi
        .spyOn(jobsShared, "resolveNotifyConversationIds")
        .mockRejectedValueOnce(new Error("notify_resolve_boom"));
      const notifySpy = vi.spyOn(webSyncNotify, "notifyConversationChanged");

      try {
        const applyRes = await userRequest("/api/v1/tasks/apply-organization", {
          proposal_id: proposalMessageId,
          expected_list_version: 0,
          operation_id: opId,
          selection: { mode: "all" },
          approval_basis: { kind: "card" },
        });
        expect(resolveSpy).toHaveBeenCalledTimes(1);
        expect(applyRes.status).toBe(200);
        const body = (await applyRes.json()) as {
          proposal_id: string;
          operation_id: string;
          results: Array<{
            item_key: string;
            status: string;
            task_id?: string;
            job_id?: string;
          }>;
        };
        expect(body.proposal_id).toBe(proposalMessageId);
        expect(body.operation_id).toBe(opId);
        expect(body.results).toHaveLength(1);
        expect(body.results[0]).toMatchObject({
          item_key: "del-notify-fail",
          status: "applied",
        });
        expect(body.results[0]?.task_id).toBeTruthy();
        expect(body.results[0]?.job_id).toBeTruthy();
        expect(notifySpy.mock.calls.every(([, ids]) => ids.length === 0)).toBe(true);
      } finally {
        resolveSpy.mockRestore();
        notifySpy.mockRestore();
      }
    },
    testTimeout,
  );
});
