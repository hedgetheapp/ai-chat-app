import { afterAll, beforeAll, describe, expect, test } from "vitest";
import worker from "../src/index";
import { getJob, type JobRow } from "../src/jobs/shared";
import { runLeaseSweep } from "../src/jobs/sweep";
import { AUDIT_EVENT_TYPES } from "../src/observability/audit";
import { BUDGET_LIMITS, createBudgetTracker } from "../src/observability/budget";
import { newId } from "../src/settings/members";
import { createHarness, type Harness } from "./harness";

const initial = Date.parse("2026-01-01T00:00:00.000Z");
const now = () => initial;
const iso = new Date(initial).toISOString();
const future = "9999-12-31T23:59:59.999Z";
const hookTimeout = 120_000;
const testTimeout = 60_000;

type SeedOptions = Partial<
  Pick<
    JobRow,
    | "retry_policy"
    | "cancel_requested"
    | "attempt_generation"
    | "max_attempts"
    | "lease_expires_at"
    | "lease_token"
    | "error_code"
    | "error_message"
  >
>;

describe("T-34 lease sweep", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  async function seed(options: SeedOptions = {}) {
    const job = {
      retry_policy: "at_least_once",
      cancel_requested: 0,
      attempt_generation: 1,
      max_attempts: 3,
      lease_expires_at: iso,
      lease_token: "sweep-test-lease",
      error_code: null,
      error_message: null,
      ...options,
    };
    const id = newId(initial);
    const provider = newId(initial);
    const member = newId(initial);
    const conversation = newId(initial);
    const message = newId(initial);
    const session = newId(initial);
    const db = harness.appDb;

    await db.batch([
      db
        .prepare(
          `INSERT INTO ai_providers (
             id, provider_key, display_name, adapter_type, supports_server_session,
             created_at, updated_at
           ) VALUES (?, ?, 'Codex', 'codex_exec', 1, ?, ?)`,
        )
        .bind(provider, `sweep-${provider}`, iso, iso),
      db
        .prepare(
          `INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
           VALUES (?, 'Member', ?, ?, ?)`,
        )
        .bind(member, provider, iso, iso),
      db
        .prepare(
          `INSERT INTO conversations (
             id, scope_type, last_turn_seq, last_server_seq, created_at, updated_at
           ) VALUES (?, 'main', 1, 1, ?, ?)`,
        )
        .bind(conversation, iso, iso),
      db
        .prepare(
          `INSERT INTO messages (
             id, conversation_id, server_seq, turn_seq, sender_type, content_md,
             delivery_status, created_at, updated_at
           ) VALUES (?, ?, 1, 1, 'user', '投稿', 'completed', ?, ?)`,
        )
        .bind(message, conversation, iso, iso),
      db
        .prepare(
          `INSERT INTO ai_execution_sessions (
             id, provider_id, member_id, conversation_id, session_mode,
             in_flight_job_id, in_flight_generation, effective_config_hash,
             last_used_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'server_managed_aux', ?, ?, 'test-config', ?, ?, ?)`,
        )
        .bind(session, provider, member, conversation, id, job.attempt_generation, iso, iso, iso),
      db
        .prepare(
          `INSERT INTO ai_jobs (
             id, message_id, conversation_id, turn_group_id, turn_seq, target_member_id,
             provider_id, effective_config_hash, execution_session_id, job_type, status,
             retry_policy, cancel_requested, attempt_generation, max_attempts,
             lease_expires_at, lease_token, error_code, error_message, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 1, ?, ?, 'test-config', ?, 'chat_reply', 'running',
                     ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          message,
          conversation,
          message,
          member,
          provider,
          session,
          job.retry_policy,
          job.cancel_requested,
          job.attempt_generation,
          job.max_attempts,
          job.lease_expires_at,
          job.lease_token,
          job.error_code,
          job.error_message,
          iso,
          iso,
        ),
    ]);

    return { id, conversation, session };
  }

  async function auditRows(id: string) {
    const { results } = await harness.appDb
      .prepare(
        `SELECT actor_type, actor_id, target_type, trace_id, summary_json FROM audit_logs
         WHERE target_id = ? AND event_type = ?`,
      )
      .bind(id, AUDIT_EVENT_TYPES.leaseSweep)
      .all<{
        actor_type: string;
        actor_id: string;
        target_type: string;
        trace_id: string;
        summary_json: string;
      }>();
    return results;
  }

  async function messages(conversation: string) {
    const { results } = await harness.appDb
      .prepare(
        `SELECT sender_type, structured_actions_json FROM messages
         WHERE conversation_id = ? ORDER BY server_seq`,
      )
      .bind(conversation)
      .all<{ sender_type: string; structured_actions_json: string | null }>();
    return results;
  }

  function readSession(id: string) {
    return harness.appDb
      .prepare(
        `SELECT continuity_state, invalidated_reason, in_flight_job_id, in_flight_generation
         FROM ai_execution_sessions WHERE id = ?`,
      )
      .bind(id)
      .first();
  }

  async function expectArrival(
    fixture: { id: string; conversation: string },
    status: string,
    errorCode: string | null,
  ) {
    const history = await messages(fixture.conversation);
    expect(history.map(({ sender_type }) => sender_type)).toEqual(["user", "system"]);
    expect(JSON.parse(history[1]?.structured_actions_json ?? "null")).toEqual({
      type: "job_state",
      job_id: fixture.id,
      status,
      error_code: errorCode,
    });
  }

  test(
    "期限と現在時刻が等しい場合、取消要求があっても manual_review を優先する",
    async () => {
      const fixture = await seed({
        retry_policy: "manual_review_on_unknown",
        cancel_requested: 1,
      });
      expect(await runLeaseSweep(harness.appDb, { now })).toEqual({ examined: 1, processed: 1 });
      expect(await getJob(harness.appDb, fixture.id)).toMatchObject({
        status: "manual_review",
        error_code: "EXECUTION_OUTCOME_UNKNOWN",
        ended_at: iso,
      });
      await expectArrival(fixture, "manual_review", "EXECUTION_OUTCOME_UNKNOWN");
      const audits = await auditRows(fixture.id);
      expect(audits).toEqual([
        {
          actor_type: "worker",
          actor_id: "lease-sweep",
          target_type: "ai_job",
          trace_id: fixture.id,
          summary_json: expect.any(String),
        },
      ]);
      expect(JSON.parse(audits[0]?.summary_json ?? "null")).toEqual({
        disposition: "manual_review",
        attempt_generation: 1,
        retry_policy: "manual_review_on_unknown",
        cancel_requested: 1,
      });
      expect(await readSession(fixture.session)).toEqual({
        continuity_state: "dirty_uncommitted",
        invalidated_reason: "lease_expired",
        in_flight_job_id: null,
        in_flight_generation: null,
      });
    },
    testTimeout,
  );

  test(
    "取消要求付きの失効を cancelled に確定し、途中本文を保存しない",
    async () => {
      const fixture = await seed({ cancel_requested: 1 });
      expect(await runLeaseSweep(harness.appDb, { now })).toEqual({ examined: 1, processed: 1 });
      expect(await getJob(harness.appDb, fixture.id)).toMatchObject({
        status: "cancelled",
        error_code: null,
        error_message: null,
        ended_at: iso,
      });
      await expectArrival(fixture, "cancelled", null);
      expect(await auditRows(fixture.id)).toHaveLength(1);
    },
    testTimeout,
  );

  test(
    "再試行枠を使い切った失効を failed に確定し、直前の障害を残す",
    async () => {
      const fixture = await seed({
        attempt_generation: 3,
        lease_token: null,
        error_code: "CLI_TIMEOUT",
        error_message: "直前の試行がタイムアウト",
      });
      expect(await runLeaseSweep(harness.appDb, { now })).toEqual({ examined: 1, processed: 1 });
      expect(await getJob(harness.appDb, fixture.id)).toMatchObject({
        status: "failed",
        error_code: "ATTEMPTS_EXHAUSTED",
        // 項目8の契約変更：引き継ぐのは原因コードとその定型説明で、前試行の自由文ではない。
        error_message: '["CLI_TIMEOUT"] 処理が制限時間内に完了しませんでした。',
        ended_at: iso,
      });
      await expectArrival(fixture, "failed", "ATTEMPTS_EXHAUSTED");
      expect(await auditRows(fixture.id)).toHaveLength(1);
    },
    testTimeout,
  );

  test(
    "再試行枠が残り取消要求のない失効は抽出しない",
    async () => {
      const fixture = await seed();
      expect(await runLeaseSweep(harness.appDb, { now })).toEqual({ examined: 0, processed: 0 });
      expect(await getJob(harness.appDb, fixture.id)).toMatchObject({
        status: "running",
        lease_token: "sweep-test-lease",
        attempt_generation: 1,
      });
      expect(await auditRows(fixture.id)).toHaveLength(0);
    },
    testTimeout,
  );

  test(
    "抽出前に延長された lease は対象外になる",
    async () => {
      const fixture = await seed({ retry_policy: "manual_review_on_unknown" });
      await harness.appDb
        .prepare("UPDATE ai_jobs SET lease_expires_at = ? WHERE id = ?")
        .bind(future, fixture.id)
        .run();

      expect(await runLeaseSweep(harness.appDb, { now })).toEqual({ examined: 0, processed: 0 });
      expect(await getJob(harness.appDb, fixture.id)).toMatchObject({
        status: "running",
        lease_expires_at: future,
      });
      expect(await auditRows(fixture.id)).toHaveLength(0);
    },
    testTimeout,
  );

  test(
    "候補の抽出後に lease が延長されるとバッチの全書き込みが無効になる",
    async () => {
      const fixture = await seed({ retry_policy: "manual_review_on_unknown" });
      const db = harness.appDb;
      let observedChanges: number[] | undefined;
      const guardedDb = new Proxy(db, {
        get(target, property) {
          if (property === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              await target
                .prepare("UPDATE ai_jobs SET lease_expires_at = ? WHERE id = ?")
                .bind(future, fixture.id)
                .run();
              const results = await target.batch(statements);
              // runLeaseSweep の例外捕捉に飲まれないよう、検証は戻ってから行う。
              observedChanges = results.map(({ meta }) => meta.changes);
              return results;
            };
          }
          if (property === "prepare") return target.prepare.bind(target);
          return Reflect.get(target, property);
        },
      });

      expect(await runLeaseSweep(guardedDb, { now })).toEqual({ examined: 1, processed: 0 });
      expect(observedChanges).toEqual([0, 0, 0, 0, 0, 0]);
      expect(await getJob(db, fixture.id)).toMatchObject({
        status: "running",
        lease_expires_at: future,
      });
      expect(await messages(fixture.conversation)).toHaveLength(1);
      expect(await readSession(fixture.session)).toMatchObject({
        continuity_state: "clean",
        in_flight_job_id: fixture.id,
        in_flight_generation: 1,
      });
      expect(await auditRows(fixture.id)).toHaveLength(0);
    },
    testTimeout,
  );

  test(
    "スイープを再実行しても到達記録と監査行は増えない",
    async () => {
      const fixture = await seed({ retry_policy: "manual_review_on_unknown" });
      expect(await runLeaseSweep(harness.appDb, { now })).toEqual({ examined: 1, processed: 1 });
      expect(await runLeaseSweep(harness.appDb, { now })).toEqual({ examined: 0, processed: 0 });
      await expectArrival(fixture, "manual_review", "EXECUTION_OUTCOME_UNKNOWN");
      expect(await auditRows(fixture.id)).toHaveLength(1);
    },
    testTimeout,
  );

  test(
    "既定の scheduled ハンドラが失効ジョブを処分する",
    async () => {
      const fixture = await seed({ retry_policy: "manual_review_on_unknown" });
      const event = { scheduledTime: Date.now(), cron: "* * * * *" } as ScheduledEvent;
      await worker.scheduled(event, harness.env, {} as ExecutionContext);

      expect(await getJob(harness.appDb, fixture.id)).toMatchObject({
        status: "manual_review",
        error_code: "EXECUTION_OUTCOME_UNKNOWN",
      });
      expect(await auditRows(fixture.id)).toHaveLength(1);
    },
    testTimeout,
  );

  test(
    "書き込み残量が1処分の見積もりを下回ると抽出しない",
    async () => {
      const fixture = await seed({ retry_policy: "manual_review_on_unknown" });
      const budget = createBudgetTracker(now);
      budget.recordD1("sweep", 0, BUDGET_LIMITS.consumers.sweep.rowsWritten - 5);

      expect(await runLeaseSweep(harness.appDb, { now, budget })).toEqual({
        examined: 0,
        processed: 0,
      });
      expect(budget.usage("sweep").rowsRead).toBe(0);
      expect(await getJob(harness.appDb, fixture.id)).toMatchObject({ status: "running" });
      expect(await auditRows(fixture.id)).toHaveLength(0);
    },
    testTimeout,
  );

  test(
    "監査文の実績は監査文自身の meta で audit 主体へ帰属する",
    async () => {
      const fixture = await seed({ retry_policy: "manual_review_on_unknown" });
      const db = harness.appDb;
      const captured: D1Result[][] = [];
      const observedDb = new Proxy(db, {
        get(target, property) {
          if (property === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              const results = await target.batch(statements);
              captured.push(results);
              return results;
            };
          }
          if (property === "prepare") return target.prepare.bind(target);
          return Reflect.get(target, property);
        },
      });
      const budget = createBudgetTracker(now);

      const outcome = await runLeaseSweep(observedDb, { now, budget });
      expect(outcome.processed).toBeGreaterThan(0);
      expect(await getJob(harness.appDb, fixture.id)).toMatchObject({ status: "manual_review" });

      // 他テストの残存ジョブも処分され得るため、検証は全処分バッチの合算で行う。
      const dispositions = captured.filter((results) => results.length === 6);
      expect(dispositions.length).toBe(outcome.processed);
      const auditRead = dispositions.reduce(
        (sum, results) => sum + (results[3]?.meta.rows_read ?? 0),
        0,
      );
      const auditWritten = dispositions.reduce(
        (sum, results) => sum + (results[3]?.meta.rows_written ?? 0),
        0,
      );
      expect(auditWritten).toBeGreaterThan(0);

      // 監査主体の実績は監査文自身の meta の合算と一致する（固定値ではない）。
      expect(budget.usage("audit")).toEqual({
        requests: 0,
        rowsRead: auditRead,
        rowsWritten: auditWritten,
      });
      const totalWritten = captured
        .flat()
        .reduce((sum, result) => sum + result.meta.rows_written, 0);
      expect(budget.usage("sweep").rowsWritten).toBe(totalWritten - auditWritten);
      // 全体量は物理量として一度だけ数える。
      expect(budget.globalUsage().rowsWritten).toBe(totalWritten);
    },
    testTimeout,
  );

  test(
    "sweep のリクエスト予算が枯渇していると書き込み残量があっても抽出しない",
    async () => {
      const fixture = await seed({ retry_policy: "manual_review_on_unknown" });
      const budget = createBudgetTracker(now);
      for (let count = 0; count < BUDGET_LIMITS.consumers.sweep.requests; count += 1) {
        budget.recordRequest("sweep");
      }
      expect(budget.level("sweep")).toBe("exhausted");
      expect(budget.remainingWrites("sweep")).toBeGreaterThan(0);

      expect(await runLeaseSweep(harness.appDb, { now, budget })).toEqual({
        examined: 0,
        processed: 0,
      });
      expect(await getJob(harness.appDb, fixture.id)).toMatchObject({ status: "running" });
      expect(await auditRows(fixture.id)).toHaveLength(0);
    },
    testTimeout,
  );
});
