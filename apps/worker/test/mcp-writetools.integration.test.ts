/**
 * 段1 書き込み道具の統合試験。設計 §9 のうちアプリ側分を実測する。
 * 段2送り（このファイルには入れない）：受け手のローカル実行台帳に依存する
 * 否定ケース（§9-1 の同一論理記録のケース、§9-2 の再開の否定ケース、
 * §9-4 の受け手側分、§9-10 のチャット経路分）。
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toolError } from "../src/mcp/errors";
import type { McpErrorCode } from "../src/mcp/types";
import {
  createHarness,
  type Harness,
  PUBLIC_ORIGIN,
  RUNNER_AUTH_TOKEN,
  splitSqlStatements,
} from "./harness";

const ACTOR_SECRET = "actor-secret-w1";
const VIEWER_SECRET = "viewer-secret-w1";
const T0 = "2026-12-25T00:00:00.000Z";
const FAR = "2099-01-01T00:00:00.000Z";
const hookTimeout = 120_000;
const testTimeout = 60_000;

type Value = string | number | null;
type Values = Record<string, Value>;
type Column = { name: string; notnull: number; dflt_value: string | null; pk: number };
type Db = Harness["appDb"];

function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error("invalid fixture identifier");
  return '"' + name + '"';
}

async function insert(db: Db, table: string, fixed: Values, extras: Values = {}): Promise<void> {
  const columns = (await db.prepare("PRAGMA table_info(" + ident(table) + ")").all<Column>())
    .results;
  const names = new Set(columns.map((c) => c.name));
  for (const key of Object.keys(fixed)) {
    if (!names.has(key)) throw new Error("fixture: missing expected column " + table + "." + key);
  }
  const row: Values = { ...fixed };
  for (const [key, value] of Object.entries(extras)) {
    if (names.has(key) && !(key in row)) row[key] = value;
  }
  for (const c of columns) {
    if ((c.notnull || c.pk) && c.dflt_value === null && !(c.name in row)) {
      throw new Error("fixture: unmapped required column " + table + "." + c.name);
    }
  }
  const entries = Object.entries(row);
  const keys = entries.map(([key]) => ident(key)).join(", ");
  const params = entries.map(() => "?").join(", ");
  await db
    .prepare("INSERT INTO " + ident(table) + " (" + keys + ") VALUES (" + params + ")")
    .bind(...entries.map(([, value]) => value))
    .run();
}

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

async function seed(db: Db): Promise<void> {
  const ts = { created_at: T0, updated_at: T0 };
  await insert(db, "ai_providers", {
    ...ts,
    id: "prov-w",
    provider_key: "muse_gadget",
    display_name: "Fixture W",
    adapter_type: "muse_gadget",
    is_enabled: 1,
    supports_model_selection: 0,
    supports_effort_selection: 0,
    supports_custom_prompt: 0,
    supports_usage_reporting: 0,
    supports_server_session: 1,
    supports_file_injection: 0,
    supports_streaming: 0,
  });
  await insert(db, "ai_providers", {
    ...ts,
    id: "prov-o",
    provider_key: "other_fixture",
    display_name: "Fixture O",
    adapter_type: "gemini_agy",
    is_enabled: 1,
    supports_model_selection: 0,
    supports_effort_selection: 0,
    supports_custom_prompt: 0,
    supports_usage_reporting: 0,
    supports_server_session: 0,
    supports_file_injection: 0,
    supports_streaming: 0,
  });
  await insert(db, "ai_members", {
    ...ts,
    id: "m-w",
    name: "Member W",
    provider_id: "prov-w",
    is_archived: 0,
  });
  await insert(db, "ai_members", {
    ...ts,
    id: "m-x",
    name: "Member X",
    provider_id: "prov-o",
    is_archived: 0,
  });
  await insert(db, "projects", { ...ts, id: "p-w", name: "Project W", status: "active" });
  await insert(db, "projects", { ...ts, id: "p-out", name: "Project Out", status: "active" });
  await insert(db, "project_members", {
    ...ts,
    id: "pm-w",
    project_id: "p-w",
    member_id: "m-w",
    is_active: 1,
  });
  await insert(db, "project_members", {
    ...ts,
    id: "pm-x",
    project_id: "p-w",
    member_id: "m-x",
    is_active: 1,
  });
  await insert(db, "mcp_connections", {
    ...ts,
    id: "conn-w",
    display_name: "Actor W",
    member_id: "m-w",
    qualification: "actor",
    status: "active",
    include_main: 0,
    secret_hash_current: sha(ACTOR_SECRET),
    expires_at: FAR,
  });
  await insert(db, "mcp_connections", {
    ...ts,
    id: "conn-v",
    display_name: "Viewer W",
    member_id: "m-w",
    qualification: "viewer",
    status: "active",
    include_main: 0,
    secret_hash_current: sha(VIEWER_SECRET),
  });
  await insert(db, "mcp_connection_project_grants", {
    ...ts,
    id: "grant-w",
    connection_id: "conn-w",
    project_id: "p-w",
    is_active: 1,
    revoked_at: null,
  });
  await insert(db, "mcp_connection_project_grants", {
    ...ts,
    id: "grant-v",
    connection_id: "conn-v",
    project_id: "p-w",
    is_active: 1,
    revoked_at: null,
  });
  await insert(db, "conversations", {
    ...ts,
    id: "conv-w",
    project_id: "p-w",
    scope_type: "project_stream",
    last_server_seq: 1,
    last_turn_seq: 1,
    last_message_at: T0,
  });
  await insert(db, "messages", {
    ...ts,
    id: "msg-w1",
    conversation_id: "conv-w",
    project_id: "p-w",
    server_seq: 1,
    turn_seq: 1,
    sender_type: "user",
    content_md: "fixture request",
    delivery_status: "accepted",
  });
}

let jobSeq = 0;
async function addJob(db: Db, over: Values = {}): Promise<string> {
  jobSeq += 1;
  const id = "job-w" + jobSeq;
  await insert(
    db,
    "ai_jobs",
    {
      id,
      message_id: "msg-w1",
      conversation_id: "conv-w",
      project_id: "p-w",
      turn_group_id: "msg-w1",
      turn_seq: 1,
      target_member_id: "m-w",
      provider_id: "prov-w",
      effective_config_hash: "w1".repeat(32),
      job_type: "chat_reply",
      status: "queued",
      cancel_requested: 0,
      attempt_generation: 0,
      lease_token: null,
      lease_expires_at: null,
      created_at: T0,
      updated_at: T0,
    },
    over,
  );
  return id;
}

type ToolOutcome =
  | { ok: true; data: Record<string, unknown>; nextCursor: string | null }
  | { ok: false; code: string; message: string };

async function callTool(
  h: Harness,
  secret: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  const res = await h.dispatchFetch(PUBLIC_ORIGIN + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer " + secret,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await res.json()) as {
    result?: { isError: boolean; structuredContent: Record<string, unknown> };
  };
  const result = body.result;
  if (!result) throw new Error("no JSON-RPC result (HTTP " + res.status + ")");
  if (result.isError) {
    const error = result.structuredContent.error as { code: string; message: string };
    return { ok: false, code: error.code, message: error.message };
  }
  const envelope = result.structuredContent as unknown as {
    data: Record<string, unknown>;
    next_cursor?: string | null;
  };
  return { ok: true, data: envelope.data, nextCursor: envelope.next_cursor ?? null };
}

async function claimOk(h: Harness, jobId: string, executor: string, requestId: string) {
  const r = await callTool(h, ACTOR_SECRET, "claim_job", {
    job_id: jobId,
    executor_instance_id: executor,
    claim_request_id: requestId,
  });
  if (!r.ok) throw new Error("claim failed: " + r.code);
  return r.data as { attempt_generation: number; lease_token: string; lease_expires_at: string };
}

// ---- ここから下は試験側の道具（骨組みの道具は変更しない） ----

/** 過去の時刻。lease を失効させる向きにだけ使う。 */
const PAST = "2000-01-01T00:00:00.000Z";

/** ai_jobs の1行。骨組みの addJob は固定列を差し替えられないので、直接 insert する時に使う。 */
function jobRow(over: Values): Values {
  return {
    id: "job-d",
    message_id: "msg-w1",
    conversation_id: "conv-w",
    project_id: "p-w",
    turn_group_id: "msg-w1",
    turn_seq: 1,
    target_member_id: "m-w",
    provider_id: "prov-w",
    effective_config_hash: "w1".repeat(32),
    job_type: "chat_reply",
    status: "queued",
    cancel_requested: 0,
    attempt_generation: 0,
    lease_token: null,
    lease_expires_at: null,
    created_at: T0,
    updated_at: T0,
    ...over,
  };
}

/**
 * 実行中の lease を過去へ倒す。
 * claim の同時実行ガードは会話×宛先メンバー単位なので、前の試験が残した生きている lease を
 * そのままにすると、後続の試験の claim が already_claimed で落ちる。時間は進めない。
 */
async function expireLiveLeases(db: Db): Promise<void> {
  await db
    .prepare(
      "UPDATE ai_jobs SET lease_expires_at = ? WHERE status = 'running' AND lease_expires_at > ?",
    )
    .bind(PAST, PAST)
    .run();
}

async function readJob(db: Db, id: string): Promise<Values> {
  const row = await db.prepare("SELECT * FROM ai_jobs WHERE id = ?").bind(id).first<Values>();
  if (row === null) throw new Error("missing fixture job " + id);
  return row;
}

async function countMessages(db: Db, jobId: string, senderType?: string): Promise<number> {
  const sql =
    senderType === undefined
      ? "SELECT COUNT(*) AS n FROM messages WHERE job_id = ?"
      : "SELECT COUNT(*) AS n FROM messages WHERE job_id = ? AND sender_type = ?";
  const binds = senderType === undefined ? [jobId] : [jobId, senderType];
  const row = await db
    .prepare(sql)
    .bind(...binds)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function countRows(db: Db, table: string): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM " + ident(table)).first<{ n: number }>();
  return row?.n ?? 0;
}

/** 進捗行の数（1ジョブ1行の upsert なので、書けていれば1、書けていなければ0）。 */
async function countProgressRows(db: Db, jobId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM job_live_progress WHERE job_id = ?")
    .bind(jobId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** 進捗行の中身。受理番号はサーバー側で決まるので、書いた後に引き直して見る。 */
async function readProgress(
  db: Db,
  jobId: string,
): Promise<{ accepted_seq: number; phase: string; live_text: string | null }> {
  const row = await db
    .prepare("SELECT accepted_seq, phase, live_text FROM job_live_progress WHERE job_id = ?")
    .bind(jobId)
    .first<{ accepted_seq: number; phase: string; live_text: string | null }>();
  if (row === null) throw new Error("missing progress row for " + jobId);
  return row;
}

/** 実時刻で lease が延びることを見るための待ち。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function okData(outcome: ToolOutcome): Record<string, unknown> {
  if (!outcome.ok) throw new Error("expected success but got " + outcome.code);
  return outcome.data;
}

/**
 * 失敗の業務コードと固定文言を確かめる（どのガードで落ちたかは実装が漏らさない）。
 * 文言は実装（src/mcp/errors.ts）の表をそのまま引いて照合する。
 */
function expectRefusal(outcome: ToolOutcome, code: string): void {
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) {
    expect(outcome.code).toBe(code);
    expect(outcome.message).toBe(toolError(code as McpErrorCode).message);
  }
}

/** 生の HTTP 応答を見るための送信（403 の本文と tools/list の確認に使う）。 */
function mcpPost(h: Harness, secret: string, body: Record<string, unknown>): Promise<Response> {
  return h.dispatchFetch(PUBLIC_ORIGIN + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer " + secret,
    },
    body: JSON.stringify(body),
  });
}

async function toolNames(h: Harness, secret: string): Promise<string[]> {
  const res = await mcpPost(h, secret, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: { tools?: Array<{ name: string }> } };
  return (body.result?.tools ?? []).map((tool) => tool.name).sort();
}

async function expectInactive(h: Harness, secret: string): Promise<void> {
  const res = await mcpPost(h, secret, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  });
  expect(res.status).toBe(403);
  expect(await res.json()).toStrictEqual({ error: "connection_inactive" });
}

