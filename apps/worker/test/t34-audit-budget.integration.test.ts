import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import { getJob, type JobRow } from "../src/jobs/shared";
import { BUDGET_LIMITS, createBudgetTracker } from "../src/observability/budget";
import { createDenialAggregator } from "../src/observability/denial-aggregation";
import { newId } from "../src/settings/members";
import { createHarness, type Harness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const timestamp = Date.parse("2026-01-01T12:00:00.500Z");
const nextDay = Date.parse("2026-01-02T12:00:00.500Z");
const now = () => timestamp;
const iso = new Date(timestamp).toISOString();
const password = "runner-test-password-1234";
const hookTimeout = 120_000;
const testTimeout = 60_000;
const providerDisplayName = "T34 private connection display name";
const runnerJobsPath = "/api/v1/runner/jobs";

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as ExecutionContext;

type Fixture = { provider: string; providerKey: string; member: string; conversation: string };

type Claim = {
  job: JobRow;
  lease_token: string;
  attempt_generation: number;
  session_plan: { mode: string; provider_session_id: string | null };
};

type AuditRow = {
  actor_type: string;
  actor_id: string;
  event_type: string;
  target_id: string | null;
  summary_json: string;
};

async function seedUser(harness: Harness, email: string, name: string): Promise<string> {
  const auth = createAuth(harness.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name } });
  return user.id;
}

async function signIn(harness: Harness, email: string): Promise<string> {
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
  return session.split(";", 1).join("");
}

async function seed(harness: Harness): Promise<Fixture> {
  const provider = newId(timestamp);
  const providerKey = `runner-${provider}`;
  const member = newId(timestamp);
  const conversation = newId(timestamp);
  const db = harness.appDb;

  await db.batch([
    db
      .prepare(
        `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, supports_server_session, created_at, updated_at
         ) VALUES (?, ?, ?, 'codex_exec', 1, ?, ?)`,
      )
      .bind(provider, providerKey, providerDisplayName, iso, iso),
    db
      .prepare(
        `INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
         VALUES (?, 'Member', ?, ?, ?)`,
      )
      .bind(member, provider, iso, iso),
    db
      .prepare(
        `INSERT INTO conversations (id, scope_type, created_at, updated_at)
         VALUES (?, 'main', ?, ?)`,
      )
      .bind(conversation, iso, iso),
  ]);

  return { provider, providerKey, member, conversation };
}

async function completion(claim: Claim) {
  const content_md = "確定応答";
  const runtime_env_id = "vm-a";
  const session_outcome = {
    mode: claim.session_plan.mode,
    provider_session_id: claim.session_plan.provider_session_id ?? "provider-session",
    actual_model: null,
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  };
  const payload_hash = await defaultWebCryptoSha256Hex(
    JSON.stringify({ content_md, runtime_env_id, session_outcome }),
  );

  return {
    lease_token: claim.lease_token,
    attempt_generation: claim.attempt_generation,
    result_id: `${claim.job.id}:${claim.attempt_generation}`,
    payload_hash,
    payload: { content_md },
    session_outcome,
    runtime_env_id,
  };
}

