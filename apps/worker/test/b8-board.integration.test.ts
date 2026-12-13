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
  conversationId: string;
  members: [string, string];
};

describe("T-36 B8 EXP・バトン・議場ボード・ジョブ詳細", () => {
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
        .bind(providerId, `codex-${providerId}`, nowIso, nowIso),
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

    return { projectId, providerId, conversationId, members: [memberA, memberB] };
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
      eligible_provider_ids: [fixture.providerId],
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
      const approvalMsgId = id();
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
        approval_message_id: id(),
      });
      expect(diffOpRes.status).toBe(409);

      // EXP: AI +5, 本人 +10
      expect((await getMemberStats(memberA))?.rpg_exp).toBe(5);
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

      // 完了グループ：直近7日かつ20件、省略5件（直近超過2件＋7日より前3件）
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
});