describe("MCP 書き口 D1：書き込み道具の統合試験", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  it(
    "1: 同時 claim は1件だけ成立し、敗者は再試行しても already_claimed のまま",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);

      // 2件の claim を同時に投げる。成立するのは1件だけ。
      const firstArgs = {
        job_id: job,
        executor_instance_id: "exec-1",
        claim_request_id: "req-1",
      };
      const secondArgs = {
        job_id: job,
        executor_instance_id: "exec-2",
        claim_request_id: "req-2",
      };
      const [firstOutcome, secondOutcome] = await Promise.all([
        callTool(h, ACTOR_SECRET, "claim_job", firstArgs),
        callTool(h, ACTOR_SECRET, "claim_job", secondArgs),
      ]);
      expect([firstOutcome.ok, secondOutcome.ok].filter((ok) => ok).length).toBe(1);
      const winnerArgs = firstOutcome.ok ? firstArgs : secondArgs;
      const loserArgs = firstOutcome.ok ? secondArgs : firstArgs;
      const winner = okData(firstOutcome.ok ? firstOutcome : secondOutcome);
      expectRefusal(firstOutcome.ok ? secondOutcome : firstOutcome, "already_claimed");
      expect(winner.replayed).toBe(false);
      expect(winner.attempt_generation).toBe(1);
      expect(typeof winner.lease_token).toBe("string");
      const lease = winner.lease_token;

      // 敗者の再試行も同じ結果。別の lease を配らない。
      expectRefusal(await callTool(h, ACTOR_SECRET, "claim_job", loserArgs), "already_claimed");
      expect(await readJob(h.appDb, job)).toMatchObject({
        status: "running",
        lease_token: lease,
        attempt_generation: 1,
        claimed_by_runner_id: `mcp:conn-w:${winnerArgs.executor_instance_id}`,
      });

      const started = {
        job_id: job,
        attempt_generation: 1,
        lease_token: lease,
        executor_instance_id: winnerArgs.executor_instance_id,
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", started)).started).toBe(
        "recorded",
      );
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", started)).started).toBe(
        "already_recorded",
      );
    },
    testTimeout,
  );

  it(
    "2: 同じ claim_request_id の再提示だけが同じ世代と lease を返す",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const first = await claimOk(h, job, "exec-1", "req-1");
      expect(first.attempt_generation).toBe(1);
      expect(typeof first.lease_token).toBe("string");

      const replay = okData(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: job,
          executor_instance_id: "exec-1",
          claim_request_id: "req-1",
        }),
      );
      expect(replay.replayed).toBe(true);
      expect(replay.attempt_generation).toBe(first.attempt_generation);
      expect(replay.lease_token).toBe(first.lease_token);
      // 再提示は世代を進めない。
      expect((await readJob(h.appDb, job)).attempt_generation).toBe(1);

      // 同じ実行者でも依頼が違えば再提示ではない。
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: job,
          executor_instance_id: "exec-1",
          claim_request_id: "req-1-other",
        }),
        "already_claimed",
      );

      // 勝者の lease を持っていても、別の実行者は所有者ではない。
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "report_started", {
          job_id: job,
          attempt_generation: first.attempt_generation,
          lease_token: first.lease_token,
          executor_instance_id: "exec-2",
        }),
        "stale_generation",
      );
    },
    testTimeout,
  );

  it(
    "3a: lease が失効した世代の complete_job は何も確定しない",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-a", "req-3a");
      await h.appDb
        .prepare("UPDATE ai_jobs SET lease_expires_at = ? WHERE id = ?")
        .bind(PAST, job)
        .run();

      expectRefusal(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          job_id: job,
          attempt_generation: claim.attempt_generation,
          lease_token: claim.lease_token,
          executor_instance_id: "exec-a",
          outcome: "completed",
          content_md: "late reply",
        }),
        "stale_generation",
      );
      expect(await countMessages(h.appDb, job)).toBe(0);
      const row = await readJob(h.appDb, job);
      expect(row.status).toBe("running");
      expect(row.result_id).toBeNull();
    },
    testTimeout,
  );

  it(
    "3b: 確定は1件だけで、同じ内容の再提示は再生として成功する",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-b", "req-3b");
      const started = await callTool(h, ACTOR_SECRET, "report_started", {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-b",
      });
      expect(okData(started).started).toBe("recorded");

      const args = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-b",
        outcome: "completed",
        content_md: "fixture reply",
      };
      const done = okData(await callTool(h, ACTOR_SECRET, "complete_job", args));
      expect(done.replayed).toBe(false);
      expect(done.result_id).toBe(job + ":1");

      const { results } = await h.appDb
        .prepare("SELECT sender_type, content_md FROM messages WHERE job_id = ?")
        .bind(job)
        .all<{ sender_type: string; content_md: string }>();
      expect(results).toStrictEqual([{ sender_type: "ai_member", content_md: "fixture reply" }]);
      expect((await readJob(h.appDb, job)).status).toBe("completed");

      const replay = okData(await callTool(h, ACTOR_SECRET, "complete_job", args));
      expect(replay.replayed).toBe(true);
      expect(replay.result_id).toBe(job + ":1");
      expect(await countMessages(h.appDb, job)).toBe(1);

      expectRefusal(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...args,
          content_md: "different reply",
        }),
        "result_mismatch",
      );
      expect(await countMessages(h.appDb, job)).toBe(1);
      // 断言文の表は常に空（採用が成立した経路では1行も入らない）。
      expect(await countRows(h.appDb, "mcp_result_assertions")).toBe(0);
    },
    testTimeout,
  );

  it(
    "3c: 付与が取り消された接続の complete_job は確定しない",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-c", "req-3c");
      await h.appDb
        .prepare(
          "UPDATE mcp_connection_project_grants SET is_active = 0, revoked_at = ? WHERE id = 'grant-w'",
        )
        .bind(T0)
        .run();
      try {
        const owned = {
          job_id: job,
          attempt_generation: claim.attempt_generation,
          lease_token: claim.lease_token,
          executor_instance_id: "exec-c",
        };
        // 付与が消えた接続は、確保済みのジョブに対してもう何も書けない。
        expectRefusal(await callTool(h, ACTOR_SECRET, "report_started", owned), "not_found");
        expectRefusal(
          await callTool(h, ACTOR_SECRET, "report_progress", { ...owned, phase: "working" }),
          "not_found",
        );
        expectRefusal(
          await callTool(h, ACTOR_SECRET, "complete_job", {
            ...owned,
            outcome: "completed",
            content_md: "out of scope reply",
          }),
          "not_found",
        );
        expect(await countMessages(h.appDb, job)).toBe(0);
        const row = await readJob(h.appDb, job);
        expect(row.status).toBe("running");
        expect(row.started_at).toBeNull();
        expect(row.lease_expires_at).toBe(claim.lease_expires_at);
        expect(await countProgressRows(h.appDb, job)).toBe(0);
      } finally {
        await h.appDb
          .prepare(
            "UPDATE mcp_connection_project_grants SET is_active = 1, revoked_at = NULL WHERE id = 'grant-w'",
          )
          .run();
      }
    },
    testTimeout,
  );

  it(
    "3d: 実行セッションの確定が空振りすれば complete_job は確定しない",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = "job-d-session";
      await insert(h.appDb, "ai_execution_sessions", {
        created_at: T0,
        updated_at: T0,
        id: "sess-d1",
        provider_id: "prov-w",
        member_id: "m-w",
        project_id: "p-w",
        conversation_id: "conv-w",
        session_mode: "server_managed_aux",
        effective_config_hash: "w1".repeat(32),
        last_used_at: T0,
        in_flight_job_id: job,
        in_flight_generation: 1,
      });
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({
          id: job,
          status: "running",
          attempt_generation: 1,
          lease_token: "lease-d1",
          lease_expires_at: FAR,
          claimed_by_runner_id: "mcp:conn-w:exec-d",
          claim_request_hash: sha("req-d"),
          execution_session_id: "sess-d1",
        }),
      );
      // セッション確定文を空振りさせる。D1 は外部キーを必ず検査するため、ジョブが指す
      // セッション行を消して宙に浮かせることはできない（PRAGMA foreign_keys=OFF も効かない）。
      // 確定文だけを0件にする一時トリガーで「セッションを確定できなかった」状態を作る。
      await h.appDb
        .prepare(
          "CREATE TRIGGER fixture_session_unsettleable BEFORE UPDATE ON ai_execution_sessions " +
            "WHEN NEW.last_committed_job_id IS NOT NULL BEGIN SELECT RAISE(IGNORE); END",
        )
        .run();
      try {
        expectRefusal(
          await callTool(h, ACTOR_SECRET, "complete_job", {
            job_id: job,
            attempt_generation: 1,
            lease_token: "lease-d1",
            executor_instance_id: "exec-d",
            outcome: "completed",
            content_md: "orphan reply",
          }),
          "stale_generation",
        );
        expect(await countMessages(h.appDb, job)).toBe(0);
        const row = await readJob(h.appDb, job);
        expect(row.status).toBe("running");
        expect(row.result_id).toBeNull();
      } finally {
        await h.appDb.prepare("DROP TRIGGER fixture_session_unsettleable").run();
      }
    },
    testTimeout,
  );

  it(
    "3e: failed の確定は到達記録を1件だけ残し、再提示は再生になる",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-e", "req-3e");
      const args = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-e",
        outcome: "failed",
        error_code: "FIXTURE_FAIL",
      };
      const done = okData(await callTool(h, ACTOR_SECRET, "complete_job", args));
      expect(done.replayed).toBe(false);
      expect(done.result_id).toBe(job + ":1");
      expect(await readJob(h.appDb, job)).toMatchObject({
        status: "failed",
        result_id: job + ":1",
      });
      expect(await countMessages(h.appDb, job)).toBe(1);
      expect(await countMessages(h.appDb, job, "system")).toBe(1);

      const replay = okData(await callTool(h, ACTOR_SECRET, "complete_job", args));
      expect(replay.replayed).toBe(true);
      expect(await countMessages(h.appDb, job)).toBe(1);
    },
    testTimeout,
  );

  it(
    "4: 取消要求済みのジョブは書き込み道具がすべて cancel_requested で拒否される",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = "job-d-cancel";
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({
          id: job,
          status: "running",
          attempt_generation: 1,
          lease_token: "lease-c",
          lease_expires_at: FAR,
          claimed_by_runner_id: "mcp:conn-w:exec-c",
          claim_request_hash: sha("req-c"),
          cancel_requested: 1,
        }),
      );
      const owned = {
        job_id: job,
        attempt_generation: 1,
        lease_token: "lease-c",
        executor_instance_id: "exec-c",
      };
      expectRefusal(await callTool(h, ACTOR_SECRET, "report_started", owned), "cancel_requested");
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "report_progress", { ...owned, phase: "thinking" }),
        "cancel_requested",
      );
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: "should not land",
        }),
        "cancel_requested",
      );
      expect(await readJob(h.appDb, job)).toMatchObject({
        started_at: null,
        status: "running",
      });
      expect(await countMessages(h.appDb, job)).toBe(0);

      const status = okData(
        await callTool(h, ACTOR_SECRET, "get_job_status", {
          job_id: job,
          executor_instance_id: "exec-c",
        }),
      );
      expect(status.cancel_requested).toBe(true);
      expect(status.status).toBe("running");

      const queued = "job-d-cancel-queued";
      await insert(h.appDb, "ai_jobs", jobRow({ id: queued, cancel_requested: 1 }));
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: queued,
          executor_instance_id: "exec-c",
          claim_request_id: "req-cq",
        }),
        "cancel_requested",
      );
      expect((await readJob(h.appDb, queued)).status).toBe("queued");
    },
    testTimeout,
  );

  it(
    "5-1: 範囲外・main・他人宛てのジョブは claim も get_job_status も not_found",
    async () => {
      await expireLiveLeases(h.appDb);
      await insert(h.appDb, "conversations", {
        created_at: T0,
        updated_at: T0,
        id: "conv-out",
        project_id: "p-out",
        scope_type: "project_stream",
        last_server_seq: 1,
        last_turn_seq: 1,
        last_message_at: T0,
      });
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({ id: "job-d-out", conversation_id: "conv-out", project_id: "p-out" }),
      );
      const claim = (job: string) => ({
        job_id: job,
        executor_instance_id: "exec-1",
        claim_request_id: "req-scope-" + job,
      });
      expectRefusal(await callTool(h, ACTOR_SECRET, "claim_job", claim("job-d-out")), "not_found");
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "get_job_status", {
          job_id: "job-d-out",
          executor_instance_id: "exec-1",
        }),
        "not_found",
      );

      await insert(h.appDb, "conversations", {
        created_at: T0,
        updated_at: T0,
        id: "conv-main",
        project_id: null,
        scope_type: "main",
        last_server_seq: 1,
        last_turn_seq: 1,
        last_message_at: T0,
      });
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({ id: "job-d-main", conversation_id: "conv-main", project_id: null }),
      );
      expectRefusal(await callTool(h, ACTOR_SECRET, "claim_job", claim("job-d-main")), "not_found");

      await insert(h.appDb, "ai_jobs", jobRow({ id: "job-d-other", target_member_id: "m-x" }));
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", claim("job-d-other")),
        "not_found",
      );

      // 範囲外のジョブには進捗も書けない（宛先や範囲の当たり判定は毎回引き直す）。
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "report_progress", {
          job_id: "job-d-out",
          attempt_generation: 1,
          lease_token: "lease-scope",
          executor_instance_id: "exec-1",
          phase: "working",
        }),
        "not_found",
      );

      // list_events は範囲外・main・他人宛てのジョブを出来事として返さない。
      const listed = okData(await callTool(h, ACTOR_SECRET, "list_events", { limit: 50 }));
      const listedJobs = (listed.events as Array<{ job_id: string }>).map((event) => event.job_id);
      for (const hidden of ["job-d-out", "job-d-main", "job-d-other"]) {
        expect(listedJobs).not.toContain(hidden);
      }
    },
    testTimeout,
  );

  it(
    "5-2: 資格に合わない道具は not_found、tools/list は資格ごとに5点と6点",
    async () => {
      const job = await addJob(h.appDb);
      expectRefusal(
        await callTool(h, VIEWER_SECRET, "claim_job", {
          job_id: job,
          executor_instance_id: "exec-1",
          claim_request_id: "req-viewer",
        }),
        "not_found",
      );
      expectRefusal(await callTool(h, ACTOR_SECRET, "get_index", {}), "not_found");

      expect(await toolNames(h, VIEWER_SECRET)).toStrictEqual([
        "get_index",
        "list_candidates",
        "read_context",
        "read_job_context",
        "read_job_signal_state",
      ]);
      expect(await toolNames(h, ACTOR_SECRET)).toStrictEqual([
        "claim_job",
        "complete_job",
        "get_job_status",
        "list_events",
        "report_progress",
        "report_started",
      ]);
    },
    testTimeout,
  );

  it(
    "5-3: 無期限・期限切れ・失効の actor 接続は HTTP 403 connection_inactive",
    async () => {
      const cases = [
        {
          id: "conn-w-null",
          secret: "actor-secret-null",
          status: "active",
          created_at: T0,
          expires_at: null,
        },
        {
          id: "conn-w-expired",
          secret: "actor-secret-expired",
          status: "active",
          created_at: "2020-01-01T00:00:00.000Z",
          expires_at: "2020-06-01T00:00:00.000Z",
        },
        {
          id: "conn-w-revoked",
          secret: "actor-secret-revoked",
          status: "revoked",
          created_at: T0,
          expires_at: FAR,
        },
      ] as const;
      for (const item of cases) {
        await insert(h.appDb, "mcp_connections", {
          created_at: item.created_at,
          updated_at: T0,
          id: item.id,
          display_name: "Inactive " + item.id,
          member_id: "m-w",
          qualification: "actor",
          status: item.status,
          include_main: 0,
          secret_hash_current: sha(item.secret),
          expires_at: item.expires_at,
        });
        await expectInactive(h, item.secret);
      }
    },
    testTimeout,
  );

  it(
    "5-4: viewer 接続を失効させると読み口は 403、actor の書き込みは通る",
    async () => {
      await expireLiveLeases(h.appDb);
      await h.appDb
        .prepare("UPDATE mcp_connections SET status = 'revoked' WHERE id = 'conn-v'")
        .run();
      try {
        await expectInactive(h, VIEWER_SECRET);
        const called = await mcpPost(h, VIEWER_SECRET, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_candidates", arguments: { project_id: "p-w" } },
        });
        expect(called.status).toBe(403);
        expect(await called.json()).toStrictEqual({ error: "connection_inactive" });

        const job = await addJob(h.appDb);
        const claim = await claimOk(h, job, "exec-v4", "req-v4");
        expect(claim.attempt_generation).toBe(1);
        expect(typeof claim.lease_token).toBe("string");
      } finally {
        await h.appDb
          .prepare("UPDATE mcp_connections SET status = 'active' WHERE id = 'conn-v'")
          .run();
      }
    },
    testTimeout,
  );

  it(
    "5-5: actor 接続を失効させると書き口は 403、viewer の読み口は通る（逆向きの分離）",
    async () => {
      await expireLiveLeases(h.appDb);
      await h.appDb
        .prepare("UPDATE mcp_connections SET status = 'revoked' WHERE id = 'conn-w'")
        .run();
      try {
        await expectInactive(h, ACTOR_SECRET);
        const called = await mcpPost(h, ACTOR_SECRET, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_events", arguments: {} },
        });
        expect(called.status).toBe(403);
        expect(await called.json()).toStrictEqual({ error: "connection_inactive" });

        // actor が落ちても、viewer の読み口はそのまま使える。
        expect(await toolNames(h, VIEWER_SECRET)).toStrictEqual([
          "get_index",
          "list_candidates",
          "read_context",
          "read_job_context",
          "read_job_signal_state",
        ]);
      } finally {
        await h.appDb
          .prepare("UPDATE mcp_connections SET status = 'active' WHERE id = 'conn-w'")
          .run();
      }
    },
    testTimeout,
  );

  it(
    "5-6: report_progress は lease を延ばして受理番号を進め、list_events は出来事を重複なく返す",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-prog", "req-prog");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-prog",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );

      // 進捗は実時刻で lease を延ばすので、claim との間に時計を進める。
      await sleep(20);
      const first = okData(
        await callTool(h, ACTOR_SECRET, "report_progress", { ...owned, phase: "working" }),
      );
      expect(first.accepted).toBe(true);
      const firstProgress = await readProgress(h.appDb, job);
      expect(firstProgress.accepted_seq).toBe(1);
      expect(firstProgress.phase).toBe("working");
      const firstLease = String((await readJob(h.appDb, job)).lease_expires_at);
      expect(Date.parse(firstLease)).toBeGreaterThan(Date.parse(claim.lease_expires_at));

      await sleep(20);
      const second = okData(
        await callTool(h, ACTOR_SECRET, "report_progress", {
          ...owned,
          phase: "finishing",
          live_text: "まとめています",
        }),
      );
      expect(second.accepted).toBe(true);
      const secondProgress = await readProgress(h.appDb, job);
      expect(secondProgress.accepted_seq).toBeGreaterThan(firstProgress.accepted_seq);
      expect(secondProgress.phase).toBe("finishing");
      expect(secondProgress.live_text).toBe("まとめています");
      const secondLease = String((await readJob(h.appDb, job)).lease_expires_at);
      expect(Date.parse(secondLease)).toBeGreaterThan(Date.parse(firstLease));

      // 出来事は未処理（queued）のジョブだけを並べる。確定したジョブは並ばない。
      const done = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "failed",
          error_code: "FIXTURE_PROGRESS_FAIL",
        }),
      );
      expect(done.replayed).toBe(false);
      const queued = await addJob(h.appDb);

      // 1件ずつページを送り、同じ出来事を2度返さないことを見る。
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const args: Record<string, unknown> = { limit: 1 };
        if (cursor !== null) args.cursor = cursor;
        const page = await callTool(h, ACTOR_SECRET, "list_events", args);
        const events = (okData(page).events ?? []) as Array<{ event_id: string; type: string }>;
        expect(events.length).toBe(1);
        expect(events[0]?.type).toBe("job_queued");
        for (const event of events) seen.push(event.event_id);
        cursor = page.ok ? page.nextCursor : null;
        pages += 1;
      } while (cursor !== null && pages < 50);

      expect(new Set(seen).size).toBe(seen.length);
      expect(seen).toContain(`jobq:${queued}`);
      expect(seen).not.toContain(`jobq:${job}`);
    },
    testTimeout,
  );
});

