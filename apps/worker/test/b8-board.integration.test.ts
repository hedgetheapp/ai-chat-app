import { defaultWebCryptoSha256Hex, type HistoryMessage } from "@ai-chat-app/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { buildExpCreditStatements } from "../src/exp";
import { createApp } from "../src/index";
import { getJob, type JobRow } from "../src/jobs/shared";
import { runLeaseSweep } from "../src/jobs/sweep";
import { newId } from "../src/settings/members";
import { createHarness, type Harness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const initial = Date.parse("2026-06-01T00:00:00.000Z");
const hookTimeout = 120_000;
const testTimeout = 60_000;

type ClaimResponse = {
  job: JobRow;
  lease_token: string;
  attempt_generation: number;
  lease_expires_at: string;
  session_plan: {
    mode: string;
    provider_session_id: string | null;
    execution_session_id: string | null;
  };
  confirmed_history: Omit<HistoryMessage, "delivery_status">[];
};

type Fixture = {
  projectId: string;
  providerId: string;
  providerKey: string;
  conversationId: string;
  members: [string, string];
};

describe("T-36 B8 EXP・バトン・ボード・ジョブ詳細", () => {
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
    const email = "b8-board-owner@example.com";
    const password = "b8-board-test-password-1234";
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
           VALUES (?, 'Project B8', '', 'active', 0, ?, ?)`,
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

  async function insertMessage(
    fixture: Fixture,
    options: {
      conversationId?: string;
      senderType?: "user" | "ai_member" | "system";
      senderMemberId?: string | null;
      contentMd?: string;
    } = {},
  ) {
    const msgId = id();
    const convId = options.conversationId ?? fixture.conversationId;
    const nowIso = iso();
    await harness.appDb.batch([
      harness.appDb
        .prepare(
          `UPDATE conversations SET last_server_seq = last_server_seq + 1, updated_at = ? WHERE id = ?`,
        )
        .bind(nowIso, convId),
      harness.appDb
        .prepare(
          `INSERT INTO messages (
             id, conversation_id, project_id, server_seq, turn_seq, sender_type,
             sender_member_id, content_md, delivery_status, created_at, updated_at
           )
           SELECT ?, c.id, c.project_id, c.last_server_seq, 1, ?, ?, ?, 'completed', ?, ?
           FROM conversations c WHERE c.id = ?`,
        )
        .bind(
          msgId,
          options.senderType ?? "user",
          options.senderMemberId ?? null,
          options.contentMd ?? "承認します",
          nowIso,
          nowIso,
          convId,
        ),
    ]);
    return msgId;
  }

  async function acceptJob(fixture: Fixture, memberId: string, content = "タスクを実行して") {
    const messageId = id();
    const res = await userReq(`/api/v1/conversations/${fixture.conversationId}/messages`, "POST", {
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

  async function claimJob(fixture: Fixture, runtimeEnvId = "vm-b8"): Promise<ClaimResponse> {
    const res = await runnerPost("/api/v1/runner/jobs/claim", {
      runner_id: "runner-b8",
      runtime_env_id: runtimeEnvId,
      eligible_provider_ids: [fixture.providerKey],
    });
    expect(res.status).toBe(200);
    return (await res.json()) as ClaimResponse;
  }

  async function makeCompleteBody(
    claim: ClaimResponse,
    options: {
      content_md?: string;
      provider_session_id?: string | null;
      actual_model?: string | null;
      actual_effort?: string | null;
      runtime_env_id?: string | null;
      artifact?: {
        title: string;
        content_md: string;
        doc_status?: "draft" | "proposal" | "minutes";
        base_document_id?: string | null;
        base_document_revision?: number | null;
      };
    } = {},
  ) {
    const content = options.content_md ?? "完了しました";
    const runtimeEnvId = options.runtime_env_id ?? "vm-b8";
    const outcome = {
      mode: claim.session_plan.mode,
      provider_session_id: options.provider_session_id ?? `sess-${claim.job.id}`,
      actual_model: options.actual_model ?? "gpt-5-codex",
      actual_effort: options.actual_effort ?? "medium",
      usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
    };
    const artifact = options.artifact
      ? {
          title: options.artifact.title,
          content_md: options.artifact.content_md,
          doc_status: options.artifact.doc_status ?? "draft",
          base_document_id: options.artifact.base_document_id ?? null,
          base_document_revision: options.artifact.base_document_revision ?? null,
        }
      : undefined;
    const hashInput: Record<string, unknown> = {
      content_md: content,
      runtime_env_id: runtimeEnvId,
      session_outcome: outcome,
    };
    if (artifact) hashInput.artifact = artifact;
    const payloadHash = await defaultWebCryptoSha256Hex(JSON.stringify(hashInput));
    return {
      lease_token: claim.lease_token,
      attempt_generation: claim.attempt_generation,
      result_id: `${claim.job.id}:${claim.attempt_generation}`,
      payload_hash: payloadHash,
      payload: {
        content_md: content,
        ...(artifact ? { artifact } : {}),
      },
      session_outcome: outcome,
      runtime_env_id: runtimeEnvId,
    };
  }

  async function getMemberStats(memberId: string) {
    return harness.appDb
      .prepare(
        `SELECT rpg_level, rpg_exp, rpg_frame_tier, total_active_sec,
                completed_tasks_count, created_docs_count
         FROM ai_members WHERE id = ?`,
      )
      .bind(memberId)
      .first<{
        rpg_level: number;
        rpg_exp: number;
        rpg_frame_tier: string;
        total_active_sec: number;
        completed_tasks_count: number;
        created_docs_count: number;
      }>();
  }

  async function getCommanderStats() {
    return harness.appDb
      .prepare("SELECT commander_level, commander_exp FROM app_users WHERE id = ?")
      .bind(appUserId)
      .first<{ commander_level: number; commander_exp: number }>();
  }

  async function getExpEvents(targetId?: string) {
    const query = targetId
      ? harness.appDb
          .prepare("SELECT * FROM exp_events WHERE target_id = ? ORDER BY created_at, id")
          .bind(targetId)
      : harness.appDb.prepare("SELECT * FROM exp_events ORDER BY created_at, id");
    return (await query.all()).results;
  }

  test(
    "P-03 / Q-06: 結果確定の EXP・文書作成・再送冪等・旧世代遅着・並行確定・0秒区別",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;

      // 1. 通常完了（600秒 = +2ボーナス -> 12 EXP）＋新規文書作成（+15 EXP, created_docs_count +1）
      const { jobId } = await acceptJob(fixture, memberA, "レポート作成");
      const gen1 = await claimJob(fixture);
      expect(gen1.job.id).toBe(jobId);
      expect(
        (
          await runnerPost(`/api/v1/runner/jobs/${jobId}/started`, {
            lease_token: gen1.lease_token,
            attempt_generation: gen1.attempt_generation,
          })
        ).status,
      ).toBe(200);

      // lease 失効させて gen2 で再 claim -> gen1 は旧世代になる
      clock += 65_000;
      const gen2 = await claimJob(fixture);
      expect(gen2.job.id).toBe(jobId);
      expect(gen2.attempt_generation).toBe(2);
      // B8 §4.1: 再 claim でも初回 started_at が保持される
      expect(gen2.job.started_at).toBe(new Date(initial).toISOString());

      // さらに 535秒進める（合計 600秒経過）
      clock += 535_000;

      // 旧世代 gen1 の遅着 complete -> 409、EXP・時間・文書すべて差分 0
      const staleBody = await makeCompleteBody(gen1, {
        content_md: "stale",
        artifact: { title: "Stale Doc", content_md: "nope" },
      });
      const staleRes = await runnerPost(`/api/v1/runner/jobs/${jobId}/complete`, staleBody);
      expect(staleRes.status).toBe(409);
      expect(await getMemberStats(memberA)).toEqual({
        rpg_level: 1,
        rpg_exp: 0,
        rpg_frame_tier: "bronze",
        total_active_sec: 0,
        completed_tasks_count: 0,
        created_docs_count: 0,
      });

      // gen2 の並行 complete（勝者1回分のみ計上、敗者差分 0）
      const winBody = await makeCompleteBody(gen2, {
        content_md: "完成レポート",
        artifact: { title: "B8 Report", content_md: "# Report\n\nBody" },
      });
      const [r1, r2] = await Promise.all([
        runnerPost(`/api/v1/runner/jobs/${jobId}/complete`, winBody),
        runnerPost(`/api/v1/runner/jobs/${jobId}/complete`, winBody),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);

      // 確定応答喪失後の再送も二重計上しない
      const replayRes = await runnerPost(`/api/v1/runner/jobs/${jobId}/complete`, winBody);
      expect(replayRes.status).toBe(200);

      // job_completed(10 + floor(600/300) = 12) + doc_created(15) = 27 EXP, total_active_sec = 600
      const statsAfter = await getMemberStats(memberA);
      expect(statsAfter).toEqual({
        rpg_level: 1,
        rpg_exp: 27,
        rpg_frame_tier: "bronze",
        total_active_sec: 600,
        completed_tasks_count: 0,
        created_docs_count: 1,
      });
      const events = await getExpEvents(memberA);
      expect(events).toHaveLength(2);
      const jobAfter = await getJob(harness.appDb, jobId);
      expect(jobAfter?.actual_sec).toBe(600);

      // Q-06: 同一一意キーの EXP ヘルパー再適用で全差分 0（新規行 ID 発行でも競合で挿入されず残高・Lv・カウンタ不変）
      const dupStmts = buildExpCreditStatements(
        harness.appDb,
        [
          {
            target_type: "ai_member",
            target_id: memberA,
            event_type: "job_completed",
            exp_delta: 12,
            source_ref_type: "ai_job",
            source_ref_id: jobId,
          },
        ],
        iso(),
      );
      await harness.appDb.batch(dupStmts);
      expect(await getMemberStats(memberA)).toEqual(statsAfter);
      expect(await getExpEvents(memberA)).toHaveLength(2);

      // 2. 実績 0 秒と未計測（NULL）の区別
      const { jobId: zeroJobId } = await acceptJob(fixture, memberA, "即時完了");
      const zeroClaim = await claimJob(fixture);
      expect(
        (
          await runnerPost(`/api/v1/runner/jobs/${zeroJobId}/started`, {
            lease_token: zeroClaim.lease_token,
            attempt_generation: zeroClaim.attempt_generation,
          })
        ).status,
      ).toBe(200);
      // 同一時刻で complete -> actual_sec === 0（NULL ではない）
      const zeroComplete = await runnerPost(
        `/api/v1/runner/jobs/${zeroJobId}/complete`,
        await makeCompleteBody(zeroClaim, { content_md: "0秒完了" }),
      );
      expect(zeroComplete.status).toBe(200);
      expect((await getJob(harness.appDb, zeroJobId))?.actual_sec).toBe(0);

      // 未開始でキャンセル -> actual_sec === null
      const { jobId: unstartedJobId } = await acceptJob(fixture, memberA, "未開始取消");
      const cancelRes = await userReq(`/api/v1/jobs/${unstartedJobId}/cancel`, "POST");
      expect(cancelRes.status).toBe(200);
      expect((await getJob(harness.appDb, unstartedJobId))?.actual_sec).toBeNull();
    },
    testTimeout,
  );

  test(
    "P-03: 停止と結果の競合で先に確定した側が勝ち、敗者は差分 0",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;

      const { jobId } = await acceptJob(fixture, memberA, "競合テスト");
      const claim = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${jobId}/started`, {
        lease_token: claim.lease_token,
        attempt_generation: claim.attempt_generation,
      });
      clock += 30_000;

      // 取消要求が先行 -> complete は 409、EXP 未計上
      const cancelReq = await userReq(`/api/v1/jobs/${jobId}/cancel`, "POST");
      expect(cancelReq.status).toBe(200);

      const completeRes = await runnerPost(
        `/api/v1/runner/jobs/${jobId}/complete`,
        await makeCompleteBody(claim),
      );
      expect(completeRes.status).toBe(409);
      expect((await getMemberStats(memberA))?.rpg_exp).toBe(0);

      // Runner が /cancelled を報告 -> actual_sec=30、total_active_sec=30、job_completed EXP は発行されない
      const cancelledRes = await runnerPost(`/api/v1/runner/jobs/${jobId}/cancelled`, {
        lease_token: claim.lease_token,
        attempt_generation: claim.attempt_generation,
        partial_content_md: "途中出力テキスト",
      });
      expect(cancelledRes.status).toBe(200);
      expect((await getJob(harness.appDb, jobId))?.actual_sec).toBe(30);
      expect(await getMemberStats(memberA)).toMatchObject({
        rpg_exp: 0,
        total_active_sec: 30,
      });
    },
    testTimeout,
  );

  test(
    "バトン（handoff 入り→確定／ホップ上限超過／受付不可）と時間固定・EXP 計上",
    async () => {
      const fixture = await seedFixture();
      const [memberA, memberB] = fixture.members;

      const { jobId } = await acceptJob(fixture, memberA, "分析して Beta に渡して");
      const claim = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${jobId}/started`, {
        lease_token: claim.lease_token,
        attempt_generation: claim.attempt_generation,
      });
      clock += 300_000; // 300秒経過

      // handoff 入り -> 区間終了（actual_sec=300, total_active_sec=300）、lease 解放、EXP 未計上
      const handoffRes = await runnerPost(`/api/v1/runner/jobs/${jobId}/handoff`, {
        lease_token: claim.lease_token,
        attempt_generation: claim.attempt_generation,
        target_member_id: memberB,
        content_md: "一次分析完了。Beta に引き継ぎます。",
        successor_prompt: "この一次分析をもとに仕上げてください。",
      });
      expect(handoffRes.status).toBe(200);
      const handoffJob = await getJob(harness.appDb, jobId);
      expect(handoffJob?.status).toBe("handoff");
      expect(handoffJob?.lease_token).toBeNull();
      expect(handoffJob?.actual_sec).toBe(300);
      const handoffEndedAt = handoffJob?.ended_at;
      expect(await getMemberStats(memberA)).toMatchObject({
        rpg_exp: 0,
        total_active_sec: 300,
      });

      // 引き継ぎ確定までさらに 120秒待つ -> 計測時間は増えない
      clock += 120_000;

      // 引き継ぎ先メンバーが一時無効の場合、確定自体が失敗し元ジョブは handoff のまま
      await harness.appDb
        .prepare("UPDATE project_members SET is_active = 0 WHERE project_id = ? AND member_id = ?")
        .bind(fixture.projectId, memberB)
        .run();
      const blockedRes = await userReq(`/api/v1/jobs/${jobId}/confirm-handoff`, "POST");
      expect(blockedRes.status).toBe(409);
      expect((await getJob(harness.appDb, jobId))?.status).toBe("handoff");

      // 再有効化して確定
      await harness.appDb
        .prepare("UPDATE project_members SET is_active = 1 WHERE project_id = ? AND member_id = ?")
        .bind(fixture.projectId, memberB)
        .run();
      const confirmRes = await userReq(`/api/v1/jobs/${jobId}/confirm-handoff`, "POST");
      expect(confirmRes.status).toBe(200);
      const confirmed = (await confirmRes.json()) as {
        status: string;
        successor_job_id: string;
      };
      expect(confirmed.status).toBe("completed");
      expect(confirmed.successor_job_id).toBeTruthy();

      // 再送（既に completed）は 409
      expect((await userReq(`/api/v1/jobs/${jobId}/confirm-handoff`, "POST")).status).toBe(409);

      // 元ジョブの ended_at・actual_sec は handoff 入り時点のまま固定、total_active_sec も増えない
      const finalJob = await getJob(harness.appDb, jobId);
      expect(finalJob?.ended_at).toBe(handoffEndedAt);
      expect(finalJob?.actual_sec).toBe(300);
      // EXP: job_completed(10 + floor(300/300) = 11) + handoff(5) = 16
      expect(await getMemberStats(memberA)).toMatchObject({
        rpg_exp: 16,
        total_active_sec: 300,
      });

      // 後継ジョブのバトン記録確認
      const successor = await getJob(harness.appDb, confirmed.successor_job_id);
      expect(successor).toMatchObject({
        status: "queued",
        target_member_id: memberB,
        baton_source_type: "ai_handoff",
        baton_source_member_id: memberA,
        baton_source_job_id: jobId,
        baton_hop_count: 1,
        baton_max_hops: 5,
      });

      // ホップ上限超過：baton_hop_count = baton_max_hops の handoff を確定すると failed(BATON_HOP_LIMIT)、後継なし・EXP なし
      await harness.appDb
        .prepare("UPDATE ai_jobs SET baton_hop_count = 5 WHERE id = ?")
        .bind(confirmed.successor_job_id)
        .run();
      const hopClaim = await claimJob(fixture);
      expect(hopClaim.job.id).toBe(confirmed.successor_job_id);
      await runnerPost(`/api/v1/runner/jobs/${hopClaim.job.id}/handoff`, {
        lease_token: hopClaim.lease_token,
        attempt_generation: hopClaim.attempt_generation,
        target_member_id: memberA,
        content_md: "さらに引き継ぎ",
        successor_prompt: "次へ",
      });
      const limitRes = await userReq(`/api/v1/jobs/${hopClaim.job.id}/confirm-handoff`, "POST");
      expect(limitRes.status).toBe(200);
      expect(await limitRes.json()).toEqual({
        status: "failed",
        error_code: "BATON_HOP_LIMIT",
        successor_job_id: null,
      });
      expect((await getMemberStats(memberB))?.rpg_exp).toBe(0);
    },
    testTimeout,
  );

  test(
    "D-05 (D-5a / D-5b) & P-03: 承認遷移・別 operation_id 再送防止・独立計測区間・監査読み戻し・却下",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;
      const beforeCommander = await getCommanderStats();
      const startCommanderExp = beforeCommander?.commander_exp ?? 0;

      // 1. 承認依頼 -> 承認確定
      const { jobId } = await acceptJob(fixture, memberA, "外部操作の承認依頼");
      const claim = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${jobId}/started`, {
        lease_token: claim.lease_token,
        attempt_generation: claim.attempt_generation,
      });
      clock += 45_000;
      const reqApproval = await runnerPost(`/api/v1/runner/jobs/${jobId}/request-approval`, {
        lease_token: claim.lease_token,
        attempt_generation: claim.attempt_generation,
        content_md: "外部 API を呼び出してよいですか？",
        approval_payload: { action: "deploy", target: "staging" },
      });
      expect(reqApproval.status).toBe(200);

      clock += 10_000;
      const opId1 = id();
      const approvalMsgId = await insertMessage(fixture, { contentMd: "承認します" });
      const approveRes = await userReq(`/api/v1/jobs/${jobId}/approve`, "POST", {
        operation_id: opId1,
        approval_message_id: approvalMsgId,
      });
      expect(approveRes.status).toBe(200);
      const approved = (await approveRes.json()) as {
        status: string;
        successor_job_id: string;
        approval_message_id: string;
        approved_at: string;
      };
      expect(approved.status).toBe("completed");
      expect(approved.approval_message_id).toBe(approvalMsgId);

      // 同一 operation_id 再送 -> 冪等 200、EXP 増えない
      const sameOpReplay = await userReq(`/api/v1/jobs/${jobId}/approve`, "POST", {
        operation_id: opId1,
        approval_message_id: approvalMsgId,
      });
      expect(sameOpReplay.status).toBe(200);

      // P-03: 別 operation_id での再承認 -> 409、EXP 再計上なし
      const diffOpRes = await userReq(`/api/v1/jobs/${jobId}/approve`, "POST", {
        operation_id: id(),
        approval_message_id: approvalMsgId,
      });
      expect(diffOpRes.status).toBe(409);

      // I-01: EXP は AI: job_completed(10 + floor(45/300) = 10) + approval_granted(5) = 15, 本人 +10
      expect((await getMemberStats(memberA))?.rpg_exp).toBe(15);
      expect((await getCommanderStats())?.commander_exp).toBe(startCommanderExp + 10);

      // D-5b: ジョブ詳細 API から承認最小記録が読み戻せる
      const detailRes = await userReq(`/api/v1/jobs/${jobId}`, "GET");
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        job: { approval_payload: unknown; timing: { actual_sec: number } };
        approval_record: {
          approval_message_id: string;
          approved_at: string;
          successor_job_id: string;
        } | null;
        successor_jobs: Array<{ id: string }>;
      };
      expect(detail.job.approval_payload).toEqual({ action: "deploy", target: "staging" });
      expect(detail.job.timing.actual_sec).toBe(45);
      expect(detail.approval_record).toMatchObject({
        approval_message_id: approvalMsgId,
        approved_at: approved.approved_at,
        successor_job_id: approved.successor_job_id,
      });
      expect(detail.successor_jobs.map((j) => j.id)).toEqual([approved.successor_job_id]);

      // D-5a: 後継ジョブは新規ジョブ（manual_review_on_unknown）で計測区間が独立する
      const succClaim = await claimJob(fixture);
      expect(succClaim.job.id).toBe(approved.successor_job_id);
      expect(succClaim.job.retry_policy).toBe("manual_review_on_unknown");
      expect(succClaim.job.baton_source_type).toBe("user_approval");
      expect(succClaim.job.started_at).toBeNull();
      clock += 5_000;
      await runnerPost(`/api/v1/runner/jobs/${succClaim.job.id}/started`, {
        lease_token: succClaim.lease_token,
        attempt_generation: succClaim.attempt_generation,
      });
      clock += 20_000;
      await runnerPost(
        `/api/v1/runner/jobs/${succClaim.job.id}/complete`,
        await makeCompleteBody(succClaim, { content_md: "承認後実行完了" }),
      );
      expect((await getJob(harness.appDb, succClaim.job.id))?.actual_sec).toBe(20);
      expect((await getMemberStats(memberA))?.total_active_sec).toBe(65); // 45 + 20

      // 2. 却下：元ジョブは cancelled、後継なし・EXP なし
      const { jobId: rejectJobId } = await acceptJob(fixture, memberA, "却下される承認依頼");
      const rejClaim = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${rejectJobId}/request-approval`, {
        lease_token: rejClaim.lease_token,
        attempt_generation: rejClaim.attempt_generation,
        content_md: "確認してください",
        approval_payload: { action: "delete" },
      });
      const beforeRejectExp = (await getMemberStats(memberA))?.rpg_exp ?? 0;
      const beforeRejectCommander = (await getCommanderStats())?.commander_exp ?? 0;
      const rejectRes = await userReq(`/api/v1/jobs/${rejectJobId}/reject`, "POST", {
        operation_id: id(),
      });
      expect(rejectRes.status).toBe(200);
      expect((await getJob(harness.appDb, rejectJobId))?.status).toBe("cancelled");
      expect((await getMemberStats(memberA))?.rpg_exp).toBe(beforeRejectExp);
      expect((await getCommanderStats())?.commander_exp).toBe(beforeRejectCommander);
    },
    testTimeout,
  );

  test(
    "時間計測（fail 終端・スイープ）と手動タスク初回完了の commander EXP",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;

      // 1. fail 終端（恒久エラー）で actual_sec と total_active_sec が確定
      const { jobId: failJobId } = await acceptJob(fixture, memberA, "失敗するジョブ");
      const failClaim = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${failJobId}/started`, {
        lease_token: failClaim.lease_token,
        attempt_generation: failClaim.attempt_generation,
      });
      clock += 15_000;
      const failRes = await runnerPost(`/api/v1/runner/jobs/${failJobId}/fail`, {
        lease_token: failClaim.lease_token,
        attempt_generation: failClaim.attempt_generation,
        error_code: "PROVIDER_CONFIG_INVALID",
        error_message: "bad config",
      });
      expect(failRes.status).toBe(200);
      expect((await getJob(harness.appDb, failJobId))?.actual_sec).toBe(15);
      expect((await getMemberStats(memberA))?.total_active_sec).toBe(15);

      // 2. リース切れスイープ（最終試行）で actual_sec と total_active_sec が確定
      const { jobId: sweepJobId } = await acceptJob(fixture, memberA, "スイープ対象");
      await harness.appDb
        .prepare("UPDATE ai_jobs SET max_attempts = 1 WHERE id = ?")
        .bind(sweepJobId)
        .run();
      const sweepClaim = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${sweepJobId}/started`, {
        lease_token: sweepClaim.lease_token,
        attempt_generation: sweepClaim.attempt_generation,
      });
      clock += 70_000;
      const sweepRes = await runLeaseSweep(harness.appDb, { now: () => clock });
      expect(sweepRes.processed).toBe(1);
      expect((await getJob(harness.appDb, sweepJobId))?.actual_sec).toBe(70);
      expect((await getMemberStats(memberA))?.total_active_sec).toBe(85); // 15 + 70

      // 3. 手動タスク完了（PATCH）で初回のみ commander_exp +20、再オープン→再完了は増えない
      const beforeCmd = (await getCommanderStats())?.commander_exp ?? 0;
      const createTaskRes = await userReq("/api/v1/tasks", "POST", {
        operation_id: id(),
        title: "本人タスク",
        scheduled_date: "2026-06-01",
        expected_list_version: 0,
      });
      expect(createTaskRes.status).toBe(201);
      const createdTask = (
        (await createTaskRes.json()) as { task: { id: string; revision: number } }
      ).task;

      const doneRes = await userReq(`/api/v1/tasks/${createdTask.id}`, "PATCH", {
        expected_revision: createdTask.revision,
        status: "done",
      });
      expect(doneRes.status).toBe(200);
      const rev2 = ((await doneRes.json()) as { task: { revision: number } }).task.revision;
      expect((await getCommanderStats())?.commander_exp).toBe(beforeCmd + 20);

      // 再オープン -> 再度 done にしても増えない
      const reopenRes = await userReq(`/api/v1/tasks/${createdTask.id}`, "PATCH", {
        expected_revision: rev2,
        status: "todo",
      });
      expect(reopenRes.status).toBe(200);
      const rev3 = ((await reopenRes.json()) as { task: { revision: number } }).task.revision;
      const redoneRes = await userReq(`/api/v1/tasks/${createdTask.id}`, "PATCH", {
        expected_revision: rev3,
        status: "done",
      });
      expect(redoneRes.status).toBe(200);
      expect((await getCommanderStats())?.commander_exp).toBe(beforeCmd + 20);
    },
    testTimeout,
  );

  test(
    "ボード読取 API: 列順・履歴列・グループ配置・完了7日20件・続き取得・要対応総数・Runner 状態",
    async () => {
      const fixture = await seedFixture();
      const [memberA, memberB] = fixture.members;
      const db = harness.appDb;
      const nowIso = iso();

      // 履歴列メンバー C（無効配属・カードあり）と D（無効配属・カードなし -> 表示されない）
      const memberC = id();
      const memberD = id();
      await db.batch([
        db
          .prepare(
            `INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
             VALUES (?, 'HistoryC', ?, ?, ?)`,
          )
          .bind(memberC, fixture.providerId, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO project_members (id, project_id, member_id, is_active, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, 0, 5, ?, ?)`,
          )
          .bind(id(), fixture.projectId, memberC, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
             VALUES (?, 'HiddenD', ?, ?, ?)`,
          )
          .bind(memberD, fixture.providerId, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO project_members (id, project_id, member_id, is_active, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, 0, 6, ?, ?)`,
          )
          .bind(id(), fixture.projectId, memberD, nowIso, nowIso),
      ]);

      // 起点メッセージを用意して memberA に完了ジョブ 22件（直近7日内）＋3件（10日前）＋要対応2件を投入
      const msgId = id();
      await db
        .prepare(
          `INSERT INTO messages (id, conversation_id, project_id, server_seq, turn_seq, sender_type, content_md, delivery_status, created_at, updated_at)
           VALUES (?, ?, ?, 1, 1, 'user', 'ボード確認用メッセージ', 'accepted', ?, ?)`,
        )
        .bind(msgId, fixture.conversationId, fixture.projectId, nowIso, nowIso)
        .run();

      const completedStmts: D1PreparedStatement[] = [];
      for (let i = 0; i < 22; i++) {
        const ts = new Date(clock - i * 60_000).toISOString();
        completedStmts.push(
          db
            .prepare(
              `INSERT INTO ai_jobs (
                 id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
                 target_member_id, provider_id, effective_config_hash, job_type, status,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'h', 'chat_reply', 'completed', ?, ?)`,
            )
            .bind(
              `job-recent-${String(i).padStart(2, "0")}`,
              msgId,
              fixture.projectId,
              fixture.conversationId,
              msgId,
              memberA,
              fixture.providerId,
              ts,
              ts,
            ),
        );
      }
      for (let i = 0; i < 3; i++) {
        const oldTs = new Date(clock - (10 + i) * 24 * 60 * 60 * 1000).toISOString();
        completedStmts.push(
          db
            .prepare(
              `INSERT INTO ai_jobs (
                 id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
                 target_member_id, provider_id, effective_config_hash, job_type, status,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'h', 'chat_reply', 'completed', ?, ?)`,
            )
            .bind(
              `job-old-${i}`,
              msgId,
              fixture.projectId,
              fixture.conversationId,
              msgId,
              memberA,
              fixture.providerId,
              oldTs,
              oldTs,
            ),
        );
      }
      // 要対応2件（waiting_approval + failed）
      completedStmts.push(
        db
          .prepare(
            `INSERT INTO ai_jobs (
               id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
               target_member_id, provider_id, effective_config_hash, job_type, status,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'h', 'chat_reply', 'waiting_approval', ?, ?)`,
          )
          .bind(
            "job-wait-app",
            msgId,
            fixture.projectId,
            fixture.conversationId,
            msgId,
            memberA,
            fixture.providerId,
            nowIso,
            nowIso,
          ),
        db
          .prepare(
            `INSERT INTO ai_jobs (
               id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
               target_member_id, provider_id, effective_config_hash, job_type, status,
               error_code, error_message, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'h', 'chat_reply', 'failed', 'CLI_TIMEOUT', 'timed out', ?, ?)`,
          )
          .bind(
            "job-failed-1",
            msgId,
            fixture.projectId,
            fixture.conversationId,
            msgId,
            memberA,
            fixture.providerId,
            nowIso,
            nowIso,
          ),
        // 履歴列 C の未紐づけ AI タスク（deferred -> waiting グループ、ラベル「延期」）
        db
          .prepare(
            `INSERT INTO tasks (
               id, owner_type, owner_member_id, project_id, title, status, created_at, updated_at
             ) VALUES (?, 'ai_member', ?, ?, '延期タスク', 'deferred', ?, ?)`,
          )
          .bind("task-deferred-c", memberC, fixture.projectId, nowIso, nowIso),
      );
      await db.batch(completedStmts);

      // 存在しないプロジェクトは 404
      expect((await userReq("/api/v1/projects/nonexistent/board", "GET")).status).toBe(404);

      // ボード取得
      const boardRes = await userReq(`/api/v1/projects/${fixture.projectId}/board`, "GET");
      expect(boardRes.status).toBe(200);
      const board = (await boardRes.json()) as {
        action_required_total: number;
        runner_indicator: { status: string; label: string };
        columns: Array<{
          member_id: string;
          is_history_column: boolean;
          action_required_count: number;
          groups: Record<
            string,
            {
              cards: Array<{ card_key: string; status_label: string }>;
              total_count: number;
              omitted_count: number;
              has_more: boolean;
              next_cursor: string | null;
              older_count?: number;
            }
          >;
        }>;
      };

      // 列順：有効メンバー A(10), B(20) が先、履歴列 C が後方、カード0件の無効メンバー D は含まれない
      expect(board.columns.map((col) => [col.member_id, col.is_history_column])).toEqual([
        [memberA, false],
        [memberB, false],
        [memberC, true],
      ]);
      expect(board.action_required_total).toBe(2);
      expect(board.columns[0]?.action_required_count).toBe(2);

      // 完了グループ：全期間から先頭20件、省略5件（直近超過2件＋7日より前3件）
      const completedGroup = board.columns[0]?.groups.completed;
      expect(completedGroup?.cards).toHaveLength(20);
      expect(completedGroup?.total_count).toBe(25);
      expect(completedGroup?.omitted_count).toBe(5);
      expect(completedGroup?.older_count).toBe(3);
      expect(completedGroup?.has_more).toBe(true);
      expect(completedGroup?.next_cursor).toBeTruthy();

      // 履歴列 C の deferred タスクは waiting グループに配置され「延期」表示
      expect(board.columns[2]?.groups.waiting?.cards[0]).toMatchObject({
        card_key: "task-deferred-c",
        status_label: "延期",
      });

      // 続き取得（カーソルページネーション）：残りの5件（直近2件＋7日より前3件）を重複・欠落なく取得
      const seenKeys = new Set(completedGroup?.cards.map((c) => c.card_key));
      let cursor = completedGroup?.next_cursor ?? null;
      while (cursor) {
        const nextRes = await userReq(
          `/api/v1/projects/${fixture.projectId}/board/cards?member_id=${memberA}&group=completed&cursor=${encodeURIComponent(cursor)}&limit=3`,
          "GET",
        );
        expect(nextRes.status).toBe(200);
        const page = (await nextRes.json()) as {
          cards: Array<{ card_key: string }>;
          has_more: boolean;
          next_cursor: string | null;
        };
        for (const card of page.cards) {
          expect(seenKeys.has(card.card_key)).toBe(false);
          seenKeys.add(card.card_key);
        }
        cursor = page.next_cursor;
      }
      expect(seenKeys.size).toBe(25);
      expect(seenKeys.has("job-old-2")).toBe(true);

      // Runner インジケータ：未登録時は「取得不可」-> heartbeat 送信で「接続中」-> 200秒経過で「期限切れでオフライン」
      expect(board.runner_indicator.status).toBe("unavailable");
      await runnerPost("/api/v1/runner/heartbeat", {
        runner_id: "runner-b8",
        host_label: "vm-1",
        boot_id: "boot-1",
        ws_connected: true,
        active_jobs_count: 0,
      });
      const onlineBoard = (await (
        await userReq(`/api/v1/projects/${fixture.projectId}/board`, "GET")
      ).json()) as { runner_indicator: { status: string } };
      expect(onlineBoard.runner_indicator.status).toBe("online");

      clock += 200_000;
      const offlineBoard = (await (
        await userReq(`/api/v1/projects/${fixture.projectId}/board`, "GET")
      ).json()) as { runner_indicator: { status: string } };
      expect(offlineBoard.runner_indicator.status).toBe("offline");

      // アーカイブ済みプロジェクトでもボード読取可
      await db
        .prepare("UPDATE projects SET status = 'archived' WHERE id = ?")
        .bind(fixture.projectId)
        .run();
      expect((await userReq(`/api/v1/projects/${fixture.projectId}/board`, "GET")).status).toBe(
        200,
      );
    },
    testTimeout,
  );

  test(
    "ジョブ詳細 API: セッション状態5段判定・同一セッション actual_sec 合計・到達履歴・404",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;
      const db = harness.appDb;

      expect((await userReq("/api/v1/jobs/nonexistent-job", "GET")).status).toBe(404);

      // セッションを共有する2ジョブを完了（actual_sec: 100 + 50 = 150）
      const { jobId: job1Id } = await acceptJob(fixture, memberA, "1ターン目");
      const claim1 = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${job1Id}/started`, {
        lease_token: claim1.lease_token,
        attempt_generation: claim1.attempt_generation,
      });
      clock += 100_000;
      await runnerPost(
        `/api/v1/runner/jobs/${job1Id}/complete`,
        await makeCompleteBody(claim1, {
          content_md: "1ターン目回答",
          provider_session_id: "prov-sess-shared",
        }),
      );

      const { jobId: job2Id } = await acceptJob(fixture, memberA, "2ターン目");
      const claim2 = await claimJob(fixture);
      expect(claim2.session_plan.mode).toBe("reuse_provider_session");
      await runnerPost(`/api/v1/runner/jobs/${job2Id}/started`, {
        lease_token: claim2.lease_token,
        attempt_generation: claim2.attempt_generation,
      });

      // 実行中（in_flight_job_id が running）-> session_state = 'running'
      const runningDetail = (await (await userReq(`/api/v1/jobs/${job2Id}`, "GET")).json()) as {
        execution_session: { session_state: string; app_measured_total_sec: number | null };
      };
      expect(runningDetail.execution_session.session_state).toBe("running");

      clock += 50_000;
      await runnerPost(
        `/api/v1/runner/jobs/${job2Id}/complete`,
        await makeCompleteBody(claim2, {
          content_md: "2ターン目回答",
          provider_session_id: "prov-sess-shared",
        }),
      );

      // 完了後（clean、実行中・待機中なし）-> session_state = 'resumable', app_measured_total_sec = 150
      const resumableDetail = (await (await userReq(`/api/v1/jobs/${job2Id}`, "GET")).json()) as {
        execution_session: {
          id: string;
          session_state: string;
          app_measured_total_sec: number | null;
          committed_turn_count: number;
        };
      };
      expect(resumableDetail.execution_session).toMatchObject({
        session_state: "resumable",
        app_measured_total_sec: 150,
        committed_turn_count: 2,
      });
      const sessionId = resumableDetail.execution_session.id;

      // 待機中（clean かつ queued ジョブあり）-> 'waiting' が 'resumable' より優先
      await acceptJob(fixture, memberA, "3ターン目待機");
      const waitingDetail = (await (await userReq(`/api/v1/jobs/${job2Id}`, "GET")).json()) as {
        execution_session: { session_state: string };
      };
      expect(waitingDetail.execution_session.session_state).toBe("waiting");

      // 要確認（dirty_uncommitted）-> 'needs_review'
      await db
        .prepare(
          "UPDATE ai_execution_sessions SET continuity_state = 'dirty_uncommitted', invalidated_reason = 'cancelled' WHERE id = ?",
        )
        .bind(sessionId)
        .run();
      const reviewDetail = (await (await userReq(`/api/v1/jobs/${job2Id}`, "GET")).json()) as {
        execution_session: { session_state: string; session_state_reason: string | null };
      };
      expect(reviewDetail.execution_session).toMatchObject({
        session_state: "needs_review",
        session_state_reason: "cancelled",
      });

      // 終了（expired）-> 'closed'
      await db
        .prepare("UPDATE ai_execution_sessions SET continuity_state = 'expired' WHERE id = ?")
        .bind(sessionId)
        .run();
      const closedDetail = (await (await userReq(`/api/v1/jobs/${job2Id}`, "GET")).json()) as {
        execution_session: { session_state: string };
      };
      expect(closedDetail.execution_session.session_state).toBe("closed");
    },
    testTimeout,
  );

  // =========================================================================
  // レビュー往復1 回帰テスト（I-01, I-02, I-03, I-04, C-02, C-04, C-06, M-01, M-02 等）
  // =========================================================================

  test(
    "I-01 & C-01/C-07: 承認の全効果（元ジョブ completed・後継1件・job_completed を含む両対象 EXP・監査・operations）",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;
      const beforeCommander = await getCommanderStats();
      const startCommanderExp = beforeCommander?.commander_exp ?? 0;

      const { jobId } = await acceptJob(fixture, memberA, "承認全効果テスト");
      const claim = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${jobId}/started`, {
        lease_token: claim.lease_token,
        attempt_generation: claim.attempt_generation,
      });
      // 600秒実行 -> job_completed = 10 + min(5, floor(600/300)) = 12
      clock += 600_000;
      const reqApproval = await runnerPost(`/api/v1/runner/jobs/${jobId}/request-approval`, {
        lease_token: claim.lease_token,
        attempt_generation: claim.attempt_generation,
        content_md: "本番デプロイの承認をお願いします",
        approval_payload: { action: "deploy", env: "prod" },
      });
      expect(reqApproval.status).toBe(200);
      expect((await getMemberStats(memberA))?.total_active_sec).toBe(600);

      clock += 30_000;
      const opId = id();
      const approvalMsgId = await insertMessage(fixture, { contentMd: "本番デプロイ承認" });
      const approveRes = await userReq(`/api/v1/jobs/${jobId}/approve`, "POST", {
        operation_id: opId,
        approval_message_id: approvalMsgId,
      });
      expect(approveRes.status).toBe(200);
      const approved = (await approveRes.json()) as {
        status: string;
        job_id: string;
        successor_job_id: string;
        approval_message_id: string;
        approved_at: string;
      };

      // 永続化状態をすべて照合する
      const originJob = await getJob(harness.appDb, jobId);
      expect(originJob?.status).toBe("completed");
      expect(originJob?.actual_sec).toBe(600);

      const { results: successors } = await harness.appDb
        .prepare("SELECT * FROM ai_jobs WHERE baton_source_job_id = ?")
        .bind(jobId)
        .all<JobRow>();
      expect(successors).toHaveLength(1);
      expect(successors[0]).toMatchObject({
        id: approved.successor_job_id,
        status: "queued",
        baton_source_type: "user_approval",
        retry_policy: "manual_review_on_unknown",
        max_attempts: 1,
      });

      // EXP: AI = job_completed(12) + approval_granted(5) = 17, total_active_sec は再加算されない(600)
      expect(await getMemberStats(memberA)).toMatchObject({
        rpg_exp: 17,
        total_active_sec: 600,
      });
      expect((await getCommanderStats())?.commander_exp).toBe(startCommanderExp + 10);

      const aiEvents = await getExpEvents(memberA);
      expect(aiEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event_type: "job_completed",
            exp_delta: 12,
            source_ref_id: jobId,
          }),
          expect.objectContaining({
            event_type: "approval_granted",
            exp_delta: 5,
            source_ref_id: jobId,
          }),
        ]),
      );

      // 監査記録
      const audit = await harness.appDb
        .prepare(
          `SELECT actor_type, actor_id, event_type, target_type, target_id, trace_id
           FROM audit_logs WHERE event_type = 'job.approval_granted' AND target_id = ?`,
        )
        .bind(jobId)
        .first<{
          actor_type: string;
          actor_id: string;
          event_type: string;
          target_type: string;
          target_id: string;
          trace_id: string;
        }>();
      expect(audit).toMatchObject({
        actor_type: "user",
        actor_id: appUserId,
        event_type: "job.approval_granted",
        target_type: "ai_job",
        target_id: jobId,
        trace_id: approvalMsgId,
      });

      // operations
      const opRow = await harness.appDb
        .prepare(
          `SELECT command_type, response_json FROM operations
           WHERE app_user_id = ? AND operation_id = ?`,
        )
        .bind(appUserId, opId)
        .first<{ command_type: string; response_json: string }>();
      expect(opRow?.command_type).toBe("approve_job");
      expect(JSON.parse(opRow?.response_json ?? "{}")).toEqual(approved);

      // actual_sec が NULL のジョブの承認では job_completed = 10 になる
      const { jobId: nullActualJobId } = await acceptJob(fixture, memberA, "started未報告の承認");
      // 前ターンの後継を先に消化しないよう別メンバーのジョブにするか、後継を完了させる
      const succClaim = await claimJob(fixture);
      expect(succClaim.job.id).toBe(approved.successor_job_id);
      await runnerPost(
        `/api/v1/runner/jobs/${succClaim.job.id}/complete`,
        await makeCompleteBody(succClaim, { content_md: "承認後実行完了" }),
      );
      const nullClaim = await claimJob(fixture);
      expect(nullClaim.job.id).toBe(nullActualJobId);
      // started を呼ばずに request-approval -> actual_sec = NULL
      await runnerPost(`/api/v1/runner/jobs/${nullActualJobId}/request-approval`, {
        lease_token: nullClaim.lease_token,
        attempt_generation: nullClaim.attempt_generation,
        content_md: "即承認依頼",
        approval_payload: { ok: true },
      });
      const nullApprovalMsgId = await insertMessage(fixture, { contentMd: "即承認" });
      const nullApproveRes = await userReq(`/api/v1/jobs/${nullActualJobId}/approve`, "POST", {
        operation_id: id(),
        approval_message_id: nullApprovalMsgId,
      });
      expect(nullApproveRes.status).toBe(200);
      const nullJobEvent = await harness.appDb
        .prepare(
          `SELECT exp_delta FROM exp_events
           WHERE event_type = 'job_completed' AND source_ref_id = ?`,
        )
        .bind(nullActualJobId)
        .first<{ exp_delta: number }>();
      expect(nullJobEvent?.exp_delta).toBe(10);
    },
    testTimeout,
  );

  test(
    "I-02 & 競合: 成立済み承認/却下の同一 operation_id 再送と、承認・却下の競合",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;

      // 1. 成立済み承認と同一 operation_id の再送（状態は既に completed でも保存応答を返す）
      const { jobId } = await acceptJob(fixture, memberA, "承認再送テスト");
      const claim = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${jobId}/request-approval`, {
        lease_token: claim.lease_token,
        attempt_generation: claim.attempt_generation,
        content_md: "承認してください",
        approval_payload: { step: 1 },
      });
      const approvalMsgId = await insertMessage(fixture, { contentMd: "承認" });
      const opId = id();
      const firstRes = await userReq(`/api/v1/jobs/${jobId}/approve`, "POST", {
        operation_id: opId,
        approval_message_id: approvalMsgId,
      });
      expect(firstRes.status).toBe(200);
      const firstBody = await firstRes.json();

      // 同一 operation_id・同一指紋の再送 -> 409 ではなく保存応答 200
      const replayRes = await userReq(`/api/v1/jobs/${jobId}/approve`, "POST", {
        operation_id: opId,
        approval_message_id: approvalMsgId,
      });
      expect(replayRes.status).toBe(200);
      expect(await replayRes.json()).toEqual(firstBody);

      // 同一 operation_id・異なる指紋 -> 409 fingerprint_mismatch
      const otherMsgId = await insertMessage(fixture, { contentMd: "別承認" });
      const mismatchRes = await userReq(`/api/v1/jobs/${jobId}/approve`, "POST", {
        operation_id: opId,
        approval_message_id: otherMsgId,
      });
      expect(mismatchRes.status).toBe(409);
      expect(await mismatchRes.json()).toEqual({ error: "fingerprint_mismatch" });

      // 2. 承認と却下の競合：片方だけが確定し、もう片方は状態不一致（409 invalid_state）
      const fixture2 = await seedFixture();
      const [member2A] = fixture2.members;
      const { jobId: raceJobId } = await acceptJob(fixture2, member2A, "承認と却下の競合");
      const raceClaim = await claimJob(fixture2);
      await runnerPost(`/api/v1/runner/jobs/${raceJobId}/request-approval`, {
        lease_token: raceClaim.lease_token,
        attempt_generation: raceClaim.attempt_generation,
        content_md: "承認か却下か",
        approval_payload: { race: true },
      });
      const raceApprovalMsgId = await insertMessage(fixture2, { contentMd: "承認" });
      const [approveRace, rejectRace] = await Promise.all([
        userReq(`/api/v1/jobs/${raceJobId}/approve`, "POST", {
          operation_id: id(),
          approval_message_id: raceApprovalMsgId,
        }),
        userReq(`/api/v1/jobs/${raceJobId}/reject`, "POST", {
          operation_id: id(),
        }),
      ]);
      const statuses = [approveRace.status, rejectRace.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
      const loser = approveRace.status === 409 ? approveRace : rejectRace;
      expect(await loser.json()).toMatchObject({ error: "invalid_state" });
    },
    testTimeout,
  );

  test(
    "I-04 & C-04: claim フローでの handoff 自動確定・キャンセル時の後継抑止・後継 claim の prompt/approval_payload 伝達・approval_message_id 検証",
    async () => {
      const fixture = await seedFixture();
      const [memberA, memberB] = fixture.members;

      // 1. handoff 報告の後に Runner が claim -> 自動確定され後継が作成・元ジョブ completed・EXP 計上・後継がそのまま claim 可能
      const { jobId } = await acceptJob(fixture, memberA, "自動引き継ぎテスト");
      const claim1 = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${jobId}/started`, {
        lease_token: claim1.lease_token,
        attempt_generation: claim1.attempt_generation,
      });
      clock += 300_000;
      const successorPrompt = "一次分析の結果を踏まえ、最終報告を作成してください。";
      const handoffRes = await runnerPost(`/api/v1/runner/jobs/${jobId}/handoff`, {
        lease_token: claim1.lease_token,
        attempt_generation: claim1.attempt_generation,
        target_member_id: memberB,
        content_md: "一次分析完了（会話表示用メッセージ）",
        successor_prompt: successorPrompt,
      });
      expect(handoffRes.status).toBe(200);
      expect((await getJob(harness.appDb, jobId))?.status).toBe("handoff");

      // confirm-handoff を呼ばずに Runner が直接 claim する
      const succClaim = await claimJob(fixture);
      expect(succClaim.job.baton_source_type).toBe("ai_handoff");
      expect(succClaim.job.baton_source_job_id).toBe(jobId);
      expect(succClaim.job.target_member_id).toBe(memberB);

      // 元ジョブは completed になり EXP（job_completed 11 + handoff 5 = 16）が計上されている
      expect((await getJob(harness.appDb, jobId))?.status).toBe("completed");
      expect((await getMemberStats(memberA))?.rpg_exp).toBe(16);

      // C-04: handoff 後継の claim 応答で現在ターン（起点メッセージ）の content_md が successor_prompt になっている
      const originTurn = succClaim.confirmed_history.find((m) => m.id === succClaim.job.message_id);
      expect(originTurn?.content_md).toBe(successorPrompt);
      // 保存済みメッセージは変更されていないこと
      const savedMsg = await harness.appDb
        .prepare("SELECT content_md FROM messages WHERE id = ?")
        .bind(succClaim.job.message_id)
        .first<{ content_md: string }>();
      expect(savedMsg?.content_md).toBe("一次分析完了（会話表示用メッセージ）");

      // 後継を完了させておく
      await runnerPost(
        `/api/v1/runner/jobs/${succClaim.job.id}/complete`,
        await makeCompleteBody(succClaim, { content_md: "最終報告完了" }),
      );

      // 2. claim の前に利用者が handoff をキャンセルした場合、後続の claim でも後継は作られない
      const { jobId: cancelHandoffJobId } = await acceptJob(
        fixture,
        memberA,
        "キャンセルされる引き継ぎ",
      );
      const claim2 = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${cancelHandoffJobId}/handoff`, {
        lease_token: claim2.lease_token,
        attempt_generation: claim2.attempt_generation,
        target_member_id: memberB,
        content_md: "引き継ぎ前出力",
        successor_prompt: "実行されないはず",
      });
      const cancelRes = await userReq(`/api/v1/jobs/${cancelHandoffJobId}/cancel`, "POST");
      expect(cancelRes.status).toBe(200);
      expect((await getJob(harness.appDb, cancelHandoffJobId))?.status).toBe("cancelled");

      const emptyClaimRes = await runnerPost("/api/v1/runner/jobs/claim", {
        runner_id: "runner-b8",
        runtime_env_id: "vm-b8",
        eligible_provider_ids: [fixture.providerKey],
      });
      expect(emptyClaimRes.status).toBe(204);
      const { results: cancelSuccessors } = await harness.appDb
        .prepare("SELECT id FROM ai_jobs WHERE baton_source_job_id = ?")
        .bind(cancelHandoffJobId)
        .all();
      expect(cancelSuccessors).toHaveLength(0);

      // 3. C-04: approve の approval_message_id 検証（存在しない / 他会話 / AI メッセージ -> 400）
      //    および user_approval 後継の claim 応答に approval_payload が付記されること
      const { jobId: approvalJobId } = await acceptJob(fixture, memberA, "承認メッセージ検証");
      const claim3 = await claimJob(fixture);
      await runnerPost(`/api/v1/runner/jobs/${approvalJobId}/request-approval`, {
        lease_token: claim3.lease_token,
        attempt_generation: claim3.attempt_generation,
        content_md: "実行承認をお願いします",
        approval_payload: { command: "migrate", dry_run: false },
      });

      // 存在しないメッセージ ID -> 400
      const missingMsgRes = await userReq(`/api/v1/jobs/${approvalJobId}/approve`, "POST", {
        operation_id: id(),
        approval_message_id: "nonexistent-msg-id",
      });
      expect(missingMsgRes.status).toBe(400);

      // 他会話のユーザーメッセージ ID -> 400
      const otherFixture = await seedFixture();
      const otherConvMsgId = await insertMessage(otherFixture, { contentMd: "他会話メッセージ" });
      const otherConvRes = await userReq(`/api/v1/jobs/${approvalJobId}/approve`, "POST", {
        operation_id: id(),
        approval_message_id: otherConvMsgId,
      });
      expect(otherConvRes.status).toBe(400);

      // AI のメッセージ ID -> 400
      const aiMsgId = await insertMessage(fixture, {
        senderType: "ai_member",
        senderMemberId: memberA,
        contentMd: "AI 発言",
      });
      const aiMsgRes = await userReq(`/api/v1/jobs/${approvalJobId}/approve`, "POST", {
        operation_id: id(),
        approval_message_id: aiMsgId,
      });
      expect(aiMsgRes.status).toBe(400);

      // 正当なユーザーメッセージ ID -> 200
      const validApprovalMsgId = await insertMessage(fixture, { contentMd: "OKです" });
      const validApproveRes = await userReq(`/api/v1/jobs/${approvalJobId}/approve`, "POST", {
        operation_id: id(),
        approval_message_id: validApprovalMsgId,
      });
      expect(validApproveRes.status).toBe(200);

      // user_approval 後継の claim 応答に approval_payload が付記される
      const approvalSuccClaim = await claimJob(fixture);
      const approvalOriginTurn = approvalSuccClaim.confirmed_history.find(
        (m) => m.id === approvalSuccClaim.job.message_id,
      );
      expect(approvalOriginTurn?.content_md).toContain("実行承認をお願いします");
      expect(approvalOriginTurn?.content_md).toContain(
        JSON.stringify({ command: "migrate", dry_run: false }),
      );
    },
    testTimeout,
  );

  test(
    "C-02 & タスク再完了: 受付後の所有者変更で完了時点の所有者へ計上・他経路完了済みタスクの再計上防止・所有者変更後の再完了でも初回20のみ",
    async () => {
      const fixture = await seedFixture();
      const [memberA, memberB] = fixture.members;
      const db = harness.appDb;
      const nowIso = iso();

      // 1. 受付後にタスクの所有者が memberA -> memberB へ変更されてから結果確定 -> memberB へ計上される
      const { jobId } = await acceptJob(fixture, memberA, "リンクタスク所有者変更テスト");
      // baton_source_type を routine にしてリンクタスク自動完了経路を有効化
      await db
        .prepare("UPDATE ai_jobs SET baton_source_type = 'routine' WHERE id = ?")
        .bind(jobId)
        .run();

      const task1Id = id();
      await db
        .prepare(
          `INSERT INTO tasks (
             id, owner_type, owner_member_id, project_id, title, status,
             linked_job_id, created_at, updated_at
           ) VALUES (?, 'ai_member', ?, ?, '担当者変更タスク', 'todo', ?, ?, ?)`,
        )
        .bind(task1Id, memberA, fixture.projectId, jobId, nowIso, nowIso)
        .run();

      const claim1 = await claimJob(fixture);
      // claim 後にタスクの所有者を memberB に変更
      await db
        .prepare("UPDATE tasks SET owner_member_id = ? WHERE id = ?")
        .bind(memberB, task1Id)
        .run();

      const comp1 = await runnerPost(
        `/api/v1/runner/jobs/${jobId}/complete`,
        await makeCompleteBody(claim1, { content_md: "完了" }),
      );
      expect(comp1.status).toBe(200);

      // task_completed (20) は完了時点の所有者 memberB に計上され、memberA は job_completed (10) のみ
      expect(await getMemberStats(memberB)).toMatchObject({
        rpg_exp: 20,
        completed_tasks_count: 1,
      });
      expect(await getMemberStats(memberA)).toMatchObject({
        rpg_exp: 10,
        completed_tasks_count: 0,
      });

      // 2. 他経路で先に完了・計上されたタスクは、結果確定から再計上されない
      const { jobId: job2Id } = await acceptJob(fixture, memberA, "他経路完了済みタスクテスト");
      await db
        .prepare("UPDATE ai_jobs SET baton_source_type = 'routine' WHERE id = ?")
        .bind(job2Id)
        .run();
      const task2Id = id();
      await db
        .prepare(
          `INSERT INTO tasks (
             id, owner_type, owner_member_id, project_id, title, status,
             linked_job_id, created_at, updated_at
           ) VALUES (?, 'ai_member', ?, ?, '先完了タスク', 'todo', ?, ?, ?)`,
        )
        .bind(task2Id, memberA, fixture.projectId, job2Id, nowIso, nowIso)
        .run();

      const claim2 = await claimJob(fixture);
      // 先に他経路でタスクを done にし task_completed (+20) を計上する
      await db.batch([
        db
          .prepare("UPDATE tasks SET status = 'done', revision = revision + 1 WHERE id = ?")
          .bind(task2Id),
        ...buildExpCreditStatements(
          db,
          [
            {
              target_type: "ai_member",
              target_id: memberA,
              event_type: "task_completed",
              exp_delta: 20,
              source_ref_type: "task",
              source_ref_id: task2Id,
              counter: "completed_tasks_count",
            },
          ],
          nowIso,
        ),
      ]);
      const expAfterOtherPath = (await getMemberStats(memberA))?.rpg_exp ?? 0;

      // ジョブ結果確定 -> job_completed (+10) のみ加算、task_completed は再計上されない
      const comp2 = await runnerPost(
        `/api/v1/runner/jobs/${job2Id}/complete`,
        await makeCompleteBody(claim2, { content_md: "結果確定" }),
      );
      expect(comp2.status).toBe(200);
      expect(await getMemberStats(memberA)).toMatchObject({
        rpg_exp: expAfterOtherPath + 10,
        completed_tasks_count: 1,
      });

      // 3. タスクの再完了：所有者変更後に再完了しても、タスク単位では初回の20だけが計上される
      const { jobId: job3Id } = await acceptJob(fixture, memberB, "所有者変更後の再完了テスト");
      await db
        .prepare("UPDATE ai_jobs SET baton_source_type = 'routine' WHERE id = ?")
        .bind(job3Id)
        .run();
      await db
        .prepare(
          `UPDATE tasks
           SET status = 'in_progress', owner_member_id = ?, linked_job_id = ?
           WHERE id = ?`,
        )
        .bind(memberB, job3Id, task2Id)
        .run();
      const claim3 = await claimJob(fixture);
      const expBBeforeRecomplete = (await getMemberStats(memberB))?.rpg_exp ?? 0;
      const tasksBBeforeRecomplete = (await getMemberStats(memberB))?.completed_tasks_count ?? 0;
      const comp3 = await runnerPost(
        `/api/v1/runner/jobs/${job3Id}/complete`,
        await makeCompleteBody(claim3, { content_md: "再完了" }),
      );
      expect(comp3.status).toBe(200);
      // memberB には job_completed (+10) のみ加算され、task_completed (+20) は計上されない
      expect(await getMemberStats(memberB)).toMatchObject({
        rpg_exp: expBBeforeRecomplete + 10,
        completed_tasks_count: tasksBBeforeRecomplete,
      });
      const { results: task2Events } = await db
        .prepare(
          "SELECT * FROM exp_events WHERE event_type = 'task_completed' AND source_ref_id = ?",
        )
        .bind(task2Id)
        .all();
      expect(task2Events).toHaveLength(1);
    },
    testTimeout,
  );

  test(
    "レベル境界 (100 / 1,000 / 4,500 / 19,000) と文書の既存ベース (doc_created 不計上)",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;
      const db = harness.appDb;

      // 1. レベル境界：50 * L * (L - 1) の前後で Lv・帯が切り替わる
      const boundaries: Array<{
        beforeExp: number;
        beforeLv: number;
        beforeTier: string;
        afterLv: number;
        afterTier: string;
      }> = [
        { beforeExp: 99, beforeLv: 1, beforeTier: "bronze", afterLv: 2, afterTier: "bronze" },
        { beforeExp: 999, beforeLv: 4, beforeTier: "bronze", afterLv: 5, afterTier: "silver" },
        { beforeExp: 4499, beforeLv: 9, beforeTier: "silver", afterLv: 10, afterTier: "gold" },
        { beforeExp: 18999, beforeLv: 19, beforeTier: "gold", afterLv: 20, afterTier: "epic" },
      ];

      for (const b of boundaries) {
        // 境界-1 に設定し delta=0 で Lv・帯を再計算
        await db
          .prepare(
            "UPDATE ai_members SET rpg_exp = ?, rpg_level = 1, rpg_frame_tier = 'bronze' WHERE id = ?",
          )
          .bind(b.beforeExp, memberA)
          .run();
        await db.batch(
          buildExpCreditStatements(
            db,
            [
              {
                target_type: "ai_member",
                target_id: memberA,
                event_type: "job_completed",
                exp_delta: 0,
                source_ref_type: "ai_job",
                source_ref_id: `boundary-pre-${b.beforeExp}`,
              },
            ],
            iso(),
          ),
        );
        expect(await getMemberStats(memberA)).toMatchObject({
          rpg_exp: b.beforeExp,
          rpg_level: b.beforeLv,
          rpg_frame_tier: b.beforeTier,
        });

        // +1 して境界値ちょうどに到達
        await db.batch(
          buildExpCreditStatements(
            db,
            [
              {
                target_type: "ai_member",
                target_id: memberA,
                event_type: "job_completed",
                exp_delta: 1,
                source_ref_type: "ai_job",
                source_ref_id: `boundary-hit-${b.beforeExp + 1}`,
              },
            ],
            iso(),
          ),
        );
        expect(await getMemberStats(memberA)).toMatchObject({
          rpg_exp: b.beforeExp + 1,
          rpg_level: b.afterLv,
          rpg_frame_tier: b.afterTier,
        });
      }

      // 2. 文書の既存ベース：既存文書を基にした成果物では doc_created が計上されない
      const fixture2 = await seedFixture();
      const [memberDoc] = fixture2.members;
      const baseDocId = id();
      await db
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md, author_type,
             doc_status, revision, is_pinned_context, created_at, updated_at
           ) VALUES (?, ?, 'note', '既存仕様書', '# v1', 'user', 'canonical', 1, 0, ?, ?)`,
        )
        .bind(baseDocId, fixture2.projectId, iso(), iso())
        .run();

      const { jobId } = await acceptJob(fixture2, memberDoc, "既存仕様書の改訂案を作成");
      const claim = await claimJob(fixture2);
      const compRes = await runnerPost(
        `/api/v1/runner/jobs/${jobId}/complete`,
        await makeCompleteBody(claim, {
          content_md: "改訂案を作成しました",
          artifact: {
            title: "既存仕様書 改訂案",
            content_md: "# v2",
            doc_status: "proposal",
            base_document_id: baseDocId,
            base_document_revision: 1,
          },
        }),
      );
      expect(compRes.status).toBe(200);
      // job_completed (+10) のみ、doc_created (+15) は計上されず created_docs_count = 0
      expect(await getMemberStats(memberDoc)).toMatchObject({
        rpg_exp: 10,
        created_docs_count: 0,
      });
      const docEvents = (await getExpEvents(memberDoc)).filter(
        (e) => e.event_type === "doc_created",
      );
      expect(docEvents).toHaveLength(0);
    },
    testTimeout,
  );

  test(
    "C-06 / I-03 / M-01 / M-02: セッション queued 絞り込み・優先順位・未取得項目省略と0保持・古い完了のみのボード",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;
      const db = harness.appDb;

      // 1. セッション作成（actual_model / actual_effort / observed_model が NULL、usage は input=0 のみ）
      const { jobId: job1Id } = await acceptJob(fixture, memberA, "M-01 & C-06 テスト");
      const claim1 = await claimJob(fixture);
      const outcome = {
        mode: claim1.session_plan.mode,
        provider_session_id: "prov-sess-c06",
        actual_model: null,
        actual_effort: null,
        observed_model: null,
        usage: { input_tokens: 0, output_tokens: null, thinking_tokens: null, total_tokens: 0 },
      };
      const hashInput = {
        content_md: "最小応答",
        runtime_env_id: "vm-b8",
        session_outcome: outcome,
      };
      const payloadHash = await defaultWebCryptoSha256Hex(JSON.stringify(hashInput));
      const compRes = await runnerPost(`/api/v1/runner/jobs/${job1Id}/complete`, {
        lease_token: claim1.lease_token,
        attempt_generation: claim1.attempt_generation,
        result_id: `${job1Id}:${claim1.attempt_generation}`,
        payload_hash: payloadHash,
        payload: { content_md: "最小応答" },
        session_outcome: outcome,
        runtime_env_id: "vm-b8",
      });
      expect(compRes.status).toBe(200);

      // provider_reported_turns = 0 を設定して 0 が保持されることも確認
      const sessionRow = await db
        .prepare("SELECT execution_session_id FROM ai_jobs WHERE id = ?")
        .bind(job1Id)
        .first<{ execution_session_id: string }>();
      const sessionId = sessionRow?.execution_session_id;
      expect(sessionId).toBeTruthy();
      await db
        .prepare("UPDATE ai_execution_sessions SET provider_reported_turns = 0 WHERE id = ?")
        .bind(sessionId)
        .run();

      // M-01: null 項目は省略され、0 は保持される
      const detail1 = (await (await userReq(`/api/v1/jobs/${job1Id}`, "GET")).json()) as {
        job: Record<string, unknown>;
        execution_session: Record<string, unknown>;
      };
      expect(Object.hasOwn(detail1.execution_session, "actual_model")).toBe(false);
      expect(Object.hasOwn(detail1.execution_session, "actual_effort")).toBe(false);
      expect(Object.hasOwn(detail1.execution_session, "observed_model")).toBe(false);
      expect(detail1.execution_session.provider_reported_turns).toBe(0);
      expect(detail1.execution_session.usage).toEqual({ input_tokens: 0, total_tokens: 0 });
      expect(detail1.job.usage).toEqual({ input_tokens: 0, total_tokens: 0 });

      // C-06: 別セッションを明示した queued ジョブがあっても 'waiting' にならず 'resumable' のまま
      const otherSessionId = id();
      await db
        .prepare(
          `INSERT INTO ai_execution_sessions (
             id, provider_id, member_id, project_id, conversation_id,
             provider_session_id, session_mode, continuity_state,
             effective_config_hash, last_used_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'prov-other', 'server_managed_aux', 'clean', 'hash', ?, ?, ?)`,
        )
        .bind(
          otherSessionId,
          fixture.providerId,
          memberA,
          fixture.projectId,
          fixture.conversationId,
          iso(),
          iso(),
          iso(),
        )
        .run();
      const { jobId: otherSessQueuedJobId } = await acceptJob(
        fixture,
        memberA,
        "別セッション明示queued",
      );
      await db
        .prepare("UPDATE ai_jobs SET execution_session_id = ? WHERE id = ?")
        .bind(otherSessionId, otherSessQueuedJobId)
        .run();

      const c06Detail = (await (await userReq(`/api/v1/jobs/${job1Id}`, "GET")).json()) as {
        execution_session: { session_state: string };
      };
      expect(c06Detail.execution_session.session_state).toBe("resumable");

      // I-03: 継続可能条件（clean + server_managed_aux + provider_session_id あり）と
      //       使用予定条件（execution_session_id IS NULL の queued ジョブあり）が同時成立すると 'waiting' が優先される
      await acceptJob(fixture, memberA, "未割当queuedジョブ");
      const i03Detail = (await (await userReq(`/api/v1/jobs/${job1Id}`, "GET")).json()) as {
        execution_session: { session_state: string; session_state_label: string };
      };
      expect(i03Detail.execution_session.session_state).toBe("waiting");
      expect(i03Detail.execution_session.session_state_label).toBe("待機中");

      // M-02: 7日より前のみでも初期ページに収まり、旧履歴の先頭 /cards も同じ全期間を取得する
      const fixtureM02 = await seedFixture();
      const [memberM02] = fixtureM02.members;
      const oldIso1 = new Date(clock - 10 * 24 * 60 * 60 * 1000).toISOString();
      const oldIso2 = new Date(clock - 12 * 24 * 60 * 60 * 1000).toISOString();
      await db.batch([
        db
          .prepare(
            `INSERT INTO tasks (
               id, owner_type, owner_member_id, project_id, title, status, created_at, updated_at
             ) VALUES ('old-task-1', 'ai_member', ?, ?, '10日前の完了タスク', 'done', ?, ?)`,
          )
          .bind(memberM02, fixtureM02.projectId, oldIso1, oldIso1),
        db
          .prepare(
            `INSERT INTO tasks (
               id, owner_type, owner_member_id, project_id, title, status, created_at, updated_at
             ) VALUES ('old-task-2', 'ai_member', ?, ?, '12日前の完了タスク', 'done', ?, ?)`,
          )
          .bind(memberM02, fixtureM02.projectId, oldIso2, oldIso2),
      ]);

      const m02Board = (await (
        await userReq(`/api/v1/projects/${fixtureM02.projectId}/board`, "GET")
      ).json()) as {
        columns: Array<{
          member_id: string;
          groups: {
            completed: {
              cards: Array<{ card_key: string }>;
              total_count: number;
              omitted_count: number;
              older_count: number;
              has_more: boolean;
              next_cursor: string | null;
            };
          };
        }>;
      };
      const col = m02Board.columns.find((c) => c.member_id === memberM02);
      expect(col?.groups.completed.cards.map((c) => c.card_key)).toEqual([
        "old-task-1",
        "old-task-2",
      ]);
      expect(col?.groups.completed.total_count).toBe(2);
      expect(col?.groups.completed.omitted_count).toBe(0);
      expect(col?.groups.completed.older_count).toBe(2);
      expect(col?.groups.completed.has_more).toBe(false);
      const nextCursor = col?.groups.completed.next_cursor;
      expect(nextCursor).toBeNull();

      const olderCardsRes = await userReq(
        `/api/v1/projects/${fixtureM02.projectId}/board/cards?member_id=${memberM02}&group=completed`,
        "GET",
      );
      expect(olderCardsRes.status).toBe(200);
      const olderPage = (await olderCardsRes.json()) as {
        cards: Array<{ card_key: string }>;
        has_more: boolean;
        next_cursor: string | null;
      };
      expect(olderPage.cards.map((c) => c.card_key)).toEqual(["old-task-1", "old-task-2"]);
      expect(olderPage.has_more).toBe(false);
      expect(olderPage.next_cursor).toBeNull();
    },
    testTimeout,
  );

  test(
    "T1 (I-04 残件): 受付不可5件の先頭滞留でも健全な6件目・通常queuedが進み、理由記録と5分バックオフが機能する",
    async () => {
      const db = harness.appDb;
      // 他テストが残した handoff があれば干渉を避ける
      await db.prepare("UPDATE ai_jobs SET status = 'cancelled' WHERE status = 'handoff'").run();

      const fixture = await seedFixture();
      const [memberA, memberB] = fixture.members;

      // 引き継ぎ先がアーカイブ済みのメンバーを用意（acceptance_failed 用）
      const archivedMember = id();
      await db.batch([
        db
          .prepare(
            `INSERT INTO ai_members (
               id, name, role_title, provider_id, default_model, default_effort,
               is_archived, created_at, updated_at
             ) VALUES (?, 'Archived', 'Worker', ?, 'gpt-5-codex', 'medium', 1, ?, ?)`,
          )
          .bind(archivedMember, fixture.providerId, iso(), iso()),
        db
          .prepare(
            `INSERT INTO project_members (
               id, project_id, member_id, is_active, sort_order, created_at, updated_at
             ) VALUES (?, ?, ?, 1, 30, ?, ?)`,
          )
          .bind(id(), fixture.projectId, archivedMember, iso(), iso()),
      ]);

      async function insertDirectHandoff(options: {
        createdAtMs: number;
        sourceMemberId: string;
        targetMemberId?: string;
        withPayload: boolean;
        prompt?: string;
      }) {
        const convId = id();
        const originMsgId = id();
        const jobId = id();
        const createdIso = new Date(options.createdAtMs).toISOString();
        let resultMsgId: string | null = null;

        await db.batch([
          db
            .prepare(
              `INSERT INTO conversations (
                 id, scope_type, project_id, title, last_server_seq, last_turn_seq, created_at, updated_at
               ) VALUES (?, 'project', ?, 'Handoff Conv', 1, 1, ?, ?)`,
            )
            .bind(convId, fixture.projectId, createdIso, createdIso),
          db
            .prepare(
              `INSERT INTO messages (
                 id, conversation_id, project_id, server_seq, turn_seq, sender_type,
                 content_md, delivery_status, created_at, updated_at
               ) VALUES (?, ?, ?, 1, 1, 'user', '依頼', 'completed', ?, ?)`,
            )
            .bind(originMsgId, convId, fixture.projectId, createdIso, createdIso),
        ]);

        if (options.withPayload && options.targetMemberId) {
          resultMsgId = id();
          const actionsJson = JSON.stringify({
            kind: "handoff_request",
            target_member_id: options.targetMemberId,
            successor_prompt: options.prompt ?? "引き継ぎ指示",
          });
          await db.batch([
            db.prepare("UPDATE conversations SET last_server_seq = 2 WHERE id = ?").bind(convId),
            db
              .prepare(
                `INSERT INTO messages (
                   id, conversation_id, project_id, server_seq, turn_seq, sender_type,
                   sender_member_id, content_md, delivery_status, structured_actions_json,
                   created_at, updated_at
                 ) VALUES (?, ?, ?, 2, 1, 'ai_member', ?, '引き継ぎます', 'completed', ?, ?, ?)`,
              )
              .bind(
                resultMsgId,
                convId,
                fixture.projectId,
                options.sourceMemberId,
                actionsJson,
                createdIso,
                createdIso,
              ),
          ]);
        }

        await db
          .prepare(
            `INSERT INTO ai_jobs (
               id, message_id, project_id, conversation_id, turn_group_id, turn_seq,
               target_member_id, provider_id, effective_model, effective_effort,
               effective_config_hash, job_type, status, actual_sec, result_message_id,
               created_at, updated_at
             ) VALUES (
               ?, ?, ?, ?, ?, 1,
               ?, ?, 'gpt-5-codex', 'medium',
               'hash-t1', 'chat_reply', 'handoff', 30, ?,
               ?, ?
             )`,
          )
          .bind(
            jobId,
            originMsgId,
            fixture.projectId,
            convId,
            originMsgId,
            options.sourceMemberId,
            fixture.providerId,
            resultMsgId,
            createdIso,
            createdIso,
          )
          .run();

        return jobId;
      }

      // 受付不可5件（created_at を最も古くする）: payload_missing ×3 + acceptance_failed ×2
      const payloadMissingIds = [
        await insertDirectHandoff({
          createdAtMs: clock - 60_000,
          sourceMemberId: memberA,
          withPayload: false,
        }),
        await insertDirectHandoff({
          createdAtMs: clock - 50_000,
          sourceMemberId: memberA,
          withPayload: false,
        }),
        await insertDirectHandoff({
          createdAtMs: clock - 40_000,
          sourceMemberId: memberA,
          withPayload: false,
        }),
      ];
      const acceptanceFailedIds = [
        await insertDirectHandoff({
          createdAtMs: clock - 30_000,
          sourceMemberId: memberA,
          targetMemberId: archivedMember,
          withPayload: true,
        }),
        await insertDirectHandoff({
          createdAtMs: clock - 20_000,
          sourceMemberId: memberA,
          targetMemberId: archivedMember,
          withPayload: true,
        }),
      ];
      const unconfirmableIds = [...payloadMissingIds, ...acceptanceFailedIds];

      // 健全な6件目（有効なペイロード + 受付可能な引き継ぎ先 memberB）
      const healthyHandoffId = await insertDirectHandoff({
        createdAtMs: clock - 10_000,
        sourceMemberId: memberA,
        targetMemberId: memberB,
        withPayload: true,
        prompt: "健全な6件目の引き継ぎ",
      });

      // 通常 queued ×1（acceptJob で作成）
      const { jobId: normalQueuedJobId } = await acceptJob(fixture, memberA, "通常queuedジョブ");

      // 1回目 claim: 先頭5件の受付不可が記録され、通常 queued が claim される
      const claim1 = await claimJob(fixture);
      expect(claim1.job.id).toBe(normalQueuedJobId);

      // 2回目 claim: 受付不可5件はバックオフ中のためスキップされ、健全な6件目が自動確定→後継が claim される
      const claim2 = await claimJob(fixture);
      expect(claim2.job.baton_source_job_id).toBe(healthyHandoffId);

      // 健全な6件目だけが completed、後継はちょうど1件、元メンバーへの EXP（job_completed + handoff）各1回
      const healthyJob = await getJob(db, healthyHandoffId);
      expect(healthyJob?.status).toBe("completed");
      expect(healthyJob?.error_code).toBeNull();
      expect(healthyJob?.error_message).toBeNull();

      const { results: successors } = await db
        .prepare("SELECT id FROM ai_jobs WHERE baton_source_job_id = ?")
        .bind(healthyHandoffId)
        .all<{ id: string }>();
      expect(successors).toHaveLength(1);

      const memberAEvents = await getExpEvents(memberA);
      expect(memberAEvents.filter((e) => e.event_type === "job_completed")).toHaveLength(1);
      expect(memberAEvents.filter((e) => e.event_type === "handoff")).toHaveLength(1);

      // 受付不可5件は handoff のままで、理由別に error_code と監査が残る
      const updatedAtBeforeImmediateRetry = new Map<string, string>();
      for (const jobId of payloadMissingIds) {
        const row = await getJob(db, jobId);
        expect(row?.status).toBe("handoff");
        expect(row?.error_code).toBe("HANDOFF_PAYLOAD_MISSING");
        expect(row?.error_message).toBeTruthy();
        updatedAtBeforeImmediateRetry.set(jobId, row?.updated_at ?? "");
      }
      for (const jobId of acceptanceFailedIds) {
        const row = await getJob(db, jobId);
        expect(row?.status).toBe("handoff");
        expect(row?.error_code).toBe("HANDOFF_ACCEPTANCE_FAILED");
        expect(row?.error_message).toBe("member_not_nominatable (member_archived)");
        updatedAtBeforeImmediateRetry.set(jobId, row?.updated_at ?? "");
      }

      const fetchDeferredAudits = async () => {
        const { results } = await db
          .prepare(
            `SELECT target_id, summary_json FROM audit_logs
             WHERE event_type = 'job.handoff_confirm_deferred'
               AND target_id IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify(unconfirmableIds))
          .all<{ target_id: string; summary_json: string }>();
        return results;
      };

      const auditsInitial = await fetchDeferredAudits();
      expect(auditsInitial).toHaveLength(5);
      for (const audit of auditsInitial) {
        const summary = JSON.parse(audit.summary_json) as {
          reason_code: string;
          reason_detail: string;
          deferred_at: string;
          next_retry_at: string;
        };
        expect(summary.reason_code).toBeTruthy();
        expect(summary.reason_detail).toBeTruthy();
        expect(Date.parse(summary.next_retry_at) - Date.parse(summary.deferred_at)).toBe(300_000);
      }

      // ジョブ詳細 API で受付不可1件の error に code / message が返る
      const detailRes = await userReq(`/api/v1/jobs/${acceptanceFailedIds[0]}`, "GET");
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as {
        job: { status: string; error: { code: string | null; message: string | null } | null };
      };
      expect(detailBody.job.status).toBe("handoff");
      expect(detailBody.job.error).toEqual({
        code: "HANDOFF_ACCEPTANCE_FAILED",
        message: "member_not_nominatable (member_archived)",
      });

      // 直後にもう一度 claim しても受付不可5件は再試行されない（updated_at と監査件数が変わらない）
      const claim3Res = await runnerPost("/api/v1/runner/jobs/claim", {
        runner_id: "runner-b8",
        runtime_env_id: "vm-b8",
        eligible_provider_ids: [fixture.providerKey],
      });
      expect(claim3Res.status).toBe(204);
      for (const jobId of unconfirmableIds) {
        const row = await getJob(db, jobId);
        expect(row?.updated_at).toBe(updatedAtBeforeImmediateRetry.get(jobId));
      }
      expect(await fetchDeferredAudits()).toHaveLength(5);

      // 時計を6分進めて claim すると、受付不可5件が再試行される（updated_at が進み、監査が増える）
      clock += 6 * 60 * 1000;
      const claim4Res = await runnerPost("/api/v1/runner/jobs/claim", {
        runner_id: "runner-b8",
        runtime_env_id: "vm-b8",
        eligible_provider_ids: ["unused-provider"],
      });
      expect(claim4Res.status).toBe(204);
      for (const jobId of unconfirmableIds) {
        const row = await getJob(db, jobId);
        expect(row?.status).toBe("handoff");
        expect((row?.updated_at ?? "") > (updatedAtBeforeImmediateRetry.get(jobId) ?? "")).toBe(
          true,
        );
      }
      expect(await fetchDeferredAudits()).toHaveLength(10);

      // 後続テストへの干渉を防ぐ
      await db
        .prepare(
          `UPDATE ai_jobs SET status = 'cancelled'
           WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify(unconfirmableIds))
        .run();
    },
    testTimeout,
  );

  test(
    "T2 (I-04 残件): 手動 confirm-handoff と自動 claim が重なっても後継・EXP は各1回（手動確定時のエラークリアも確認）",
    async () => {
      const db = harness.appDb;
      await db.prepare("UPDATE ai_jobs SET status = 'cancelled' WHERE status = 'handoff'").run();

      // ケース A: 先に手動 confirm-handoff (200) -> 後から claim しても後継・EXP は増えない
      const fixtureA = await seedFixture();
      const [memberA1, memberA2] = fixtureA.members;
      const { jobId: jobA } = await acceptJob(fixtureA, memberA1, "手動先行テスト");
      const claimA = await claimJob(fixtureA);
      const handoffARes = await runnerPost(`/api/v1/runner/jobs/${jobA}/handoff`, {
        lease_token: claimA.lease_token,
        attempt_generation: claimA.attempt_generation,
        target_member_id: memberA2,
        content_md: "手動先行で引き継ぎます",
        successor_prompt: "A を引き継いでください",
      });
      expect(handoffARes.status).toBe(200);

      // 事前にエラー記録が残っていた場合でも、手動確定成功でクリアされることを確認
      await db
        .prepare(
          `UPDATE ai_jobs
           SET error_code = 'HANDOFF_ACCEPTANCE_FAILED', error_message = 'member_archived'
           WHERE id = ?`,
        )
        .bind(jobA)
        .run();

      const manualA = await userReq(`/api/v1/jobs/${jobA}/confirm-handoff`, "POST");
      expect(manualA.status).toBe(200);
      const jobARow = await getJob(db, jobA);
      expect(jobARow?.status).toBe("completed");
      expect(jobARow?.error_code).toBeNull();
      expect(jobARow?.error_message).toBeNull();

      // 続けて claim しても後継が増えず、EXP も各1回
      const claimASuccessor = await claimJob(fixtureA);
      expect(claimASuccessor.job.baton_source_job_id).toBe(jobA);

      const { results: successorsA } = await db
        .prepare("SELECT id FROM ai_jobs WHERE baton_source_job_id = ?")
        .bind(jobA)
        .all<{ id: string }>();
      expect(successorsA).toHaveLength(1);

      const eventsA = await getExpEvents(memberA1);
      expect(eventsA.filter((e) => e.event_type === "job_completed")).toHaveLength(1);
      expect(eventsA.filter((e) => e.event_type === "handoff")).toHaveLength(1);

      // ケース B: 先に claim（自動確定）-> 後から手動 confirm-handoff は 409、後継・EXP は各1回
      const fixtureB = await seedFixture();
      const [memberB1, memberB2] = fixtureB.members;
      const { jobId: jobB } = await acceptJob(fixtureB, memberB1, "自動先行テスト");
      const claimB = await claimJob(fixtureB);
      const handoffBRes = await runnerPost(`/api/v1/runner/jobs/${jobB}/handoff`, {
        lease_token: claimB.lease_token,
        attempt_generation: claimB.attempt_generation,
        target_member_id: memberB2,
        content_md: "自動先行で引き継ぎます",
        successor_prompt: "B を引き継いでください",
      });
      expect(handoffBRes.status).toBe(200);

      const claimBSuccessor = await claimJob(fixtureB);
      expect(claimBSuccessor.job.baton_source_job_id).toBe(jobB);

      const manualB = await userReq(`/api/v1/jobs/${jobB}/confirm-handoff`, "POST");
      expect(manualB.status).toBe(409);

      const { results: successorsB } = await db
        .prepare("SELECT id FROM ai_jobs WHERE baton_source_job_id = ?")
        .bind(jobB)
        .all<{ id: string }>();
      expect(successorsB).toHaveLength(1);

      const eventsB = await getExpEvents(memberB1);
      expect(eventsB.filter((e) => e.event_type === "job_completed")).toHaveLength(1);
      expect(eventsB.filter((e) => e.event_type === "handoff")).toHaveLength(1);
    },
    testTimeout,
  );

  test(
    "T3 (確認事項1): handoff 候補 SELECT が例外を投げても claim 本体は継続し通常 queued を取得できる",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;
      const { jobId: queuedJobId } = await acceptJob(fixture, memberA, "前処理失敗隔離テスト");

      const baseDb = harness.appDb;
      let injected = false;
      const wrappedDb = new Proxy(baseDb, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (query: string) => {
              if (query.includes("status = 'handoff'")) {
                injected = true;
                throw new Error("simulated handoff select failure");
              }
              return target.prepare(query);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      const res = await app.request(
        `${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${RUNNER_AUTH_TOKEN}`,
          },
          body: JSON.stringify({
            runner_id: "runner-b8",
            runtime_env_id: "vm-b8",
            eligible_provider_ids: [fixture.providerKey],
          }),
        },
        { ...harness.env, APP_DB: wrappedDb },
      );

      expect(injected).toBe(true);
      expect(res.status).toBe(200);
      const body = (await res.json()) as ClaimResponse;
      expect(body.job.id).toBe(queuedJobId);
    },
    testTimeout,
  );

  test(
    "T4 (確認事項2): complete 前に done 化していた未計上リンクタスクが完了時点の所有者へ1回だけ計上される",
    async () => {
      const fixture = await seedFixture();
      const [memberA, memberB] = fixture.members;
      const db = harness.appDb;

      const { jobId } = await acceptJob(fixture, memberA, "事前doneタスク計上確認");
      await db
        .prepare("UPDATE ai_jobs SET baton_source_type = 'routine' WHERE id = ?")
        .bind(jobId)
        .run();
      const claim = await claimJob(fixture);

      // complete 実行前に done かつ task_completed 未計上のリンクタスク（所有者 memberB）を用意
      const taskId = id();
      await db
        .prepare(
          `INSERT INTO tasks (
             id, owner_type, owner_member_id, project_id, title, status,
             linked_job_id, created_at, updated_at
           ) VALUES (?, 'ai_member', ?, ?, '事前doneリンクタスク', 'done', ?, ?, ?)`,
        )
        .bind(taskId, memberB, fixture.projectId, jobId, iso(), iso())
        .run();

      const completeBody = await makeCompleteBody(claim, { content_md: "完了しました" });
      const compRes = await runnerPost(`/api/v1/runner/jobs/${jobId}/complete`, completeBody);
      expect(compRes.status).toBe(200);

      // 完了時点の所有者（memberB）へ task_completed (+20) が1回だけ計上される
      expect(await getMemberStats(memberB)).toMatchObject({
        rpg_exp: 20,
        completed_tasks_count: 1,
      });
      const { results: taskEvents } = await db
        .prepare(
          "SELECT target_id, exp_delta FROM exp_events WHERE event_type = 'task_completed' AND source_ref_id = ?",
        )
        .bind(taskId)
        .all<{ target_id: string; exp_delta: number }>();
      expect(taskEvents).toEqual([{ target_id: memberB, exp_delta: 20 }]);

      // 同一 result_id での再送でも二重計上されない
      const replayRes = await runnerPost(`/api/v1/runner/jobs/${jobId}/complete`, completeBody);
      expect(replayRes.status).toBe(200);
      expect(await getMemberStats(memberB)).toMatchObject({
        rpg_exp: 20,
        completed_tasks_count: 1,
      });
      const { results: taskEventsAfterReplay } = await db
        .prepare(
          "SELECT id FROM exp_events WHERE event_type = 'task_completed' AND source_ref_id = ?",
        )
        .bind(taskId)
        .all();
      expect(taskEventsAfterReplay).toHaveLength(1);
    },
    testTimeout,
  );

  test(
    "T5 (確認事項4): 期間外完了カードのみで同一 updated_at が複数あっても初回 next_cursor から limit 指定で全件を重複・漏れなく取得できる",
    async () => {
      const fixture = await seedFixture();
      const [memberA] = fixture.members;
      const db = harness.appDb;

      const sameOldIso1 = new Date(clock - 10 * 24 * 60 * 60 * 1000).toISOString();
      const sameOldIso2 = new Date(clock - 12 * 24 * 60 * 60 * 1000).toISOString();
      const expectedKeys = Array.from(
        { length: 25 },
        (_, index) => `t5-card-${String(index + 1).padStart(2, "0")}`,
      );
      await db.batch(
        expectedKeys.map((key, index) => {
          const stamp = index < 22 ? sameOldIso1 : sameOldIso2;
          return db
            .prepare(
              `INSERT INTO tasks (id, owner_type, owner_member_id, project_id, title, status, created_at, updated_at)
             VALUES (?, 'ai_member', ?, ?, ?, 'done', ?, ?)`,
            )
            .bind(key, memberA, fixture.projectId, key, stamp, stamp);
        }),
      );

      const boardRes = await userReq(`/api/v1/projects/${fixture.projectId}/board`, "GET");
      expect(boardRes.status).toBe(200);
      const board = (await boardRes.json()) as {
        columns: Array<{
          member_id: string;
          groups: {
            completed: {
              cards: Array<{ card_key: string }>;
              total_count: number;
              older_count: number;
              has_more: boolean;
              next_cursor: string | null;
            };
          };
        }>;
      };
      const completed = board.columns.find((c) => c.member_id === memberA)?.groups.completed;
      expect(completed?.cards.map((card) => card.card_key)).toEqual(expectedKeys.slice(0, 20));
      expect(completed?.total_count).toBe(25);
      expect(completed?.older_count).toBe(25);
      expect(completed?.has_more).toBe(true);
      expect(completed?.next_cursor).toBeTruthy();

      const collected = completed?.cards.map((card) => card.card_key) ?? [];
      let cursor: string | null = completed?.next_cursor ?? null;
      let pages = 0;
      while (cursor !== null) {
        pages += 1;
        expect(pages).toBeLessThanOrEqual(10);
        const pageRes = await userReq(
          `/api/v1/projects/${fixture.projectId}/board/cards?member_id=${memberA}&group=completed&limit=2&cursor=${encodeURIComponent(cursor)}`,
          "GET",
        );
        expect(pageRes.status).toBe(200);
        const page = (await pageRes.json()) as {
          cards: Array<{ card_key: string }>;
          has_more: boolean;
          next_cursor: string | null;
        };
        collected.push(...page.cards.map((c) => c.card_key));
        if (page.has_more) {
          expect(page.next_cursor).toBeTruthy();
          cursor = page.next_cursor;
        } else {
          expect(page.next_cursor).toBeNull();
          cursor = null;
        }
      }

      expect(pages).toBe(3);
      expect(collected).toEqual(expectedKeys);
      expect(new Set(collected).size).toBe(expectedKeys.length);
    },
    testTimeout,
  );

  test(
    "BT-R4: connection belongs to its member; only a matching current public phase reaches board and page",
    async () => {
      const f = await seedFixture();
      const second = await seedFixture();
      const db = harness.appDb;
      const [a, b] = f.members;
      const { jobId } = await acceptJob(f, a);
      await db.batch([
        db
          .prepare("UPDATE ai_providers SET display_name = '表示専用A' WHERE id = ?")
          .bind(f.providerId),
        db
          .prepare("UPDATE ai_providers SET display_name = '  ' WHERE id = ?")
          .bind(second.providerId),
        db.prepare("UPDATE ai_members SET provider_id = ? WHERE id = ?").bind(second.providerId, b),
        db
          .prepare("UPDATE ai_jobs SET status = 'running', attempt_generation = 2 WHERE id = ?")
          .bind(jobId),
        db
          .prepare(
            "INSERT INTO job_live_progress (job_id, attempt_generation, accepted_seq, kind, phase, live_text, updated_at) VALUES (?, 2, 1, 'phase', 'checks_started', 'private-summary-sentinel', ?)",
          )
          .bind(jobId, iso()),
      ]);
      const url = `/api/v1/projects/${f.projectId}/board`;
      type Row = { card_key: string; current_stage: string | null };
      type Col = {
        member_id: string;
        connection_label: string | null;
        groups: { working: { cards: Row[] } };
      };
      const head = await userReq(url, "GET");
      expect(head.status).toBe(200);
      const body = (await head.json()) as { columns: Col[] };
      expect(body.columns.find((c) => c.member_id === a)?.connection_label).toBe("表示専用A");
      expect(body.columns.find((c) => c.member_id === b)?.connection_label).toBeNull();
      expect(
        body.columns
          .find((c) => c.member_id === a)
          ?.groups.working.cards.find((c) => c.card_key === jobId)?.current_stage,
      ).toBe("試験を開始");
      expect(JSON.stringify(body)).not.toContain(f.providerKey);
      expect(JSON.stringify(body)).not.toContain(f.providerId);
      expect(JSON.stringify(body)).not.toContain("private-summary-sentinel");
      async function pageStage() {
        const res = await userReq(url + "/cards?group=working&member_id=" + a, "GET");
        expect(res.status).toBe(200);
        const page = (await res.json()) as { cards: Row[] };
        expect(JSON.stringify(page)).not.toMatch(/private-summary-sentinel|private-phase-sentinel/);
        return page.cards.find((c) => c.card_key === jobId)?.current_stage;
      }
      expect(await pageStage()).toBe("試験を開始");
      await db
        .prepare("UPDATE job_live_progress SET attempt_generation = 1 WHERE job_id = ?")
        .bind(jobId)
        .run();
      expect(await pageStage()).toBeNull();
      await db
        .prepare(
          "UPDATE job_live_progress SET attempt_generation = 2, kind = 'public_summary' WHERE job_id = ?",
        )
        .bind(jobId)
        .run();
      expect(await pageStage()).toBeNull();
      await db
        .prepare(
          "UPDATE job_live_progress SET kind = 'phase', phase = 'private-phase-sentinel' WHERE job_id = ?",
        )
        .bind(jobId)
        .run();
      expect(await pageStage()).toBeNull();
    },
    testTimeout,
  );
});
