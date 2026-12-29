import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import { getJob, type JobRow } from "../src/jobs/shared";
import { newId } from "../src/settings/members";
import { createHarness, type Harness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

// U-28「即承認」設計 第5版 §8-1（Worker 単位）の統合テスト。
// 対象：approve の job_detail モード（§2.1〜§2.6）とスレッド一覧の評価是正（§2.7）。
const initial = Date.parse("2026-06-01T00:00:00.000Z");
const hookTimeout = 120_000;
const testTimeout = 60_000;

type ClaimResponse = {
  job: JobRow;
  lease_token: string;
  attempt_generation: number;
  session_plan: { mode: string };
};

type Fixture = {
  projectId: string;
  providerId: string;
  providerKey: string;
  conversationId: string;
  members: [string, string];
};

type Target = { kind: "document_revision"; document_id: string; revision: number };

describe("U-28: job_detail instant approval (worker)", () => {
  let harness: Harness;
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let appUserId: string;
  let clock = initial;

  const iso = () => new Date(clock).toISOString();
  const id = () => newId(clock);

  beforeAll(async () => {
    harness = await createHarness();
    app = createApp({ now: () => clock });
    const email = "u28-owner@example.com";
    const password = "u28-local-test-password-1234";
    const auth = createAuth(harness.env, { allowSignUp: true });
    const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Commander" } });
    appUserId = id();
    await harness.appDb
      .prepare(
        `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
         VALUES (?, ?, 'Commander', ?, ?)`,
      )
      .bind(appUserId, user.id, iso(), iso())
      .run();

    const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    expect(response.status).toBe(200);
    const session = response.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Secure-better-auth.session_token="));
    if (!session) throw new Error("Missing Better Auth session cookie");
    cookie = session.split(";", 1).join("");
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  beforeEach(() => {
    clock = initial;
  });

  function userReq(path: string, method: "GET" | "POST" | "PATCH", body?: object) {
    return app.request(
      `${PUBLIC_ORIGIN}${path}`,
      {
        method,
        headers: {
          Cookie: cookie,
          Origin: PUBLIC_ORIGIN,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      harness.env,
    );
  }

  function runnerPost(path: string, body: object) {
    return app.request(
      `${PUBLIC_ORIGIN}${path}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${RUNNER_AUTH_TOKEN}`,
        },
        body: JSON.stringify(body),
      },
      harness.env,
    );
  }

  async function seedFixture(): Promise<Fixture> {
    const db = harness.appDb;
    const projectId = id();
    const providerId = id();
    const providerKey = `codex-${providerId}`;
    const conversationId = id();
    const memberA = id();
    const memberB = id();
    const nowIso = iso();

    await db.batch([
      db
        .prepare(
          `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
           VALUES (?, 'Project U28', '', 'active', 0, ?, ?)`,
        )
        .bind(projectId, nowIso, nowIso),
      db
        .prepare(
          `INSERT INTO ai_providers (
             id, provider_key, display_name, adapter_type, is_enabled,
             supports_model_selection, supports_effort_selection, supports_custom_prompt,
             supports_usage_reporting, supports_server_session, created_at, updated_at
           ) VALUES (?, ?, 'Codex', 'codex_exec', 1, 1, 1, 1, 1, 1, ?, ?)`,
        )
        .bind(providerId, providerKey, nowIso, nowIso),
      db
        .prepare(
          `INSERT INTO ai_provider_models (
             id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled, sort_order
           ) VALUES (?, ?, 'gpt-5-codex', 'GPT-5 Codex', '["low","medium","high"]', 1, 1, 0)`,
        )
        .bind(id(), providerId),
      ...[
        [memberA, "Alpha", 10],
        [memberB, "Beta", 20],
      ].flatMap(([memberId, name, sortOrder]) => [
        db
          .prepare(
            `INSERT INTO ai_members (
               id, name, role_title, provider_id, default_model, default_effort, created_at, updated_at
             ) VALUES (?, ?, 'Worker', ?, 'gpt-5-codex', 'medium', ?, ?)`,
          )
          .bind(memberId, name, providerId, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO project_members (
               id, project_id, member_id, is_active, sort_order, created_at, updated_at
             ) VALUES (?, ?, ?, 1, ?, ?, ?)`,
          )
          .bind(id(), projectId, memberId, sortOrder, nowIso, nowIso),
      ]),
      db
        .prepare(
          `INSERT INTO conversations (id, scope_type, project_id, title, created_at, updated_at)
           VALUES (?, 'project_stream', ?, 'Main Stream', ?, ?)`,
        )
        .bind(conversationId, projectId, nowIso, nowIso),
    ]);

    return { projectId, providerId, providerKey, conversationId, members: [memberA, memberB] };
  }

  async function seedDocuments(projectId: string) {
    const db = harness.appDb;
    const baseId = id();
    const proposalId = id();
    await db.batch([
      db
        .prepare(
          `INSERT INTO documents (
          id, project_id, doc_kind, title, content_md, author_type, doc_status,
          revision, is_pinned_context, created_at, updated_at
        ) VALUES (?, ?, 'note', 'Base', '# Before', 'user', 'canonical', 2, 0, ?, ?)`,
        )
        .bind(baseId, projectId, iso(), iso()),
      db
        .prepare(
          `INSERT INTO documents (
          id, project_id, doc_kind, title, content_md, author_type, doc_status,
          base_document_id, base_document_revision, revision, is_pinned_context, created_at, updated_at
        ) VALUES (?, ?, 'note', 'Proposal', '# After', 'user', 'proposal', ?, 2, 3, 0, ?, ?)`,
        )
        .bind(proposalId, projectId, baseId, iso(), iso()),
    ]);
    const target: Target = { kind: "document_revision", document_id: proposalId, revision: 3 };
    return { baseId, proposalId, target };
  }

  async function acceptJob(conversationId: string, memberId: string, content = "タスクを実行して") {
    const messageId = id();
    const res = await userReq(`/api/v1/conversations/${conversationId}/messages`, "POST", {
      message_id: messageId,
      content_md: content,
      recipients: [{ member_id: memberId }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { job_ids: string[] };
    const jobId = body.job_ids[0];
    if (!jobId) throw new Error("Missing job_id");
    return { messageId, jobId };
  }

  async function claimJob(fixture: Fixture): Promise<ClaimResponse> {
    const res = await runnerPost("/api/v1/runner/jobs/claim", {
      runner_id: "runner-u28",
      runtime_env_id: "vm-u28",
      eligible_provider_ids: [fixture.providerKey],
    });
    expect(res.status).toBe(200);
    return (await res.json()) as ClaimResponse;
  }

  async function startJob(claim: ClaimResponse) {
    const res = await runnerPost(`/api/v1/runner/jobs/${claim.job.id}/started`, {
      lease_token: claim.lease_token,
      attempt_generation: claim.attempt_generation,
    });
    expect(res.status).toBe(200);
  }

  async function completeJob(claim: ClaimResponse, content = "完了しました") {
    const outcome = {
      mode: claim.session_plan.mode,
      provider_session_id: `sess-${claim.job.id}`,
      actual_model: "gpt-5-codex",
      actual_effort: "medium",
      usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
    };
    const payloadHash = await defaultWebCryptoSha256Hex(
      JSON.stringify({
        content_md: content,
        runtime_env_id: "vm-u28",
        session_outcome: outcome,
      }),
    );
    const res = await runnerPost(`/api/v1/runner/jobs/${claim.job.id}/complete`, {
      lease_token: claim.lease_token,
      attempt_generation: claim.attempt_generation,
      result_id: `${claim.job.id}:${claim.attempt_generation}`,
      payload_hash: payloadHash,
      payload: { content_md: content },
      session_outcome: outcome,
      runtime_env_id: "vm-u28",
    });
    expect(res.status).toBe(200);
    return res;
  }

  // 対象つきの承認依頼まで進めた waiting_approval ジョブを用意する。
  async function setupWaiting(fixture: Fixture, conversationId: string) {
    const documents = await seedDocuments(fixture.projectId);
    const { jobId } = await acceptJob(conversationId, fixture.members[0], "確認依頼");
    const claim = await claimJob(fixture);
    expect(claim.job.id).toBe(jobId);
    await startJob(claim);
    const res = await runnerPost(`/api/v1/runner/jobs/${jobId}/request-approval`, {
      lease_token: claim.lease_token,
      attempt_generation: claim.attempt_generation,
      content_md: "この内容を確認してください",
      approval_payload: { approval_target: documents.target },
    });
    expect(res.status).toBe(200);
    const job = await getJob(harness.appDb, jobId);
    expect(job?.status).toBe("waiting_approval");
    return { jobId, claim, job: job as JobRow, ...documents };
  }

  function approve(jobId: string, body: object) {
    return userReq(`/api/v1/jobs/${jobId}/approve`, "POST", body);
  }

  async function operationRow(operationId: string) {
    return harness.appDb
      .prepare(
        "SELECT command_type, request_fingerprint, response_json FROM operations WHERE app_user_id = ? AND operation_id = ?",
      )
      .bind(appUserId, operationId)
      .first<{ command_type: string; request_fingerprint: string; response_json: string }>();
  }

  async function conversationSnapshot(conversationId: string) {
    const db = harness.appDb;
    return {
      messages: (
        await db
          .prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY server_seq, id")
          .bind(conversationId)
          .all()
      ).results,
      conversation: await db
        .prepare("SELECT last_server_seq, reply_count FROM conversations WHERE id = ?")
        .bind(conversationId)
        .first<{ last_server_seq: number; reply_count: number }>(),
      jobs: (
        await db
          .prepare("SELECT id, status FROM ai_jobs WHERE conversation_id = ? ORDER BY created_at, id")
          .bind(conversationId)
          .all()
      ).results,
    };
  }

  test(
    "入力モードの排他定義：同時指定・未知の source・どちらもなしは入力エラー",
    async () => {
      const fixture = await seedFixture();
      const setup = await setupWaiting(fixture, fixture.conversationId);

      const both = await approve(setup.jobId, {
        operation_id: id(),
        approval_message_id: setup.job.message_id,
        approval_source: "job_detail",
      });
      expect(both.status).toBe(400);

      const unknownSource = await approve(setup.jobId, {
        operation_id: id(),
        approval_source: "somewhere_else",
      });
      expect(unknownSource.status).toBe(400);

      const neither = await approve(setup.jobId, { operation_id: id() });
      expect(neither.status).toBe(400);

      const job = await getJob(harness.appDb, setup.jobId);
      expect(job?.status).toBe("waiting_approval");
    },
    testTimeout,
  );

  test(
    "job_detail モードの成立：生成メッセージの会話契約・後継・監査・operations が揃う",
    async () => {
      const fixture = await seedFixture();
      const setup = await setupWaiting(fixture, fixture.conversationId);
      const before = await conversationSnapshot(fixture.conversationId);
      const operationId = id();

      const res = await approve(setup.jobId, {
        operation_id: operationId,
        approval_source: "job_detail",
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        status: string;
        job_id: string;
        successor_job_id: string;
        approval_message_id: string;
        approved_at: string;
      };
      expect(body.status).toBe("completed");
      expect(body.job_id).toBe(setup.jobId);
      expect(body.approval_message_id).toEqual(expect.any(String));
      expect(body.approval_message_id).not.toBe(setup.job.result_message_id);

      // 生成メッセージの会話契約（§2.4）
      const generated = await harness.appDb
        .prepare("SELECT * FROM messages WHERE id = ?")
        .bind(body.approval_message_id)
        .first<{
          conversation_id: string;
          project_id: string | null;
          turn_seq: number;
          sender_type: string;
          sender_member_id: string | null;
          content_md: string;
          delivery_status: string;
          job_id: string | null;
          structured_actions_json: string | null;
        }>();
      expect(generated).not.toBeNull();
      expect(generated?.conversation_id).toBe(fixture.conversationId);
      expect(generated?.project_id).toBe(fixture.projectId);
      expect(generated?.turn_seq).toBe(setup.job.turn_seq);
      expect(generated?.sender_type).toBe("user");
      expect(generated?.sender_member_id).toBeNull();
      expect(generated?.content_md).toBe("この依頼の後続作業を承認しました");
      expect(generated?.delivery_status).toBe("accepted");
      expect(generated?.job_id).toBe(setup.jobId);
      expect(JSON.parse(generated?.structured_actions_json ?? "{}")).toEqual({
        kind: "approval_grant",
        job_id: setup.jobId,
        source: "job_detail",
      });

      // 元ジョブは completed、後継は queued で message_id は承認依頼メッセージのまま（§2.4）
      const original = await getJob(harness.appDb, setup.jobId);
      expect(original?.status).toBe("completed");
      const successor = await getJob(harness.appDb, body.successor_job_id);
      expect(successor?.status).toBe("queued");
      expect(successor?.baton_source_type).toBe("user_approval");
      expect(successor?.baton_source_job_id).toBe(setup.jobId);
      expect(successor?.message_id).toBe(setup.job.result_message_id);

      // operations の保存応答は返却 body と一致する
      const op = await operationRow(operationId);
      expect(op?.command_type).toBe("approve_job");
      expect(JSON.parse(op?.response_json ?? "{}")).toEqual(body);

      // D-5b 監査の trace_id は生成メッセージ ID（§2.4）
      const audit = await harness.appDb
        .prepare(
          "SELECT trace_id FROM audit_logs WHERE event_type = 'job.approval_granted' AND target_id = ?",
        )
        .bind(setup.jobId)
        .first<{ trace_id: string | null }>();
      expect(audit?.trace_id).toBe(body.approval_message_id);

      // 採番が1つ進み、メッセージは生成分だけ増える
      const after = await conversationSnapshot(fixture.conversationId);
      expect(after.conversation?.last_server_seq).toBe((before.conversation?.last_server_seq ?? 0) + 1);
      expect(after.messages.length).toBe(before.messages.length + 1);
    },
    testTimeout,
  );

  test(
    "同一 operation_id の再送は同一応答を返し、二重のメッセージ・後継を作らない",
    async () => {
      const fixture = await seedFixture();
      const setup = await setupWaiting(fixture, fixture.conversationId);
      const operationId = id();
      const request = { operation_id: operationId, approval_source: "job_detail" };

      const first = await approve(setup.jobId, request);
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      const mid = await conversationSnapshot(fixture.conversationId);

      const replay = await approve(setup.jobId, request);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(firstBody);

      const after = await conversationSnapshot(fixture.conversationId);
      expect(after.messages.length).toBe(mid.messages.length);
      expect(after.jobs.length).toBe(mid.jobs.length);
    },
    testTimeout,
  );

  test(
    "別 operation_id での再承認は 409 invalid_state（対象失効・状態不一致時の再照合つき）",
    async () => {
      const fixture = await seedFixture();
      const setup = await setupWaiting(fixture, fixture.conversationId);
      const first = await approve(setup.jobId, {
        operation_id: id(),
        approval_source: "job_detail",
      });
      expect(first.status).toBe(200);

      const second = await approve(setup.jobId, {
        operation_id: id(),
        approval_source: "job_detail",
      });
      expect(second.status).toBe(409);
      expect(((await second.json()) as { error: string }).error).toBe("invalid_state");
    },
    testTimeout,
  );

  test(
    "対象失効時は approval_target_changed で、拒否記録を含め全書き込みが0件",
    async () => {
      const fixture = await seedFixture();
      const setup = await setupWaiting(fixture, fixture.conversationId);
      const before = await conversationSnapshot(fixture.conversationId);
      const operationId = id();

      // 提案の版を進めて保存済み対象を失効させる
      await harness.appDb
        .prepare("UPDATE documents SET revision = revision + 1 WHERE id = ?")
        .bind(setup.proposalId)
        .run();

      const res = await approve(setup.jobId, {
        operation_id: operationId,
        approval_source: "job_detail",
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe("approval_target_changed");

      expect(await operationRow(operationId)).toBeNull();
      const after = await conversationSnapshot(fixture.conversationId);
      expect(after.messages.length).toBe(before.messages.length);
      expect(after.conversation?.last_server_seq).toBe(before.conversation?.last_server_seq);
      expect(after.jobs.length).toBe(before.jobs.length);
      const job = await getJob(harness.appDb, setup.jobId);
      expect(job?.status).toBe("waiting_approval");
    },
    testTimeout,
  );

  test(
    "受入条件による確定拒否：記録され、条件復旧後の同一 ID 再送でも覆らない",
    async () => {
      const fixture = await seedFixture();
      const setup = await setupWaiting(fixture, fixture.conversationId);
      const operationId = id();
      const request = { operation_id: operationId, approval_source: "job_detail" };

      // 受入条件を壊す（メンバーをアーカイブ）
      await harness.appDb
        .prepare("UPDATE ai_members SET is_archived = 1 WHERE id = ?")
        .bind(fixture.members[0])
        .run();

      const res = await approve(setup.jobId, request);
      expect(res.status).toBe(409);
      const resBody = (await res.json()) as { error: string };
      expect(resBody.error).toBe("member_not_nominatable");

      // 確定拒否が operations に封筒形で記録されている
      const op = await operationRow(operationId);
      expect(op).not.toBeNull();
      const stored = JSON.parse(op?.response_json ?? "{}") as {
        rejection?: { error_code: string; body: { error: string } };
      };
      expect(stored.rejection?.error_code).toBe("member_not_nominatable");
      expect(stored.rejection?.body.error).toBe("member_not_nominatable");
      const job = await getJob(harness.appDb, setup.jobId);
      expect(job?.status).toBe("waiting_approval");

      // 条件を復旧しても、同一 ID には記録された確定拒否が返り、承認は成立しない
      await harness.appDb
        .prepare("UPDATE ai_members SET is_archived = 0 WHERE id = ?")
        .bind(fixture.members[0])
        .run();
      const late = await approve(setup.jobId, request);
      expect(late.status).toBe(409);
      expect(((await late.json()) as { error: string }).error).toBe("member_not_nominatable");
      const jobAfter = await getJob(harness.appDb, setup.jobId);
      expect(jobAfter?.status).toBe("waiting_approval");

      // 別の operation_id では（条件復旧後は）成立する。成功と拒否は ID ごとに排他
      const fresh = await approve(setup.jobId, {
        operation_id: id(),
        approval_source: "job_detail",
      });
      expect(fresh.status).toBe(200);
    },
    testTimeout,
  );

  test(
    "対象失効と受入条件不成立が同時に起きた場合は対象失効を優先し、拒否記録も0件",
    async () => {
      const fixture = await seedFixture();
      const setup = await setupWaiting(fixture, fixture.conversationId);
      const operationId = id();

      await harness.appDb.batch([
        harness.appDb
          .prepare("UPDATE documents SET revision = revision + 1 WHERE id = ?")
          .bind(setup.proposalId),
        harness.appDb
          .prepare("UPDATE ai_members SET is_archived = 1 WHERE id = ?")
          .bind(fixture.members[0]),
      ]);

      const res = await approve(setup.jobId, {
        operation_id: operationId,
        approval_source: "job_detail",
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe("approval_target_changed");
      expect(await operationRow(operationId)).toBeNull();
    },
    testTimeout,
  );

  test(
    "既存モード（approval_message_id 指定）の回帰：従来どおり成立する",
    async () => {
      const fixture = await seedFixture();
      const setup = await setupWaiting(fixture, fixture.conversationId);
      const operationId = id();

      const res = await approve(setup.jobId, {
        operation_id: operationId,
        approval_message_id: setup.job.message_id,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; approval_message_id: string };
      expect(body.status).toBe("completed");
      expect(body.approval_message_id).toBe(setup.job.message_id);
      // 既存モードでは生成メッセージは作られない
      const grants = await harness.appDb
        .prepare(
          "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND json_extract(structured_actions_json, '$.kind') = 'approval_grant'",
        )
        .bind(fixture.conversationId)
        .first<{ n: number }>();
      expect(grants?.n).toBe(0);
    },
    testTimeout,
  );

  // ---- §2.7 スレッド一覧の評価是正 ----

  async function createThread(fixture: Fixture): Promise<string> {
    const db = harness.appDb;
    const rootId = id();
    await db.batch([
      db
        .prepare(
          `INSERT INTO messages (
             id, conversation_id, project_id, server_seq, turn_seq, sender_type, sender_member_id,
             content_md, delivery_status, job_id, structured_actions_json, created_at, updated_at
           ) VALUES (?, ?, ?, 1, 1, 'user', NULL, 'スレッドの起点', 'accepted', NULL, NULL, ?, ?)`,
        )
        .bind(rootId, fixture.conversationId, fixture.projectId, iso(), iso()),
      db
        .prepare(
          "UPDATE conversations SET last_server_seq = 1, last_turn_seq = 1 WHERE id = ?",
        )
        .bind(fixture.conversationId),
    ]);
    const res = await userReq(`/api/v1/conversations/${fixture.conversationId}/threads`, "POST", {
      root_message_id: rootId,
    });
    expect([200, 201]).toContain(res.status);
    const body = (await res.json()) as { id: string };
    return body.id;
  }

  async function threadState(threadId: string): Promise<string> {
    const res = await userReq("/api/v1/conversations?view=thread-index-v1", "GET");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ id: string; state: string }> };
    const item = body.items.find((entry) => entry.id === threadId);
    if (!item) throw new Error("Thread missing from index");
    return item.state;
  }

  async function threadReplyCount(threadId: string): Promise<number> {
    const row = await harness.appDb
      .prepare("SELECT reply_count FROM conversations WHERE id = ?")
      .bind(threadId)
      .first<{ reply_count: number }>();
    return row?.reply_count ?? -1;
  }

  // スレッド内で対象つき承認依頼まで進め、job_detail で承認する。
  async function approveInThread(fixture: Fixture, threadId: string) {
    const setup = await setupWaiting(fixture, threadId);
    expect(await threadState(threadId)).toBe("approval");
    const res = await approve(setup.jobId, {
      operation_id: id(),
      approval_source: "job_detail",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { successor_job_id: string; approval_message_id: string };
    return { ...setup, successorJobId: body.successor_job_id, grantMessageId: body.approval_message_id };
  }

  async function claimSpecific(fixture: Fixture, jobId: string): Promise<ClaimResponse> {
    // claim は最古の claim 可能ジョブを返す。対象が取れるまで claim し、
    // 対象以外は lease を保持したまま返す（テスト内では時計が止まっている）。
    for (let attempt = 0; attempt < 4; attempt++) {
      const claim = await claimJob(fixture);
      if (claim.job.id === jobId) return claim;
    }
    throw new Error(`Job ${jobId} was not claimed`);
  }

  test(
    "§2.7 基本形：承認待ち approval → 後継受付 queued → 後継完了 complete → 通常ターン完了後も complete",
    async () => {
      const fixture = await seedFixture();
      const threadId = await createThread(fixture);
      const approved = await approveInThread(fixture, threadId);

      // 後継が queued の間は queued。返信数には生成した承認発言が数えられる（§2.7 表示対象は不変）
      // 内訳：利用者の依頼1＋承認依頼の AI 発言1＋生成した承認発言1
      expect(await threadState(threadId)).toBe("queued");
      expect(await threadReplyCount(threadId)).toBe(3);

      const successorClaim = await claimSpecific(fixture, approved.successorJobId);
      await startJob(successorClaim);
      await completeJob(successorClaim, "後続作業の結果");
      expect(await threadState(threadId)).toBe("complete");

      // その後の通常ターンが完了しても unknown に戻らない
      const { jobId: nextJobId } = await acceptJob(threadId, fixture.members[0], "次の依頼");
      const nextClaim = await claimSpecific(fixture, nextJobId);
      await startJob(nextClaim);
      await completeJob(nextClaim, "次の結果");
      expect(await threadState(threadId)).toBe("complete");
    },
    testTimeout,
  );

  test(
    "§2.7 承認待ち中に通常ターンが投稿済み：後継完了時は queued/running を維持し、通常ターン完了後に complete",
    async () => {
      const fixture = await seedFixture();
      const threadId = await createThread(fixture);
      const setup = await setupWaiting(fixture, threadId);

      // 承認待ちの間に通常ターンを投稿する（ジョブは実行待ちになる）
      const { jobId: normalJobId } = await acceptJob(threadId, fixture.members[0], "割り込みの依頼");

      const res = await approve(setup.jobId, {
        operation_id: id(),
        approval_source: "job_detail",
      });
      expect(res.status).toBe(200);
      const { successor_job_id: successorJobId } = (await res.json()) as {
        successor_job_id: string;
      };

      // claim は会話内で1件ずつしか進められないため、取れた順に完了させる。
      // どちらが先でも、片方が未処理の間は complete にならないことが §2.7 の要。
      void successorJobId;
      void normalJobId;
      const firstClaim = await claimJob(fixture);
      await startJob(firstClaim);
      await completeJob(firstClaim, "先に取れたジョブの結果");
      const intermediate = await threadState(threadId);
      expect(["queued", "running"]).toContain(intermediate);

      const secondClaim = await claimJob(fixture);
      await startJob(secondClaim);
      await completeJob(secondClaim, "残りのジョブの結果");
      expect(await threadState(threadId)).toBe("complete");
    },
    testTimeout,
  );

  test(
    "§2.7 承認後・後継完了前に通常ターンを投稿：後継完了時は queued/running、通常ターン完了後に complete",
    async () => {
      const fixture = await seedFixture();
      const threadId = await createThread(fixture);
      const approved = await approveInThread(fixture, threadId);

      const { jobId: normalJobId } = await acceptJob(threadId, fixture.members[0], "後からの依頼");
      void approved;
      void normalJobId;

      const firstClaim = await claimJob(fixture);
      await startJob(firstClaim);
      await completeJob(firstClaim, "先に取れたジョブの結果");
      const intermediate = await threadState(threadId);
      expect(["queued", "running"]).toContain(intermediate);

      const secondClaim = await claimJob(fixture);
      await startJob(secondClaim);
      await completeJob(secondClaim, "残りのジョブの結果");
      expect(await threadState(threadId)).toBe("complete");
    },
    testTimeout,
  );

  test(
    "§2.7 承認連鎖が確認できない場合は、進行中ジョブがなくなっても unknown を維持する",
    async () => {
      const fixture = await seedFixture();
      const threadId = await createThread(fixture);
      const approved = await approveInThread(fixture, threadId);

      // 生成した承認発言の連鎖マーカーを壊す（連鎖を確認できない状態を再現）
      await harness.appDb
        .prepare("UPDATE messages SET structured_actions_json = ? WHERE id = ?")
        .bind(JSON.stringify({ kind: "something_else" }), approved.grantMessageId)
        .run();

      const successorClaim = await claimSpecific(fixture, approved.successorJobId);
      await startJob(successorClaim);
      await completeJob(successorClaim, "後続作業の結果");
      expect(await threadState(threadId)).toBe("unknown");
    },
    testTimeout,
  );
});