describe("T-34 監査と結果確定の予算", () => {
  let harness: Harness;
  let app: ReturnType<typeof createApp>;
  let ownerCookie: string;
  const ownerId = newId(timestamp);

  beforeAll(async () => {
    harness = await createHarness();
    app = createApp({ now });

    const email = "t34-owner@example.com";
    const subjectId = await seedUser(harness, email, "Owner");
    await harness.appDb
      .prepare(
        `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
         VALUES (?, ?, 'Owner', ?, ?)`,
      )
      .bind(ownerId, subjectId, iso, iso)
      .run();
    ownerCookie = await signIn(harness, email);
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  function post(
    targetApp: ReturnType<typeof createApp>,
    path: string,
    body: object,
    runner = false,
    env = harness.env,
  ) {
    return targetApp.fetch(
      new Request(`${PUBLIC_ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(runner
            ? { Authorization: `Bearer ${RUNNER_AUTH_TOKEN}` }
            : { Cookie: ownerCookie, Origin: PUBLIC_ORIGIN }),
        },
        body: JSON.stringify(body),
      }),
      env,
      ctx,
    );
  }

  async function accept(fixture: Fixture): Promise<string> {
    const messageId = newId(timestamp);
    const response = await post(app, `/api/v1/conversations/${fixture.conversation}/messages`, {
      message_id: messageId,
      content_md: `投稿 ${messageId}`,
      recipients: [{ member_id: fixture.member }],
    });
    expect(response.status).toBe(200);
    const ack = (await response.json()) as { ack: boolean; job_ids: string[] };
    expect(ack.ack).toBe(true);
    expect(ack.job_ids).toHaveLength(1);
    const [jobId] = ack.job_ids;
    if (!jobId) throw new Error("Missing job ID");
    return jobId;
  }

  async function auditRows(eventType: string): Promise<AuditRow[]> {
    const { results } = await harness.appDb
      .prepare(
        `SELECT actor_type, actor_id, event_type, target_id, summary_json
         FROM audit_logs WHERE event_type = ?`,
      )
      .bind(eventType)
      .all<AuditRow>();
    return results;
  }

  async function resultMessages(conversationId: string) {
    const { results } = await harness.appDb
      .prepare(
        `SELECT id, job_id, content_md FROM messages
         WHERE conversation_id = ? AND sender_type = 'ai_member'`,
      )
      .bind(conversationId)
      .all<{ id: string; job_id: string; content_md: string }>();
    return results;
  }

  test(
    "UI から queued ジョブを取り消すと監査を一度だけ記録する",
    async () => {
      const fixture = await seed(harness);
      const jobId = await accept(fixture);
      expect(await getJob(harness.appDb, jobId)).toMatchObject({ status: "queued" });

      const cancel = () => post(app, `/api/v1/jobs/${jobId}/cancel`, {});
      const response = await cancel();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "cancelled" });
      expect(await getJob(harness.appDb, jobId)).toMatchObject({ status: "cancelled" });

      const rows = await auditRows("job.manual_cancel");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        event_type: "job.manual_cancel",
        actor_type: "user",
        actor_id: ownerId,
        target_id: jobId,
      });

      const replay = await cancel();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ status: "cancelled" });
      expect(await auditRows("job.manual_cancel")).toEqual(rows);
    },
    testTimeout,
  );

  test(
    "期待状態を指定した取消は、状態が変わっているジョブを取り消さない（必須18）",
    async () => {
      const fixture = await seed(harness);
      const jobId = await accept(fixture);
      expect(await getJob(harness.appDb, jobId)).toMatchObject({ status: "queued" });

      // 確認済み状態（queued）と異なる期待状態では 409 で、ジョブは変わらない。
      const mismatch = await post(app, `/api/v1/jobs/${jobId}/cancel`, {
        expected_status: "running",
      });
      expect(mismatch.status).toBe(409);
      expect(await mismatch.json()).toMatchObject({
        error: "status_changed",
        current: { status: "queued" },
      });
      expect(await getJob(harness.appDb, jobId)).toMatchObject({ status: "queued" });
      const cancelAudits = (await auditRows("job.manual_cancel")).filter(
        (row) => row.target_id === jobId,
      );
      expect(cancelAudits).toHaveLength(0);

      // 期待状態が一致すれば従来どおり取り消せる。
      const matched = await post(app, `/api/v1/jobs/${jobId}/cancel`, {
        expected_status: "queued",
      });
      expect(matched.status).toBe(200);
      expect(await matched.json()).toEqual({ status: "cancelled" });
      expect(await getJob(harness.appDb, jobId)).toMatchObject({ status: "cancelled" });
    },
    testTimeout,
  );

  test(
    "メンバー作成と接続の状態変更を監査し、表示名を記録しない",
    async () => {
      const { provider } = await seed(harness);
      const memberName = "T34 private member name";
      const created = await post(app, "/api/v1/members", {
        name: memberName,
        provider_id: provider,
      });
      expect(created.status).toBe(201);
      const member = (await created.json()) as { id: string };

      const afterCreate = await auditRows("admin.operation");
      expect(afterCreate).toHaveLength(1);
      const [memberAudit] = afterCreate;
      if (!memberAudit) throw new Error("Missing member creation audit");
      expect(memberAudit).toMatchObject({
        event_type: "admin.operation",
        actor_type: "user",
        actor_id: ownerId,
        target_id: member.id,
      });
      expect(JSON.parse(memberAudit.summary_json)).toMatchObject({
        operation: "member.create",
        result: "ok",
      });
      expect(memberAudit.summary_json).not.toContain(memberName);

      const setEnabled = (is_enabled: 0 | 1) =>
        post(app, `/api/v1/providers/${provider}/enabled`, { is_enabled });

      const unchanged = await setEnabled(1);
      expect(unchanged.status).toBe(200);
      expect(await unchanged.json()).toMatchObject({ is_enabled: 1 });
      expect(await auditRows("admin.operation")).toEqual(afterCreate);

      const disabled = await setEnabled(0);
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toMatchObject({ is_enabled: 0 });

      const afterDisable = await auditRows("admin.operation");
      expect(afterDisable).toHaveLength(2);
      const connectionAudit = afterDisable.find((row) => row.target_id === provider);
      if (!connectionAudit) throw new Error("Missing connection audit");
      expect(connectionAudit).toMatchObject({ actor_type: "user", actor_id: ownerId });
      expect(JSON.parse(connectionAudit.summary_json)).toMatchObject({
        operation: "provider.enabled",
        result: "ok",
        changed_fields: ["is_enabled"],
      });
      expect(JSON.parse(connectionAudit.summary_json)).not.toHaveProperty("is_enabled");
      expect(connectionAudit.summary_json).not.toContain(providerDisplayName);
      expect(connectionAudit.summary_json).not.toContain(`runner-${provider}`);

      const replay = await setEnabled(0);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ is_enabled: 0 });
      expect(await auditRows("admin.operation")).toHaveLength(2);
    },
    testTimeout,
  );

  test(
    "認証済みユーザーへの拒否を scheduled で主体ごとに1件へ集約する",
    async () => {
      let denialNow = timestamp;
      const denialClock = () => denialNow;
      const email = "t34-second@example.com";
      const subjectId = await seedUser(harness, email, "Second user");
      const cookie = await signIn(harness, email);
      const otherEmail = "t34-third@example.com";
      const otherSubjectId = await seedUser(harness, otherEmail, "Third user");
      const otherCookie = await signIn(harness, otherEmail);
      const budget = createBudgetTracker(denialClock);
      const denials = createDenialAggregator(denialClock);
      const denialApp = createApp({ now: denialClock, budget, denials });

      const unauthenticated = await denialApp.fetch(
        new Request(`${PUBLIC_ORIGIN}/api/v1/me`),
        harness.env,
        ctx,
      );
      expect(unauthenticated.status).toBe(401);

      const deny = async (sessionCookie: string, attempts: number) => {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          const response = await denialApp.fetch(
            new Request(`${PUBLIC_ORIGIN}/api/v1/me`, { headers: { Cookie: sessionCookie } }),
            harness.env,
            ctx,
          );
          expect(response.status).toBe(403);
          expect(await response.json()).toEqual({ error: "forbidden" });
        }
      };
      await deny(cookie, 3);
      await deny(otherCookie, 2);

      // 窓が閉じる前の flush では保存されない（進行中の窓は集約を維持する）。
      await denialApp.scheduled({ scheduledTime: denialNow } as ScheduledEvent, harness.env, ctx);
      expect(await auditRows("authz.denied_aggregated")).toHaveLength(0);

      // 窓（5分）が閉じてから flush すると、主体ごとに1行へ集約される。
      denialNow = timestamp + 6 * 60 * 1_000;
      await denialApp.scheduled({ scheduledTime: denialNow } as ScheduledEvent, harness.env, ctx);

      const rows = await auditRows("authz.denied_aggregated");
      expect(rows).toHaveLength(2);
      const byActor = new Map(rows.map((row) => [row.actor_id, row]));
      const audit = byActor.get(subjectId);
      if (!audit) throw new Error("Missing aggregated denial audit");
      expect(audit).toMatchObject({
        actor_type: "user",
        actor_id: subjectId,
        target_id: subjectId,
      });
      expect(JSON.parse(audit.summary_json)).toMatchObject({
        operation: "require_single_user",
        reason: "single_user_mismatch",
        count: 3,
      });
      expect(audit.summary_json).not.toContain("/api/v1/me");
      const otherAudit = byActor.get(otherSubjectId);
      if (!otherAudit) throw new Error("Missing other aggregated denial audit");
      expect(JSON.parse(otherAudit.summary_json)).toMatchObject({ count: 2 });
    },
    testTimeout,
  );

  test(
    "予算枯渇時は確定を保留し、回復後に同じ世代の結果を一度だけ確定する",
    async () => {
      const fixture = await seed(harness);
      const jobId = await accept(fixture);
      const claimed = await post(
        app,
        `${runnerJobsPath}/claim`,
        {
          runner_id: "runner-test",
          runtime_env_id: "vm-a",
          eligible_provider_ids: [fixture.providerKey],
        },
        true,
      );
      expect(claimed.status).toBe(200);
      const claim = (await claimed.json()) as Claim;
      expect(claim.job.id).toBe(jobId);

      const budget = createBudgetTracker(now);
      for (let count = 0; count < BUDGET_LIMITS.consumers.result_commit.requests; count += 1) {
        budget.recordRequest("result_commit");
      }
      expect(budget.level("result_commit")).toBe("exhausted");
      const limitedApp = createApp({ now, budget, denials: createDenialAggregator(now) });

      const batchMeta: D1Result["meta"][][] = [];
      const appDb = harness.appDb;
      const observedDb = new Proxy(appDb, {
        get(target, property) {
          if (property === "batch") {
            return async <T>(statements: D1PreparedStatement[]) => {
              const results = await target.batch<T>(statements);
              batchMeta.push(results.map(({ meta }) => meta));
              return results;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const env = { ...harness.env, APP_DB: observedDb };
      const body = await completion(claim);
      const complete = (targetApp: ReturnType<typeof createApp>) =>
        post(targetApp, `${runnerJobsPath}/${jobId}/complete`, body, true, env);

      const before = await getJob(harness.appDb, jobId);
      expect(before).toMatchObject({
        status: "running",
        attempt_generation: claim.attempt_generation,
        result_message_id: null,
      });

      const deferred = await complete(limitedApp);
      expect(deferred.status).toBe(503);
      expect(await deferred.json()).toEqual({
        error: "budget_exhausted",
        retry_after_sec: 43_200,
      });
      // 保留時は読み取りだけが走り、書き込み（changes / rows_written）は一切発生しない。
      expect(batchMeta.length).toBeGreaterThan(0);
      for (const metas of batchMeta) {
        for (const meta of metas) {
          expect(meta.changes ?? 0).toBe(0);
          expect(meta.rows_written ?? 0).toBe(0);
        }
      }
      batchMeta.length = 0;
      expect(await getJob(harness.appDb, jobId)).toEqual(before);
      expect(await resultMessages(fixture.conversation)).toEqual([]);

      const recoveredBudget = createBudgetTracker(() => nextDay);
      const recoveredApp = createApp({
        now,
        budget: recoveredBudget,
        denials: createDenialAggregator(now),
      });
      const committed = await complete(recoveredApp);
      expect(committed.status).toBe(200);
      const ack = await committed.json();
      expect(ack).toMatchObject({ result_id: body.result_id, committed: true });

      const messages = await resultMessages(fixture.conversation);
      expect(messages).toEqual([
        expect.objectContaining({ job_id: jobId, content_md: body.payload.content_md }),
      ]);
      expect(await getJob(harness.appDb, jobId)).toMatchObject({
        status: "completed",
        attempt_generation: claim.attempt_generation,
        result_id: body.result_id,
        result_message_id: messages[0]?.id,
      });

      // 確定バッチ（最終文の changes が 1）がちょうど1回だけ実行されている。
      const commitBatches = batchMeta.filter((metas) => metas.at(-1)?.changes === 1);
      expect(commitBatches).toHaveLength(1);
      const allMetas = batchMeta.flat();
      const usage = recoveredBudget.usage("result_commit");
      expect(usage.requests).toBe(1);
      if (allMetas.some((entry) => typeof entry?.rows_written === "number")) {
        expect(usage.rowsWritten).toBeGreaterThan(0);
        // 書き込みは確定バッチ経由のみで、読み取りバッチは書かない。
        expect(usage.rowsWritten).toBe(
          allMetas.reduce((total, entry) => total + (entry?.rows_written ?? 0), 0),
        );
      }
      if (allMetas.some((entry) => typeof entry?.rows_read === "number")) {
        // 読み取りは確定バッチ分に加え、ジョブ・接続・履歴の事前読み取り分も計上される。
        const batchReads = allMetas.reduce((total, entry) => total + (entry?.rows_read ?? 0), 0);
        expect(usage.rowsRead).toBeGreaterThanOrEqual(batchReads);
        expect(usage.rowsRead).toBeGreaterThan(0);
      }

      const batchesBeforeReplay = batchMeta.length;
      const limitedUsageBefore = budget.usage("result_commit");
      const replay = await complete(limitedApp);
      expect(replay.status).toBe(200);
      // 冪等再送でも、ジョブ読み取りと ACK 生成の SELECT は result_commit に計上される。
      const limitedUsageAfter = budget.usage("result_commit");
      expect(limitedUsageAfter.rowsRead).toBeGreaterThan(limitedUsageBefore.rowsRead);
      expect(limitedUsageAfter.rowsWritten).toBe(limitedUsageBefore.rowsWritten);
      expect(await replay.json()).toEqual(ack);
      // 再送は冪等 ACK のみで、新たな書き込みバッチは発生しない。
      for (const metas of batchMeta.slice(batchesBeforeReplay)) {
        for (const meta of metas) {
          expect(meta.changes ?? 0).toBe(0);
        }
      }
      expect(await resultMessages(fixture.conversation)).toEqual(messages);
    },
    testTimeout,
  );
});