// ---- ここから下は段1 残りの統合試験（§9-7 移行の保存性・§9-8 監査・§9-9 実時刻・§9-10 除外） ----

/** apps/worker から見た移行の置き場（この試験ファイルは apps/worker/test にある）。 */
const APP_MIGRATIONS_DIR = new URL("../../../migrations/app/", import.meta.url);
/** 書き込み道具の移行（0017〜0020）の直前までの境目。0016 以前のファイルだけを先に当てる。 */
const PRE_WRITE_MIGRATION_LIMIT = "0016";

async function migrationFiles(keep: (name: string) => boolean): Promise<string[]> {
  const names = (await readdir(APP_MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  return names.filter(keep);
}

/** 移行ファイル名の先頭4桁（"0017_..." → "0017"）。比較は必ずこの形で行う。 */
function migrationNumber(name: string): string {
  return name.slice(0, 4);
}

/** 移行ファイルを1文ずつ当てる（骨組みの当て方と同じく、1ファイルを1バッチにする）。 */
async function applyMigrationFile(db: Db, filename: string): Promise<void> {
  const sql = await readFile(new URL(filename, APP_MIGRATIONS_DIR), "utf8");
  const statements = splitSqlStatements(sql);
  if (statements.length > 0) {
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
}

describe("MCP 書き口 D1：移行の保存性（§9-7）", () => {
  let mf: Miniflare;
  let db: Db;

  beforeAll(async () => {
    // 骨組み（harness.ts）と同じ作り方の、この試験だけの独立した D1。
    mf = new Miniflare({
      modules: true,
      script: "export default {}",
      compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "x" },
    });
    try {
      db = (await mf.getD1Database("DB")) as D1Database;
      for (const filename of await migrationFiles(
        (name) => migrationNumber(name) <= PRE_WRITE_MIGRATION_LIMIT,
      )) {
        await applyMigrationFile(db, filename);
      }
    } catch (error) {
      await mf.dispose();
      throw error;
    }
  }, hookTimeout);

  afterAll(async () => {
    await mf?.dispose();
  }, hookTimeout);

  it(
    "6: 0017〜0020 は既存の接続行と付与行を1列も1値も変えず、書き込み用の列と表だけを足す",
    async () => {
      const ts = { created_at: T0, updated_at: T0 };
      await insert(db, "ai_providers", {
        ...ts,
        id: "prov-mig",
        provider_key: "migration_fixture",
        display_name: "Fixture M",
        adapter_type: "muse_gadget",
      });
      await insert(db, "ai_members", {
        ...ts,
        id: "m-mig",
        name: "Member M",
        provider_id: "prov-mig",
      });
      await insert(db, "projects", { ...ts, id: "p-mig", name: "Project M", status: "active" });
      await insert(db, "mcp_connections", {
        ...ts,
        id: "conn-mig",
        display_name: "Migration Viewer",
        member_id: "m-mig",
        qualification: "viewer",
        status: "active",
        include_main: 0,
        secret_hash_current: sha(VIEWER_SECRET),
        expires_at: null,
      });
      await insert(db, "mcp_connection_project_grants", {
        ...ts,
        id: "grant-mig",
        connection_id: "conn-mig",
        project_id: "p-mig",
        is_active: 1,
        revoked_at: null,
      });

      const readConnection = () =>
        db.prepare("SELECT * FROM mcp_connections WHERE id = ?").bind("conn-mig").first<Values>();
      const readGrant = () =>
        db
          .prepare("SELECT * FROM mcp_connection_project_grants WHERE id = ?")
          .bind("grant-mig")
          .first<Values>();
      const connectionBefore = await readConnection();
      const grantBefore = await readGrant();
      expect(connectionBefore).not.toBeNull();
      expect(grantBefore).not.toBeNull();

      // 接続行・付与行の両方を入れた状態で 0017〜0020 を当てる（付与行が接続行を指したまま）。
      await applyMigrationFile(db, "0017_mcp_actor_qualification.sql");

      for (const filename of await migrationFiles((name) => migrationNumber(name) > "0017")) {
        await applyMigrationFile(db, filename);
      }

      const connectionAfter = await readConnection();
      const grantAfter = await readGrant();
      // 列も値もそのまま（接続表・付与表とも 0017 で作り直されるが、全列を移し替える）。
      expect(connectionAfter).toStrictEqual(connectionBefore);
      expect(grantAfter).toStrictEqual(grantBefore);
      expect(connectionAfter?.qualification).toBe("viewer");

      // 移行後も外部キーの参照先が正しく張り直されている（改名に追随している）。
      const fkViolations = (await db.prepare("PRAGMA foreign_key_check").all<Values>()).results;
      expect(fkViolations).toStrictEqual([]);

      // 移行後の接続行を指す新しい付与行を入れられる。
      await insert(db, "projects", { ...ts, id: "p-mig-2", name: "Project M2", status: "active" });
      await insert(db, "mcp_connection_project_grants", {
        ...ts,
        id: "grant-mig-2",
        connection_id: "conn-mig",
        project_id: "p-mig-2",
        is_active: 1,
        revoked_at: null,
      });
      const newGrant = await db
        .prepare("SELECT connection_id FROM mcp_connection_project_grants WHERE id = ?")
        .bind("grant-mig-2")
        .first<Values>();
      expect(newGrant?.connection_id).toBe("conn-mig");

      const jobColumns = (await db.prepare("PRAGMA table_info(ai_jobs)").all<Column>()).results;
      const jobColumnNames = jobColumns.map((column) => column.name);
      expect(jobColumnNames).toContain("claim_request_hash");
      expect(jobColumnNames).toContain("started_attempt_generation");

      const assertionsTable = await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .bind("mcp_result_assertions")
        .first<{ name: string }>();
      expect(assertionsTable?.name).toBe("mcp_result_assertions");

      // S6: 0021（失効した claim_request_id の再利用を防ぐ履歴表）も同じ流れで当たっている
      // （0017 より後のファイルは全部順に当てている）。
      const claimRequestsTable = await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .bind("mcp_claim_requests")
        .first<{ name: string }>();
      expect(claimRequestsTable?.name).toBe("mcp_claim_requests");
    },
    testTimeout,
  );
});

/** 監査表の既存 ID。試験の前後で増えた行だけを見るために使う。 */
async function auditIds(db: Db): Promise<Set<string>> {
  const { results } = await db.prepare("SELECT id FROM audit_logs").all<{ id: string }>();
  return new Set(results.map((row) => row.id));
}

type AuditRow = { id: string; summary_json: string };

async function newWriteAuditRows(db: Db, before: Set<string>): Promise<AuditRow[]> {
  const { results } = await db
    .prepare(
      "SELECT id, summary_json FROM audit_logs WHERE event_type = 'mcp.write_tool' AND actor_id = 'conn-w'",
    )
    .all<AuditRow>();
  return results.filter((row) => !before.has(row.id));
}

function runnerClaim(h: Harness, body: Record<string, unknown>): Promise<Response> {
  return h.dispatchFetch(`${PUBLIC_ORIGIN}/api/v1/runner/jobs/claim`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${RUNNER_AUTH_TOKEN}`,
    },
    body: JSON.stringify(body),
  });
}

describe("MCP 書き口 D1：監査・実時刻・ランナー除外（§9-8〜§9-10）", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  /** 前の世代の開始時刻。actual_sec を算出させないための固定値。 */
  const STARTED_AT = "2026-12-20T00:00:00.000Z";

  it(
    "7: 書き込み道具の監査は1呼び出し1行で、秘密・依頼 ID・lease・本文を載せない",
    async () => {
      await expireLiveLeases(h.appDb);
      const before = await auditIds(h.appDb);

      const job = await addJob(h.appDb);
      const claimRequestId = "req-audit-12345";
      const claim = await claimOk(h, job, "exec-audit", claimRequestId);
      const started = okData(
        await callTool(h, ACTOR_SECRET, "report_started", {
          job_id: job,
          attempt_generation: claim.attempt_generation,
          lease_token: claim.lease_token,
          executor_instance_id: "exec-audit",
        }),
      );
      expect(started.started).toBe("recorded");
      const done = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          job_id: job,
          attempt_generation: claim.attempt_generation,
          lease_token: claim.lease_token,
          executor_instance_id: "exec-audit",
          outcome: "completed",
          content_md: "AUDIT-BODY-MARKER-12345",
        }),
      );
      expect(done.replayed).toBe(false);

      const rows = await newWriteAuditRows(h.appDb, before);
      expect(rows.length).toBe(3);
      const tools = rows
        .map((row) => (JSON.parse(row.summary_json) as { tool: string }).tool)
        .sort();
      expect(tools).toStrictEqual(["claim_job", "complete_job", "report_started"]);

      const forbidden = [
        ACTOR_SECRET,
        claimRequestId,
        claim.lease_token,
        "AUDIT-BODY-MARKER-12345",
      ];
      for (const row of rows) {
        for (const value of forbidden) {
          expect(row.summary_json).not.toContain(value);
        }
      }
    },
    testTimeout,
  );

  it(
    "8-1: claim だけでは started_at が入らず、開始報告なしの確定は actual_sec を残さない",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-8", "req-8-1");
      expect(claim.attempt_generation).toBe(1);

      const claimed = await readJob(h.appDb, job);
      expect(claimed.started_at).toBeNull();
      expect(claimed.started_attempt_generation).toBeNull();

      const done = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          job_id: job,
          attempt_generation: claim.attempt_generation,
          lease_token: claim.lease_token,
          executor_instance_id: "exec-8",
          outcome: "completed",
          content_md: "no start reply",
        }),
      );
      expect(done.replayed).toBe(false);
      const finished = await readJob(h.appDb, job);
      expect(finished.status).toBe("completed");
      expect(finished.started_at).toBeNull();
      expect(finished.actual_sec).toBeNull();
    },
    testTimeout,
  );

  it(
    "8-2: 前の世代の開始記録は earlier_generation として扱われ、actual_sec を算出しない",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = "job-d-gen1";
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({
          id: job,
          status: "running",
          attempt_generation: 1,
          started_at: STARTED_AT,
          started_attempt_generation: 1,
          claimed_by_runner_id: "runner-x",
          lease_token: "lease-old",
          lease_expires_at: PAST,
        }),
      );

      const claim = await claimOk(h, job, "exec-9", "req-8-2");
      expect(claim.attempt_generation).toBe(2);

      // 確定の前に、開始の記録が前の世代のものだと分かる。
      const status = okData(
        await callTool(h, ACTOR_SECRET, "get_job_status", {
          job_id: job,
          executor_instance_id: "exec-9",
        }),
      );
      expect(status.started_at_scope).toBe("earlier_generation");
      expect(status.attempt_generation).toBe(2);
      expect(status.started_attempt_generation).toBe(1);

      const done = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          job_id: job,
          attempt_generation: claim.attempt_generation,
          lease_token: claim.lease_token,
          executor_instance_id: "exec-9",
          outcome: "completed",
          content_md: "generation two reply",
        }),
      );
      expect(done.replayed).toBe(false);
      const finished = await readJob(h.appDb, job);
      expect(finished.status).toBe("completed");
      expect(finished.started_at).toBe(STARTED_AT);
      expect(finished.actual_sec).toBeNull();
    },
    testTimeout,
  );

  it(
    "8-3: 世代を持たない開始記録は unattributed として扱われる",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = "job-d-unattributed";
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({
          id: job,
          status: "running",
          attempt_generation: 1,
          started_at: STARTED_AT,
          started_attempt_generation: null,
          claimed_by_runner_id: "mcp:conn-w:exec-9",
          lease_token: "lease-u",
          lease_expires_at: FAR,
        }),
      );

      const status = okData(
        await callTool(h, ACTOR_SECRET, "get_job_status", {
          job_id: job,
          executor_instance_id: "exec-9",
        }),
      );
      expect(status.started_at_scope).toBe("unattributed");
      expect(status.started_at).toBe(STARTED_AT);
      expect(status.started_attempt_generation).toBeNull();
    },
    testTimeout,
  );

  it(
    "9: ランナーの claim は muse_gadget のジョブを飛ばし、続けて呼んでも取らない",
    async () => {
      await expireLiveLeases(h.appDb);
      const museJob = "job-d-muse";
      const otherJob = "job-d-other-provider";
      // 候補の並び順は (turn_seq, created_at, id)。muse_gadget のジョブを先頭に置き、
      // 除外が無ければそちらが取られるようにする。
      // 注：muse_gadget 側の turn_seq だけを小さくすると、同じ会話の後続ターンは
      // 「先行ターン未終端」の規則で候補にすら上がらなくなる（claimable の NOT EXISTS prior）。
      // そのため turn_seq は揃え、並びは created_at で決める。
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({
          id: museJob,
          target_member_id: "m-w",
          provider_id: "prov-w",
          turn_seq: 1,
          created_at: T0,
          updated_at: T0,
        }),
      );
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({
          id: otherJob,
          target_member_id: "m-x",
          provider_id: "prov-o",
          turn_seq: 1,
          created_at: "2026-12-25T00:00:01.000Z",
          updated_at: "2026-12-25T00:00:01.000Z",
        }),
      );

      // eligible_provider_ids は名前こそ ID 風だが、実装は ai_providers.provider_key と照合する
      // （seed の prov-w → "muse_gadget"、prov-o → "other_fixture"）。
      const body = {
        runner_id: "runner-wt",
        runtime_env_id: "vm-wt",
        eligible_provider_ids: ["muse_gadget", "other_fixture"],
      };

      const first = await runnerClaim(h, body);
      expect(first.status).toBe(200);
      const claimed = (await first.json()) as { job: { id: string; provider_id: string } };
      expect(claimed.job.id).toBe(otherJob);
      expect(claimed.job.provider_id).toBe("prov-o");
      expect((await readJob(h.appDb, museJob)).status).toBe("queued");

      const second = await runnerClaim(h, body);
      if (second.status !== 204) {
        expect(second.status).toBe(200);
        const again = (await second.json()) as { job: { id: string } };
        expect(again.job.id).not.toBe(museJob);
      }
      expect((await readJob(h.appDb, museJob)).status).toBe("queued");
    },
    testTimeout,
  );
});

// ---- ここから下はレビュー修正の回帰試験（R1〜R12） ----

/** 失効期限が解釈できない actor 接続の秘密。認証段で 403 になる。 */
const NEVER_SECRET = "never-secret-w1";

type WriteAuditRow = {
  id: string;
  summary_json: string;
  target_id: string | null;
  trace_id: string | null;
};

/** 接続ごとの書き込み道具の監査行のうち、渡した集合に無いもの（＝この試験で増えた行）。 */
async function newWriteRowsFor(
  db: Db,
  actorId: string,
  before: Set<string>,
): Promise<WriteAuditRow[]> {
  const { results } = await db
    .prepare(
      "SELECT id, summary_json, target_id, trace_id FROM audit_logs " +
        "WHERE event_type = 'mcp.write_tool' AND actor_id = ?",
    )
    .bind(actorId)
    .all<WriteAuditRow>();
  return results.filter((row) => !before.has(row.id));
}

async function countWriteAudit(db: Db, actorId: string): Promise<number> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE event_type = 'mcp.write_tool' AND actor_id = ?",
    )
    .bind(actorId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** 監査行の summary。秘密・本文・生の入力値は載らないので、道具名と結果コードだけを見る。 */
function auditSummary(row: WriteAuditRow): { tool: string; result_code: string } {
  return JSON.parse(row.summary_json) as { tool: string; result_code: string };
}

async function memberActiveSec(db: Db, memberId: string): Promise<number> {
  const row = await db
    .prepare("SELECT total_active_sec FROM ai_members WHERE id = ?")
    .bind(memberId)
    .first<{ total_active_sec: number | null }>();
  return row?.total_active_sec ?? 0;
}

describe("MCP 書き口 D1：レビュー修正の回帰", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
    const ts = { created_at: T0, updated_at: T0 };
    // p-b：m-w は所属するが、conn-w は p-b の付与を持たない（conn-w の付与は p-w だけ）。
    await insert(h.appDb, "projects", { ...ts, id: "p-b", name: "Project B", status: "active" });
    await insert(h.appDb, "project_members", {
      ...ts,
      id: "pm-b",
      project_id: "p-b",
      member_id: "m-w",
      is_active: 1,
    });
    await insert(h.appDb, "documents", {
      ...ts,
      id: "doc-w",
      project_id: "p-w",
      doc_kind: "ai_artifact",
      title: "Doc W",
      content_md: "",
      author_type: "user",
      author_member_id: null,
      doc_status: "draft",
      is_pinned_context: 0,
      revision: 1,
    });
    await insert(h.appDb, "documents", {
      ...ts,
      id: "doc-b",
      project_id: "p-b",
      doc_kind: "ai_artifact",
      title: "Doc B",
      content_md: "",
      author_type: "user",
      author_member_id: null,
      doc_status: "draft",
      is_pinned_context: 0,
      revision: 1,
    });
    // 失効期限が解釈できない actor 接続。付与はあるが、認証段で弾かれる。
    await insert(h.appDb, "mcp_connections", {
      ...ts,
      id: "conn-never",
      display_name: "Never Actor W",
      member_id: "m-w",
      qualification: "actor",
      status: "active",
      include_main: 0,
      secret_hash_current: sha(NEVER_SECRET),
      expires_at: "never",
    });
    await insert(h.appDb, "mcp_connection_project_grants", {
      ...ts,
      id: "grant-never",
      connection_id: "conn-never",
      project_id: "p-w",
      is_active: 1,
      revoked_at: null,
    });
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  it(
    "R1: 付与の無いプロジェクトのジョブは claim も状態照会も出来事一覧も通らない",
    async () => {
      await expireLiveLeases(h.appDb);
      await insert(h.appDb, "conversations", {
        created_at: T0,
        updated_at: T0,
        id: "conv-b",
        project_id: "p-b",
        scope_type: "project_stream",
        last_server_seq: 1,
        last_turn_seq: 1,
        last_message_at: T0,
      });
      await insert(h.appDb, "messages", {
        created_at: T0,
        updated_at: T0,
        id: "msg-b1",
        conversation_id: "conv-b",
        project_id: "p-b",
        server_seq: 1,
        turn_seq: 1,
        sender_type: "user",
        content_md: "fixture request b",
        delivery_status: "accepted",
      });
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({
          id: "job-b1",
          message_id: "msg-b1",
          conversation_id: "conv-b",
          project_id: "p-b",
          turn_group_id: "msg-b1",
        }),
      );

      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: "job-b1",
          executor_instance_id: "exec-r1",
          claim_request_id: "req-r1",
        }),
        "not_found",
      );
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "get_job_status", {
          job_id: "job-b1",
          executor_instance_id: "exec-r1",
        }),
        "not_found",
      );

      const listed = okData(await callTool(h, ACTOR_SECRET, "list_events", { limit: 50 }));
      const eventIds = (listed.events as Array<{ event_id: string }>).map(
        (event) => event.event_id,
      );
      expect(eventIds).not.toContain("jobq:job-b1");
      expect(JSON.stringify(listed)).not.toContain("job-b1");
      // 拒否はどれも状態を変えない。
      expect((await readJob(h.appDb, "job-b1")).status).toBe("queued");
    },
    testTimeout,
  );

  it(
    "R2: 取消要求後の claim 再提示は lease を返さない",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-r2", "req-r2");
      expect(typeof claim.lease_token).toBe("string");
      await h.appDb.prepare("UPDATE ai_jobs SET cancel_requested = 1 WHERE id = ?").bind(job).run();

      // 生の応答本文に lease が混ざらないことを見るため、生の送信で受ける。
      const res = await mcpPost(h, ACTOR_SECRET, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "claim_job",
          arguments: {
            job_id: job,
            executor_instance_id: "exec-r2",
            claim_request_id: "req-r2",
          },
        },
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      const body = JSON.parse(text) as {
        result?: { isError: boolean; structuredContent: { error?: { code: string } } };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.structuredContent.error?.code).toBe("cancel_requested");
      expect(text).not.toContain(claim.lease_token);
    },
    testTimeout,
  );

  it(
    "R3: lease 失効後の同じ依頼は already_claimed、別の依頼は次の世代を確保する",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const first = await claimOk(h, job, "exec-r3", "req-x3");
      expect(first.attempt_generation).toBe(1);
      await h.appDb
        .prepare("UPDATE ai_jobs SET lease_expires_at = ? WHERE id = ?")
        .bind(PAST, job)
        .run();

      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: job,
          executor_instance_id: "exec-r3",
          claim_request_id: "req-x3",
        }),
        "already_claimed",
      );
      expect((await readJob(h.appDb, job)).attempt_generation).toBe(1);

      const second = await claimOk(h, job, "exec-r3", "req-y3");
      expect(second.attempt_generation).toBe(2);
    },
    testTimeout,
  );

  it(
    "R4: 確定済みのジョブの claim は already_finalized",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-r4", "req-r4");
      const done = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          job_id: job,
          attempt_generation: claim.attempt_generation,
          lease_token: claim.lease_token,
          executor_instance_id: "exec-r4",
          outcome: "completed",
          content_md: "r4 reply",
        }),
      );
      expect(done.replayed).toBe(false);
      expect((await readJob(h.appDb, job)).status).toBe("completed");

      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: job,
          executor_instance_id: "exec-r4",
          claim_request_id: "req-r4-again",
        }),
        "already_finalized",
      );
    },
    testTimeout,
  );

  /**
   * R5 の共通の筋書き。累計の加算（必須文）だけを空振りさせる一時トリガーを張り、
   * 確定が拒否されて何も残らないことを見る。
   * startedAt を渡した時だけ開始時刻を過去へ倒す（actual_sec を確実に正にする）。
   */
  async function expectNoOpMemberUpdateLeavesNothing(
    executor: string,
    requestId: string,
    startedAt: string | null,
  ): Promise<void> {
    await expireLiveLeases(h.appDb);
    const job = await addJob(h.appDb);
    // 累計の加算（必須文）だけを空振りさせる一時トリガー。
    await h.appDb
      .prepare(
        "CREATE TRIGGER fail_total_w BEFORE UPDATE ON ai_members " +
          "BEGIN SELECT RAISE(IGNORE); END;",
      )
      .run();
    try {
      const claim = await claimOk(h, job, executor, requestId);
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: executor,
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );
      if (startedAt !== null) {
        // 時計は進めず、開始時刻を過去へ倒して状態を作る。
        await h.appDb
          .prepare("UPDATE ai_jobs SET started_at = ? WHERE id = ?")
          .bind(startedAt, job)
          .run();
      }

      const outcome = await callTool(h, ACTOR_SECRET, "complete_job", {
        ...owned,
        outcome: "completed",
        content_md: "r5 reply",
      });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.code).toBe("stale_generation");
      expect((await readJob(h.appDb, job)).status).toBe("running");
      expect(await countMessages(h.appDb, job)).toBe(0);
      expect(await countRows(h.appDb, "mcp_result_assertions")).toBe(0);
    } finally {
      await h.appDb.prepare("DROP TRIGGER fail_total_w").run();
    }
  }

  it(
    "R5a: 必須文が空振りする確定は何も残さない（actual_sec が 0 でも見抜く）",
    async () => {
      // 開始時刻を倒さない自然のままの計時。actual_sec は 0 になりうる。
      await expectNoOpMemberUpdateLeavesNothing("exec-r5a", "req-r5a", null);
    },
    testTimeout,
  );

  it(
    "R5b: 必須文が空振りする確定は何も残さない（actual_sec が正の時）",
    async () => {
      // 開始時刻を過去へ倒して actual_sec を確実に正にする。
      await expectNoOpMemberUpdateLeavesNothing("exec-r5b", "req-r5b", PAST);
    },
    testTimeout,
  );

  it(
    "R6: 確定の再生は所有者が一致する時だけ再生になる",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-r6", "req-r6");
      const args = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-r6",
        outcome: "completed",
        content_md: "r6 reply",
      };
      const done = okData(await callTool(h, ACTOR_SECRET, "complete_job", args));
      expect(done.replayed).toBe(false);

      // 同じ内容でも、別の実行者は再生として通らない。
      const other = await callTool(h, ACTOR_SECRET, "complete_job", {
        ...args,
        executor_instance_id: "exec-other",
      });
      expect(other.ok).toBe(false);
      if (!other.ok) expect(other.code).toBe("stale_generation");

      // 同じ実行者でも、lease が違えば再生として通らない。
      const wrongLease = await callTool(h, ACTOR_SECRET, "complete_job", {
        ...args,
        lease_token: "lease-wrong-r6",
      });
      expect(wrongLease.ok).toBe(false);
      if (!wrongLease.ok) expect(wrongLease.code).toBe("stale_generation");

      // 元の値をそのまま再提示した時だけ再生になる。
      const replay = okData(await callTool(h, ACTOR_SECRET, "complete_job", args));
      expect(replay.replayed).toBe(true);
      expect(replay.result_id).toBe(`${job}:1`);
      expect(await countMessages(h.appDb, job)).toBe(1);
    },
    testTimeout,
  );

  it(
    "R7: 取消要求後の開始報告は cancel_requested",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-r7", "req-r7");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-r7",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );
      await h.appDb.prepare("UPDATE ai_jobs SET cancel_requested = 1 WHERE id = ?").bind(job).run();

      expectRefusal(await callTool(h, ACTOR_SECRET, "report_started", owned), "cancel_requested");
    },
    testTimeout,
  );

  it(
    "R8: 結果文書の参照は同じプロジェクトの実在する文書に限る",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-r8", "req-r8");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-r8",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );

      expectRefusal(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: "r8 missing doc",
          document_id: "doc-missing",
        }),
        "validation_error",
      );
      expect((await readJob(h.appDb, job)).status).toBe("running");
      expect(await countMessages(h.appDb, job)).toBe(0);

      // 別プロジェクトの文書は参照できない。
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: "r8 other project doc",
          document_id: "doc-b",
        }),
        "validation_error",
      );
      expect((await readJob(h.appDb, job)).status).toBe("running");
      expect(await countMessages(h.appDb, job)).toBe(0);

      const done = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: "r8 reply",
          document_id: "doc-w",
        }),
      );
      expect(done.replayed).toBe(false);
      const reply = await h.appDb
        .prepare("SELECT structured_actions_json FROM messages WHERE job_id = ?")
        .bind(job)
        .first<{ structured_actions_json: string | null }>();
      expect(reply?.structured_actions_json ?? "").toContain("doc-w");
    },
    testTimeout,
  );

  it(
    "R9: 書き込み道具の監査は1呼び出し1行で、拒否も対象なしで1行残る",
    async () => {
      await expireLiveLeases(h.appDb);
      const beforeCount = await countWriteAudit(h.appDb, "conn-w");
      const before = await auditIds(h.appDb);

      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-r9", "req-r9");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-r9",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );
      expect(
        okData(
          await callTool(h, ACTOR_SECRET, "get_job_status", {
            job_id: job,
            executor_instance_id: "exec-r9",
          }),
        ).job_id,
      ).toBe(job);
      expect(
        okData(await callTool(h, ACTOR_SECRET, "report_progress", { ...owned, phase: "working" }))
          .accepted,
      ).toBe(true);
      expect(
        Array.isArray(okData(await callTool(h, ACTOR_SECRET, "list_events", { limit: 50 })).events),
      ).toBe(true);
      expect(
        okData(
          await callTool(h, ACTOR_SECRET, "complete_job", {
            ...owned,
            outcome: "completed",
            content_md: "r9 reply",
          }),
        ).replayed,
      ).toBe(false);
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: "job-nope-r9",
          executor_instance_id: "exec-r9",
          claim_request_id: "req-r9-nope",
        }),
        "not_found",
      );

      const rows = await newWriteRowsFor(h.appDb, "conn-w", before);
      expect(await countWriteAudit(h.appDb, "conn-w")).toBe(beforeCount + 7);
      expect(rows.length).toBe(7);
      // 対象を確かめられなかった呼び出しは、対象も痕跡も null で残る。
      const missing = rows.filter((row) => auditSummary(row).result_code === "not_found");
      expect(missing.length).toBe(1);
      expect(missing[0]?.target_id).toBeNull();
      expect(missing[0]?.trace_id).toBeNull();
      expect(missing[0]?.summary_json ?? "").not.toContain("job-nope-r9");

      // 資格に合わない接続の書き込み道具呼び出しも1行残る（相手の接続で1行）。
      const beforeViewer = await auditIds(h.appDb);
      expectRefusal(
        await callTool(h, VIEWER_SECRET, "claim_job", {
          job_id: job,
          executor_instance_id: "exec-r9",
          claim_request_id: "req-r9-viewer",
        }),
        "not_found",
      );
      const viewerRows = await newWriteRowsFor(h.appDb, "conn-v", beforeViewer);
      expect(viewerRows.length).toBe(1);
      expect(auditSummary(viewerRows[0] as WriteAuditRow).result_code).toBe("not_found");

      // 引数の形が壊れている呼び出しも1行残る（道具の処理へ入る前の拒否）。
      const beforeArray = await auditIds(h.appDb);
      const called = await mcpPost(h, ACTOR_SECRET, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "claim_job", arguments: [1, 2] },
      });
      expect(called.status).toBe(200);
      const calledBody = (await called.json()) as {
        result?: { isError: boolean; structuredContent: { error?: { code: string } } };
      };
      expect(calledBody.result?.isError).toBe(true);
      expect(calledBody.result?.structuredContent.error?.code).toBe("validation_error");
      const arrayRows = await newWriteRowsFor(h.appDb, "conn-w", beforeArray);
      expect(arrayRows.length).toBe(1);
      expect(auditSummary(arrayRows[0] as WriteAuditRow).result_code).toBe("validation_error");
    },
    testTimeout,
  );

  it(
    "R10: 同世代の開始がある確定は actual_sec を残し、累計へ加算する",
    async () => {
      await expireLiveLeases(h.appDb);
      const beforeSec = await memberActiveSec(h.appDb, "m-w");
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-r10", "req-r10");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-r10",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );
      const done = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: "r10 reply",
        }),
      );
      expect(done.replayed).toBe(false);

      const row = await readJob(h.appDb, job);
      expect(typeof row.actual_sec).toBe("number");
      const actualSec = Number(row.actual_sec);
      expect(actualSec).toBeGreaterThanOrEqual(0);
      expect(await memberActiveSec(h.appDb, "m-w")).toBe(beforeSec + actualSec);
    },
    testTimeout,
  );

  it(
    "R11: 同時の開始報告は1件だけ記録される",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-r11", "req-r11");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-r11",
      };
      const [first, second] = await Promise.all([
        callTool(h, ACTOR_SECRET, "report_started", owned),
        callTool(h, ACTOR_SECRET, "report_started", owned),
      ]);
      const started = [okData(first).started, okData(second).started].sort();
      expect(started).toStrictEqual(["already_recorded", "recorded"]);
      expect((await readJob(h.appDb, job)).started_attempt_generation).toBe(1);
    },
    testTimeout,
  );

  it(
    "R12: 失効期限が解釈できない actor 接続は HTTP 403 connection_inactive",
    async () => {
      const res = await mcpPost(h, NEVER_SECRET, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "claim_job",
          arguments: {
            job_id: "job-r12",
            executor_instance_id: "exec-r12",
            claim_request_id: "req-r12",
          },
        },
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toStrictEqual({ error: "connection_inactive" });
    },
    testTimeout,
  );

  it(
    "R12b: UTC 正規化が4桁年を外れる失効期限の actor 接続は HTTP 403 connection_inactive（M9）",
    async () => {
      const secret = "year-overflow-secret-w1";
      const ts = { created_at: T0, updated_at: T0 };
      await insert(h.appDb, "mcp_connections", {
        ...ts,
        id: "conn-year-overflow",
        display_name: "Year Overflow Actor W",
        member_id: "m-w",
        qualification: "actor",
        status: "active",
        include_main: 0,
        secret_hash_current: sha(secret),
        // 壁時計は4桁だが、UTC へ直すと 10000 年になる（範囲外）。
        expires_at: "9999-12-31T23:59:59-01:00",
      });
      // 付与はあるので、弾かれる理由は失効期限だけ。
      await insert(h.appDb, "mcp_connection_project_grants", {
        ...ts,
        id: "grant-year-overflow",
        connection_id: "conn-year-overflow",
        project_id: "p-w",
        is_active: 1,
        revoked_at: null,
      });
      await expectInactive(h, secret);
    },
    testTimeout,
  );

  // ---- ここから下は第2回レビュー修正の回帰試験（S1〜S5） ----

  it(
    "S1: 失効した claim_request_id で新しい世代は取り直せず、別の実行者にも token は渡らない（M3）",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const expireLease = () =>
        h.appDb
          .prepare("UPDATE ai_jobs SET lease_expires_at = ? WHERE id = ?")
          .bind(PAST, job)
          .run();
      const claim = (executor: string, requestId: string) =>
        callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: job,
          executor_instance_id: executor,
          claim_request_id: requestId,
        });

      const first = await claimOk(h, job, "exec-s1", "req-s1-a");
      expect(first.attempt_generation).toBe(1);

      // 生きている lease の間は、別の実行者が同じ依頼を出しても token は配られない。
      expectRefusal(await claim("exec-other", "req-s1-a"), "already_claimed");
      expect((await readJob(h.appDb, job)).attempt_generation).toBe(1);

      await expireLease();
      // 別の依頼なら次の世代を確保できる。
      const second = await claimOk(h, job, "exec-s1", "req-s1-b");
      expect(second.attempt_generation).toBe(2);

      // 世代が進んでも、別の実行者は同じ依頼で token を取れない。
      expectRefusal(await claim("exec-other", "req-s1-a"), "already_claimed");
      expect((await readJob(h.appDb, job)).attempt_generation).toBe(2);

      await expireLease();
      // 履歴の鍵は接続ごと（実行者ではない）なので、別の実行者が同じ依頼を出しても
      // 失効後に同じ依頼で新しい世代は取り直せない。
      expectRefusal(await claim("exec-other", "req-s1-a"), "already_claimed");
      // 3世代目は配られていない。
      expect((await readJob(h.appDb, job)).attempt_generation).toBe(2);
    },
    testTimeout,
  );

  it(
    "S2: 結果文書だけの完了は本文を空で確定し、文書が消えても再提示は再生になる（N3・N2）",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-s2", "req-s2");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-s2",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );

      // 本文を渡さず、結果文書の参照だけを渡す。
      const args = { ...owned, outcome: "completed", document_id: "doc-w" };
      const done = okData(await callTool(h, ACTOR_SECRET, "complete_job", args));
      expect(done.replayed).toBe(false);
      expect(done.result_id).toBe(`${job}:1`);

      const reply = await h.appDb
        .prepare("SELECT content_md, structured_actions_json FROM messages WHERE job_id = ?")
        .bind(job)
        .first<{ content_md: string | null; structured_actions_json: string | null }>();
      expect(reply?.content_md).toBe("");
      expect(reply?.structured_actions_json ?? "").toContain("doc-w");

      // 参照先の文書が後から消えても、同じ引数の再提示は再生として成功する。
      await h.appDb.prepare("DELETE FROM documents WHERE id = ?").bind("doc-w").run();
      const replay = okData(await callTool(h, ACTOR_SECRET, "complete_job", args));
      expect(replay.replayed).toBe(true);
      expect(replay.result_id).toBe(`${job}:1`);
      expect(await countMessages(h.appDb, job)).toBe(1);
    },
    testTimeout,
  );

  it(
    "S3: 本文も結果文書も無い完了は validation_error で、ジョブは running のまま（N3）",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-s3", "req-s3");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-s3",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );

      expectRefusal(
        await callTool(h, ACTOR_SECRET, "complete_job", { ...owned, outcome: "completed" }),
        "validation_error",
      );
      expect((await readJob(h.appDb, job)).status).toBe("running");
      expect(await countMessages(h.appDb, job)).toBe(0);
    },
    testTimeout,
  );

  it(
    "S4: 付与の無いプロジェクトのジョブは report_started・report_progress・complete_job も not_found（R1 の拡張）",
    async () => {
      // R1 が作った p-b のジョブ（conn-w は p-b の付与を持たない）。
      const owned = {
        job_id: "job-b1",
        attempt_generation: 1,
        lease_token: "lease-fabricated-s4",
        executor_instance_id: "exec-r1",
      };
      expectRefusal(await callTool(h, ACTOR_SECRET, "report_started", owned), "not_found");
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "report_progress", { ...owned, phase: "working" }),
        "not_found",
      );
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: "s4 reply",
        }),
        "not_found",
      );
      const row = await readJob(h.appDb, "job-b1");
      expect(row.status).toBe("queued");
      expect(row.started_at).toBeNull();
      expect(row.lease_token).toBeNull();
      expect(await countMessages(h.appDb, "job-b1")).toBe(0);
    },
    testTimeout,
  );

  it(
    "S5: 開始時刻を 65 秒前に倒すと actual_sec は 60 以上になり、累計は actual_sec の分だけ増える（R10 の確定化）",
    async () => {
      await expireLiveLeases(h.appDb);
      const beforeSec = await memberActiveSec(h.appDb, "m-w");
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-s5", "req-s5");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-s5",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );
      // 時計は進めず、開始時刻だけを 65 秒前へ倒す（actual_sec を確実に 60 以上にする）。
      await h.appDb
        .prepare("UPDATE ai_jobs SET started_at = ? WHERE id = ?")
        .bind(new Date(Date.now() - 65_000).toISOString(), job)
        .run();

      const done = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: "s5 reply",
        }),
      );
      expect(done.replayed).toBe(false);

      const row = await readJob(h.appDb, job);
      expect(typeof row.actual_sec).toBe("number");
      const actualSec = Number(row.actual_sec);
      expect(actualSec).toBeGreaterThanOrEqual(60);
      expect(await memberActiveSec(h.appDb, "m-w")).toBe(beforeSec + actualSec);
    },
    testTimeout,
  );

  // ---- ここから下は第3回レビュー修正の回帰試験（T1〜T4） ----

  it(
    "T1: 双子の加算に先を越されても、累計の加算が空振りすれば確定は何も残さない（M2）",
    async () => {
      await expireLiveLeases(h.appDb);
      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-t1", "req-t1");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-t1",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );
      // 開始時刻を 65 秒前へ倒し、actual_sec が 60 以上になるようにする（累計の加算文が載る）。
      await h.appDb
        .prepare("UPDATE ai_jobs SET started_at = ? WHERE id = ?")
        .bind(new Date(Date.now() - 65_000).toISOString(), job)
        .run();
      // 双子の確定が先に同じ加算を済ませた後姿を作る。
      // この後姿だけを見る照合では、この確定の加算が空振りしていても見抜けない。
      const beforeSec = await memberActiveSec(h.appDb, "m-w");
      await h.appDb
        .prepare("UPDATE ai_members SET total_active_sec = total_active_sec + 65 WHERE id = ?")
        .bind("m-w")
        .run();
      expect(await memberActiveSec(h.appDb, "m-w")).toBe(beforeSec + 65);

      // この確定の累計の加算（必須文）だけを空振りさせる。
      await h.appDb
        .prepare(
          "CREATE TRIGGER fail_total_w2 BEFORE UPDATE ON ai_members " +
            "BEGIN SELECT RAISE(IGNORE); END;",
        )
        .run();
      try {
        const outcome = await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: "t1 reply",
        });
        // バッチ内の changes() の断言文が空振りを見抜き、何も確定しない。
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.code).toBe("stale_generation");
        expect((await readJob(h.appDb, job)).status).toBe("running");
        expect(await countMessages(h.appDb, job)).toBe(0);
        expect(await countRows(h.appDb, "mcp_result_assertions")).toBe(0);
        // 双子の加算分だけが残り、この確定の分は足されていない。
        expect(await memberActiveSec(h.appDb, "m-w")).toBe(beforeSec + 65);
      } finally {
        await h.appDb.prepare("DROP TRIGGER fail_total_w2").run();
      }
    },
    testTimeout,
  );

  it(
    "T2: 本文の上限は 100,000 文字で、超えた完了は validation_error、ちょうどなら通る（N5）",
    async () => {
      await expireLiveLeases(h.appDb);
      // S2 が doc-w を消しているので、同じプロジェクトの実在する文書を用意し直す。
      const doc = await h.appDb
        .prepare("SELECT id FROM documents WHERE id = ?")
        .bind("doc-w")
        .first<{ id: string }>();
      if (doc === null) {
        await insert(h.appDb, "documents", {
          created_at: T0,
          updated_at: T0,
          id: "doc-w",
          project_id: "p-w",
          doc_kind: "ai_artifact",
          title: "Doc W",
          content_md: "",
          author_type: "user",
          author_member_id: null,
          doc_status: "draft",
          is_pinned_context: 0,
          revision: 1,
        });
      }

      const job = await addJob(h.appDb);
      const claim = await claimOk(h, job, "exec-t2", "req-t2");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-t2",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );

      // 100,001 文字（空白だけ）の本文。上限は正規化より前に掛かるので validation_error。
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: " ".repeat(100_001),
          document_id: "doc-w",
        }),
        "validation_error",
      );
      expect((await readJob(h.appDb, job)).status).toBe("running");
      expect(await countMessages(h.appDb, job)).toBe(0);

      // ちょうど 100,000 文字は文字数の上限では弾かれない
      // （空白だけなので本文なしとして扱われ、結果文書だけの完了になる）。
      const atLimit = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: " ".repeat(100_000),
          document_id: "doc-w",
        }),
      );
      expect(atLimit.replayed).toBe(false);
      expect((await readJob(h.appDb, job)).status).toBe("completed");
    },
    testTimeout,
  );

  it(
    "T3: バトン由来のジョブの完了は紐づくタスクを done にし、経験値を計上し、監査に適用済みを残す（N1）",
    async () => {
      await expireLiveLeases(h.appDb);
      // baton_source_type が user_instruction 以外（routine）のジョブだけがタスク連動を持つ。
      const job = await addJob(h.appDb, { baton_source_type: "routine" });
      await insert(h.appDb, "tasks", {
        created_at: T0,
        updated_at: T0,
        id: "task-t3",
        owner_type: "ai_member",
        owner_member_id: "m-w",
        project_id: "p-w",
        title: "Fixture task T3",
        status: "todo",
        linked_job_id: job,
      });

      const claim = await claimOk(h, job, "exec-t3", "req-t3");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-t3",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );

      const before = await auditIds(h.appDb);
      const done = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          ...owned,
          outcome: "completed",
          content_md: "t3 reply",
        }),
      );
      expect(done.replayed).toBe(false);
      expect((await readJob(h.appDb, job)).status).toBe("completed");

      // 紐づくタスクは完了になり、経験値の行がジョブを発生源として残る。
      const task = await h.appDb
        .prepare("SELECT status FROM tasks WHERE id = ?")
        .bind("task-t3")
        .first<{ status: string }>();
      expect(task?.status).toBe("done");
      const credited = await h.appDb
        .prepare(
          "SELECT 1 AS found FROM exp_events " +
            "WHERE source_ref_type = 'ai_job' AND source_ref_id = ? AND event_type = 'job_completed'",
        )
        .bind(job)
        .first<{ found: number }>();
      expect(credited).not.toBeNull();
      // タスク完了そのものの経験値行も、タスクを発生源として残る。
      const taskCredited = await h.appDb
        .prepare(
          "SELECT 1 AS found FROM exp_events " +
            "WHERE target_type = 'ai_member' AND event_type = 'task_completed' " +
            "AND source_ref_type = 'task' AND source_ref_id = ?",
        )
        .bind("task-t3")
        .first<{ found: number }>();
      expect(taskCredited).not.toBeNull();

      // 監査の summary には付随効果の適用有無が載る（適用済み）。
      const rows = await newWriteRowsFor(h.appDb, "conn-w", before);
      const completeRow = rows.find((row) => auditSummary(row).tool === "complete_job");
      expect(completeRow).toBeDefined();
      expect(completeRow?.summary_json ?? "").toMatch(/"side_effects"\s*:\s*"applied"/);
    },
    testTimeout,
  );

  it(
    "T4: 失効期限が 'now' や数値の actor 接続も HTTP 403 connection_inactive（M9）",
    async () => {
      const cases = [
        { id: "conn-w-now", secret: "actor-secret-now", expires_at: "now" },
        { id: "conn-w-num", secret: "actor-secret-num", expires_at: "2462502.5" },
      ] as const;
      for (const item of cases) {
        await insert(h.appDb, "mcp_connections", {
          created_at: T0,
          updated_at: T0,
          id: item.id,
          display_name: `Unusable ${item.id}`,
          member_id: "m-w",
          qualification: "actor",
          status: "active",
          include_main: 0,
          secret_hash_current: sha(item.secret),
          expires_at: item.expires_at,
        });
        // 付与はあるので、弾かれる理由は失効期限だけ。
        await insert(h.appDb, "mcp_connection_project_grants", {
          created_at: T0,
          updated_at: T0,
          id: `grant-${item.id}`,
          connection_id: item.id,
          project_id: "p-w",
          is_active: 1,
          revoked_at: null,
        });
        await expectInactive(h, item.secret);
      }
    },
    testTimeout,
  );

  it(
    "T5: 紐づくタスクが2件ある時、片方の完了が空振りしても確定は成功し、監査は未確認になる（N1）",
    async () => {
      await expireLiveLeases(h.appDb);
      // baton_source_type が user_instruction 以外（routine）のジョブだけがタスク連動を持つ。
      const job = await addJob(h.appDb, { baton_source_type: "routine" });
      for (const id of ["task-t5a", "task-t5b"]) {
        await insert(h.appDb, "tasks", {
          created_at: T0,
          updated_at: T0,
          id,
          owner_type: "ai_member",
          owner_member_id: "m-w",
          project_id: "p-w",
          title: `Fixture task ${id}`,
          status: "todo",
          linked_job_id: job,
        });
      }

      const claim = await claimOk(h, job, "exec-t5", "req-t5");
      const owned = {
        job_id: job,
        attempt_generation: claim.attempt_generation,
        lease_token: claim.lease_token,
        executor_instance_id: "exec-t5",
      };
      expect(okData(await callTool(h, ACTOR_SECRET, "report_started", owned)).started).toBe(
        "recorded",
      );

      const before = await auditIds(h.appDb);
      // task-t5b の完了だけを空振りさせる（RAISE(IGNORE) なのでバッチ自体は落ちない）。
      await h.appDb
        .prepare(
          "CREATE TRIGGER fail_task_b BEFORE UPDATE ON tasks " +
            "WHEN OLD.id = 'task-t5b' BEGIN SELECT RAISE(IGNORE); END;",
        )
        .run();
      try {
        const done = okData(
          await callTool(h, ACTOR_SECRET, "complete_job", {
            ...owned,
            outcome: "completed",
            content_md: "t5 reply",
          }),
        );
        // 付随効果の段の取りこぼしは、結果の採用そのものを落とさない。
        expect(done.replayed).toBe(false);
        expect((await readJob(h.appDb, job)).status).toBe("completed");

        // 効いたタスクだけが done になり、空振りしたタスクは todo のまま。
        const taskA = await h.appDb
          .prepare("SELECT status FROM tasks WHERE id = ?")
          .bind("task-t5a")
          .first<{ status: string }>();
        expect(taskA?.status).toBe("done");
        const taskB = await h.appDb
          .prepare("SELECT status FROM tasks WHERE id = ?")
          .bind("task-t5b")
          .first<{ status: string }>();
        expect(taskB?.status).toBe("todo");

        // 付随効果を読み直して確かめた結果、未確認として監査に残る。
        const rows = await newWriteRowsFor(h.appDb, "conn-w", before);
        const completeRow = rows.find((row) => auditSummary(row).tool === "complete_job");
        expect(completeRow).toBeDefined();
        expect(completeRow?.summary_json ?? "").toMatch(/"side_effects"\s*:\s*"unconfirmed"/);
      } finally {
        await h.appDb.prepare("DROP TRIGGER fail_task_b").run();
      }
    },
    testTimeout,
  );
});

describe("claim 詰まり再現：lease 期限切れの running な先行ジョブ（2026-12-27 切り分け）", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  it(
    "先行ジョブが失敗無報告のまま lease 期限切れになっても、後続は順序どおり進む",
    async () => {
      // addJob の extras は固定列（turn_seq=1）を差し替えられないため、jobRow で直接入れる。
      const jobA = "job-repro-a";
      const jobB = "job-repro-b";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobA, turn_seq: 1 }));
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobB, turn_seq: 2 }));

      // A を claim → started まで成功させる（本番 01a2b5ee の 05:17:29/30Z と同じ形）。
      const claimA = await claimOk(h, jobA, "exec-repro", "req-repro-a1");
      expect(claimA.attempt_generation).toBe(1);
      expect(
        okData(
          await callTool(h, ACTOR_SECRET, "report_started", {
            job_id: jobA,
            attempt_generation: claimA.attempt_generation,
            lease_token: claimA.lease_token,
            executor_instance_id: "exec-repro",
          }),
        ).started,
      ).toBe("recorded");

      // A の lease が生きている間は、B は順序ガードで止まる（対照：ガード自体は生きている）。
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: jobB,
          executor_instance_id: "exec-repro",
          claim_request_id: "req-repro-b1",
        }),
        "already_claimed",
      );

      // A が失敗を報告しないまま lease 期限切れになる（起点の再現）。
      await h.appDb
        .prepare("UPDATE ai_jobs SET lease_expires_at = ? WHERE id = ?")
        .bind(PAST, jobA)
        .run();
      expect(await readJob(h.appDb, jobA)).toMatchObject({
        status: "running",
        attempt_generation: 1,
        lease_expires_at: PAST,
      });

      // 死んだ A 自身は再 claim できる（at_least_once・世代 1 < 3）。
      const reclaimA = await claimOk(h, jobA, "exec-repro", "req-repro-a2");
      expect(reclaimA.attempt_generation).toBe(2);

      // 再 claim した A がまた報告なしに lease 期限切れになる。
      await h.appDb
        .prepare("UPDATE ai_jobs SET lease_expires_at = ? WHERE id = ?")
        .bind(PAST, jobA)
        .run();

      // 本命の断言：lease 期限切れの running な A は B のブロッカーにならない。
      // 修正前はここが already_claimed で詰まる（fail-before）。
      const claimB = await claimOk(h, jobB, "exec-repro", "req-repro-b2");
      expect(claimB.attempt_generation).toBe(1);
      expect(await readJob(h.appDb, jobB)).toMatchObject({
        status: "running",
        attempt_generation: 1,
      });
      // A の行は claim では変わらない（処分は claim の仕事ではない）。
      expect(await readJob(h.appDb, jobA)).toMatchObject({
        status: "running",
        attempt_generation: 2,
        lease_expires_at: PAST,
      });

      // 対照1：lease が生きている running な先行（B）は後続 C を止め続ける。
      const jobC = "job-repro-c";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobC, turn_seq: 3 }));
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: jobC,
          executor_instance_id: "exec-repro",
          claim_request_id: "req-repro-c1",
        }),
        "already_claimed",
      );

      // 対照2：queued のままの先行（C）も後続 D を止め続ける（queued の扱いは不変）。
      const jobD = "job-repro-d";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobD, turn_seq: 4 }));
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: jobD,
          executor_instance_id: "exec-repro",
          claim_request_id: "req-repro-d1",
        }),
        "already_claimed",
      );
    },
    testTimeout,
  );
});

describe("claim 詰まり再現：lease 未記録（NULL）の running な先行ジョブ", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  it(
    "先行が running で lease_expires_at が NULL のままなら、後続は従来どおり already_claimed で止まる",
    async () => {
      // lease を一度も記録しないまま running になっている先行（lease_expires_at は NULL）。
      // 免除してよいのは「lease が記録されていて失効済み」の running だけなので、これは止め続ける。
      const jobA = "job-nulllease-a";
      const jobB = "job-nulllease-b";
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({
          id: jobA,
          turn_seq: 1,
          status: "running",
          attempt_generation: 1,
          lease_token: "lease-null-a",
          lease_expires_at: null,
          claimed_by_runner_id: "exec-null",
        }),
      );
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobB, turn_seq: 2 }));
      expect(await readJob(h.appDb, jobA)).toMatchObject({
        status: "running",
        lease_expires_at: null,
      });

      // 本命の断言：NULL の lease は「失効済み」と判定できないので、B は確保できない。
      // 修正前は三値論理で先行がブロッカーから外れ、ここが成功してしまっていた（fail-before）。
      const before = await auditIds(h.appDb);
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: jobB,
          executor_instance_id: "exec-null",
          claim_request_id: "req-null-b1",
        }),
        "already_claimed",
      );
      // B の行は確保されていない（世代も status も動かない）。
      expect(await readJob(h.appDb, jobB)).toMatchObject({
        status: "queued",
        attempt_generation: 0,
        lease_expires_at: null,
      });

      // 監査には、外部の結果コードとは別に、順序ガードで落ちたことが残る。
      const rows = await newWriteRowsFor(h.appDb, "conn-w", before);
      expect(rows.length).toBe(1);
      expect(rows[0]?.summary_json ?? "").toMatch(/"claim_fail_reason"\s*:\s*"prior_blocking"/);
    },
    testTimeout,
  );
});

describe("claim 追い越し後の再 claim 拒否：後続の確保が確定した先行は再び走らない（2026-12-27 レビュー必須1）", () => {
  let h: Harness;
  const X_SECRET = "actor-x-secret-fixture-overtake";
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
    // 別宛先メンバー m-x 用の actor 接続（seed の conn-w は m-w 専用）。
    const ts = { created_at: T0, updated_at: T0 };
    await insert(h.appDb, "mcp_connections", {
      ...ts,
      id: "conn-x",
      display_name: "Actor X",
      member_id: "m-x",
      qualification: "actor",
      status: "active",
      include_main: 0,
      secret_hash_current: sha(X_SECRET),
      expires_at: FAR,
    });
    await insert(h.appDb, "mcp_connection_project_grants", {
      ...ts,
      id: "grant-x",
      connection_id: "conn-x",
      project_id: "p-w",
      is_active: 1,
      revoked_at: null,
    });
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  async function claimOkAs(secret: string, jobId: string, executor: string, requestId: string) {
    const r = await callTool(h, secret, "claim_job", {
      job_id: jobId,
      executor_instance_id: executor,
      claim_request_id: requestId,
    });
    if (!r.ok) throw new Error("claim failed: " + r.code);
    return r.data as {
      attempt_generation: number;
      lease_token: string;
      lease_expires_at: string;
    };
  }

  async function expireLease(jobId: string): Promise<void> {
    await h.appDb
      .prepare("UPDATE ai_jobs SET lease_expires_at = ? WHERE id = ?")
      .bind(PAST, jobId)
      .run();
  }

  async function expectSuccessorReason(before: Set<string>): Promise<void> {
    const rows = await newWriteRowsFor(h.appDb, "conn-w", before);
    expect(rows.length).toBe(1);
    expect(rows[0]?.summary_json ?? "").toMatch(/"claim_fail_reason"\s*:\s*"successor_claimed"/);
  }

  it(
    "同一宛先：後続が完了した後は、失効した先行を再 claim できない",
    async () => {
      await expireLiveLeases(h.appDb);
      const jobA = "job-ov1-a";
      const jobB = "job-ov1-b";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobA, turn_seq: 11 }));
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobB, turn_seq: 12 }));

      const claimA = await claimOk(h, jobA, "exec-ov1", "req-ov1-a1");
      expect(
        okData(
          await callTool(h, ACTOR_SECRET, "report_started", {
            job_id: jobA,
            attempt_generation: claimA.attempt_generation,
            lease_token: claimA.lease_token,
            executor_instance_id: "exec-ov1",
          }),
        ).started,
      ).toBe("recorded");
      await expireLease(jobA);

      // 後続 B が追い越して確保・完了する。
      const claimB = await claimOk(h, jobB, "exec-ov1", "req-ov1-b1");
      const doneB = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          job_id: jobB,
          attempt_generation: claimB.attempt_generation,
          lease_token: claimB.lease_token,
          executor_instance_id: "exec-ov1",
          outcome: "completed",
          content_md: "reply B",
        }),
      );
      expect(doneB.result_id).toBe(jobB + ":1");

      // 本命の断言：後続の確保が確定した以上、A は新しい世代で再び走らない。
      // 修正前はここが成功し、結果が B, A の逆順に載る（fail-before）。
      const before = await auditIds(h.appDb);
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: jobA,
          executor_instance_id: "exec-ov1",
          claim_request_id: "req-ov1-a2",
        }),
        "already_claimed",
      );
      expect(await readJob(h.appDb, jobA)).toMatchObject({
        status: "running",
        attempt_generation: 1,
        lease_expires_at: PAST,
      });
      expect(await countMessages(h.appDb, jobA)).toBe(0);
      await expectSuccessorReason(before);
    },
    testTimeout,
  );

  it(
    "別宛先：後続が実行中（lease 生存）でも、失効した先行を再 claim できない",
    async () => {
      await expireLiveLeases(h.appDb);
      const jobA = "job-ov2-a";
      const jobB = "job-ov2-b";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobA, turn_seq: 21 }));
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({
          id: jobB,
          turn_seq: 22,
          target_member_id: "m-x",
          provider_id: "prov-o",
        }),
      );

      const claimA = await claimOk(h, jobA, "exec-ov2", "req-ov2-a1");
      expect(claimA.attempt_generation).toBe(1);
      await expireLease(jobA);

      // 別宛先の後続 B が追い越して確保する（同一宛先ガードは効かない範囲）。
      const claimB = await claimOkAs(X_SECRET, jobB, "exec-ov2x", "req-ov2-b1");
      expect(claimB.attempt_generation).toBe(1);
      expect(await readJob(h.appDb, jobB)).toMatchObject({ status: "running" });

      const before = await auditIds(h.appDb);
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: jobA,
          executor_instance_id: "exec-ov2",
          claim_request_id: "req-ov2-a2",
        }),
        "already_claimed",
      );
      expect(await readJob(h.appDb, jobA)).toMatchObject({
        status: "running",
        attempt_generation: 1,
        lease_expires_at: PAST,
      });
      await expectSuccessorReason(before);
    },
    testTimeout,
  );

  it(
    "別宛先：後続が失敗終端した後も、失効した先行を再 claim できない",
    async () => {
      await expireLiveLeases(h.appDb);
      const jobA = "job-ov3-a";
      const jobB = "job-ov3-b";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobA, turn_seq: 31 }));
      await insert(
        h.appDb,
        "ai_jobs",
        jobRow({
          id: jobB,
          turn_seq: 32,
          target_member_id: "m-x",
          provider_id: "prov-o",
        }),
      );

      const claimA = await claimOk(h, jobA, "exec-ov3", "req-ov3-a1");
      expect(claimA.attempt_generation).toBe(1);
      await expireLease(jobA);

      const claimB = await claimOkAs(X_SECRET, jobB, "exec-ov3x", "req-ov3-b1");
      const doneB = okData(
        await callTool(h, X_SECRET, "complete_job", {
          job_id: jobB,
          attempt_generation: claimB.attempt_generation,
          lease_token: claimB.lease_token,
          executor_instance_id: "exec-ov3x",
          outcome: "failed",
          error_code: "FIXTURE_FAIL",
        }),
      );
      expect(doneB.result_id).toBe(jobB + ":1");
      expect(await readJob(h.appDb, jobB)).toMatchObject({ status: "failed" });

      const before = await auditIds(h.appDb);
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: jobA,
          executor_instance_id: "exec-ov3",
          claim_request_id: "req-ov3-a2",
        }),
        "already_claimed",
      );
      expect(await readJob(h.appDb, jobA)).toMatchObject({
        status: "running",
        attempt_generation: 1,
        lease_expires_at: PAST,
      });
      await expectSuccessorReason(before);
    },
    testTimeout,
  );

  it(
    "後続の lease が失効していても、確保が確定した以上は先行を再 claim できない",
    async () => {
      await expireLiveLeases(h.appDb);
      const jobA = "job-ov4-a";
      const jobB = "job-ov4-b";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobA, turn_seq: 41 }));
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobB, turn_seq: 42 }));

      const claimA = await claimOk(h, jobA, "exec-ov4", "req-ov4-a1");
      expect(claimA.attempt_generation).toBe(1);
      await expireLease(jobA);
      const claimB = await claimOk(h, jobB, "exec-ov4", "req-ov4-b1");
      expect(claimB.attempt_generation).toBe(1);
      // 後続 B の lease も失効させる。確保の確定は lease の生存とは別である。
      await expireLease(jobB);

      const before = await auditIds(h.appDb);
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "claim_job", {
          job_id: jobA,
          executor_instance_id: "exec-ov4",
          claim_request_id: "req-ov4-a2",
        }),
        "already_claimed",
      );
      expect(await readJob(h.appDb, jobA)).toMatchObject({
        status: "running",
        attempt_generation: 1,
        lease_expires_at: PAST,
      });
      await expectSuccessorReason(before);
    },
    testTimeout,
  );

  it(
    "対照：後続がまだ確保されていなければ、失効した先行自身は再 claim できる",
    async () => {
      await expireLiveLeases(h.appDb);
      const jobA = "job-ov5-a";
      const jobB = "job-ov5-b";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobA, turn_seq: 51 }));
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobB, turn_seq: 52 }));

      const claimA = await claimOk(h, jobA, "exec-ov5", "req-ov5-a1");
      expect(claimA.attempt_generation).toBe(1);
      await expireLease(jobA);

      // B は queued のまま（世代 0）＝確保は確定していない。
      expect(await readJob(h.appDb, jobB)).toMatchObject({
        status: "queued",
        attempt_generation: 0,
      });
      const reclaimA = await claimOk(h, jobA, "exec-ov5", "req-ov5-a2");
      expect(reclaimA.attempt_generation).toBe(2);
    },
    testTimeout,
  );
});

describe("追い越し後の遅れた書込み拒否：後続の確保が確定した先行の書込みは確定しない（2026-12-27 再レビュー必須1）", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  async function expireLease(jobId: string): Promise<void> {
    await h.appDb
      .prepare("UPDATE ai_jobs SET lease_expires_at = ? WHERE id = ?")
      .bind(PAST, jobId)
      .run();
  }

  /**
   * 先行の lease を未来へ戻す。
   * 「失効直前に受け付けられた要求が、DB 到着だけ失効境界をまたいで滞留した」状態の再現。
   * 書込み側の入口判定（所有・lease 生存）はこの状態では素通りするので、
   * 止めるかどうかは後続ガードだけが決める。
   */
  async function reviveLease(jobId: string, expiresAt: string): Promise<void> {
    await h.appDb
      .prepare("UPDATE ai_jobs SET lease_expires_at = ? WHERE id = ?")
      .bind(expiresAt, jobId)
      .run();
  }

  it(
    "反例1：後続が完了した後に届いた先行の遅れた complete は確定せず、結果は逆順にならない",
    async () => {
      await expireLiveLeases(h.appDb);
      const jobA = "job-wf1-a";
      const jobB = "job-wf1-b";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobA, turn_seq: 61 }));
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobB, turn_seq: 62 }));

      const claimA = await claimOk(h, jobA, "exec-wf1", "req-wf1-a1");
      expect(
        okData(
          await callTool(h, ACTOR_SECRET, "report_started", {
            job_id: jobA,
            attempt_generation: claimA.attempt_generation,
            lease_token: claimA.lease_token,
            executor_instance_id: "exec-wf1",
          }),
        ).started,
      ).toBe("recorded");
      await expireLease(jobA);

      // 後続 B が追い越して確保・完了する。
      const claimB = await claimOk(h, jobB, "exec-wf1", "req-wf1-b1");
      const doneB = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          job_id: jobB,
          attempt_generation: claimB.attempt_generation,
          lease_token: claimB.lease_token,
          executor_instance_id: "exec-wf1",
          outcome: "completed",
          content_md: "reply B",
        }),
      );
      expect(doneB.result_id).toBe(jobB + ":1");
      expect(await countMessages(h.appDb, jobB)).toBe(1);

      // A の complete は失効直前に受け付けられ、到着だけが境界をまたいだものとして届く。
      await reviveLease(jobA, FAR);
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          job_id: jobA,
          attempt_generation: claimA.attempt_generation,
          lease_token: claimA.lease_token,
          executor_instance_id: "exec-wf1",
          outcome: "completed",
          content_md: "reply A (late)",
        }),
        "stale_generation",
      );
      // A は終端せず、発言も載らない。結果の並びは B だけのまま。
      expect(await readJob(h.appDb, jobA)).toMatchObject({
        status: "running",
        attempt_generation: 1,
        result_id: null,
      });
      expect(await countMessages(h.appDb, jobA)).toBe(0);
    },
    testTimeout,
  );

  it(
    "反例2：後続が実行中の間に届いた先行の遅れた progress は受理されず、lease も蘇らない",
    async () => {
      await expireLiveLeases(h.appDb);
      const jobA = "job-wf2-a";
      const jobB = "job-wf2-b";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobA, turn_seq: 71 }));
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobB, turn_seq: 72 }));

      const claimA = await claimOk(h, jobA, "exec-wf2", "req-wf2-a1");
      expect(claimA.attempt_generation).toBe(1);
      await expireLease(jobA);

      // 後続 B が追い越して確保し、実行中。
      const claimB = await claimOk(h, jobB, "exec-wf2", "req-wf2-b1");
      expect(claimB.attempt_generation).toBe(1);
      expect(await readJob(h.appDb, jobB)).toMatchObject({ status: "running" });

      // A の progress は失効直前に受け付けられ、到着だけが境界をまたいだものとして届く。
      // lease は「生きているが、進捗の延長幅（10分）より先に切れる」値に戻す。
      // 修正前はここで延長が確定し、A の lease が B と並んで生き返る（fail-before）。
      const revivedExpiry = new Date(Date.now() + 60_000).toISOString();
      await reviveLease(jobA, revivedExpiry);
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "report_progress", {
          job_id: jobA,
          attempt_generation: claimA.attempt_generation,
          lease_token: claimA.lease_token,
          executor_instance_id: "exec-wf2",
          phase: "generating",
          live_text: "late progress",
        }),
        "stale_generation",
      );
      // 延長は確定せず、進捗行も残らない。
      expect(await readJob(h.appDb, jobA)).toMatchObject({
        status: "running",
        attempt_generation: 1,
        lease_expires_at: revivedExpiry,
      });
      expect(await countProgressRows(h.appDb, jobA)).toBe(0);

      // 対照：現在の保持者 B の進捗と完了は通常どおり進む。
      const progressB = okData(
        await callTool(h, ACTOR_SECRET, "report_progress", {
          job_id: jobB,
          attempt_generation: claimB.attempt_generation,
          lease_token: claimB.lease_token,
          executor_instance_id: "exec-wf2",
          phase: "generating",
          live_text: "progress B",
        }),
      );
      expect(progressB.accepted).toBe(true);
      const doneB = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          job_id: jobB,
          attempt_generation: claimB.attempt_generation,
          lease_token: claimB.lease_token,
          executor_instance_id: "exec-wf2",
          outcome: "completed",
          content_md: "reply B",
        }),
      );
      expect(doneB.result_id).toBe(jobB + ":1");
    },
    testTimeout,
  );

  it(
    "反例3：後続が完了した後に届いた先行の遅れた started は記録されない",
    async () => {
      await expireLiveLeases(h.appDb);
      const jobA = "job-wf3-a";
      const jobB = "job-wf3-b";
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobA, turn_seq: 81 }));
      await insert(h.appDb, "ai_jobs", jobRow({ id: jobB, turn_seq: 82 }));

      const claimA = await claimOk(h, jobA, "exec-wf3", "req-wf3-a1");
      expect(claimA.attempt_generation).toBe(1);
      // A は started を記録しないまま失効する。
      await expireLease(jobA);

      const claimB = await claimOk(h, jobB, "exec-wf3", "req-wf3-b1");
      const doneB = okData(
        await callTool(h, ACTOR_SECRET, "complete_job", {
          job_id: jobB,
          attempt_generation: claimB.attempt_generation,
          lease_token: claimB.lease_token,
          executor_instance_id: "exec-wf3",
          outcome: "completed",
          content_md: "reply B",
        }),
      );
      expect(doneB.result_id).toBe(jobB + ":1");

      // A の started は失効直前に受け付けられ、到着だけが境界をまたいだものとして届く。
      await reviveLease(jobA, FAR);
      expectRefusal(
        await callTool(h, ACTOR_SECRET, "report_started", {
          job_id: jobA,
          attempt_generation: claimA.attempt_generation,
          lease_token: claimA.lease_token,
          executor_instance_id: "exec-wf3",
        }),
        "stale_generation",
      );
      expect(await readJob(h.appDb, jobA)).toMatchObject({
        status: "running",
        attempt_generation: 1,
        started_at: null,
      });
    },
    testTimeout,
  );
});
