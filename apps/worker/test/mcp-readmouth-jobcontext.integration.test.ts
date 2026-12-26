/**
 * 読み口 J：`read_job_context`。隔離ハーネスの架空データだけを使う。
 * 正常系（全項目・指紋の順序一致）／fingerprint_only／上限超過／範囲外／actor 資格を実測する。
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const secret = "mcp-secret-j1";
const actorSecret = "mcp-actor-secret-j1";
const at = "2026-12-23T00:00:00.000Z";
const ts = { created_at: at, updated_at: at };
const hookTimeout = 120_000;
const testTimeout = 60_000;

/** 上限（200,000 文字）を超える履歴を作るための1件あたりの本文長。 */
const bigBody = "J".repeat(70_000);

type Value = string | number | null;
type Values = Record<string, Value>;
type Column = { name: string; notnull: number; dflt_value: string | null; pk: number };
type Db = Harness["appDb"];
type JsonObject = Record<string, unknown>;

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error("invalid fixture identifier");
  return '"' + name + '"';
}

/** 固定値は必須、extras は実在する列のみ。未知の必須列は fixture の失敗にする。 */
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

type ChatStatus = "accepted" | "completed" | "cancelled";

async function addMessage(
  db: Db,
  conversation: string,
  project: string | null,
  seq: number,
  turn: number,
  sender: "user" | "ai_member",
  delivery: ChatStatus,
  body: string,
): Promise<void> {
  await insert(db, "messages", {
    ...ts,
    id: "msg-j-" + conversation + "-" + seq,
    conversation_id: conversation,
    project_id: project,
    server_seq: seq,
    turn_seq: turn,
    sender_type: sender,
    sender_member_id: sender === "user" ? null : "m-j2",
    delivery_status: delivery,
    content_md: body,
  });
}

async function addJob(db: Db, id: string, over: Values): Promise<void> {
  await insert(db, "ai_jobs", {
    ...ts,
    id,
    turn_group_id: "msg-j-conv-j1-5",
    project_id: "p-j1",
    conversation_id: "conv-j1",
    target_member_id: "m-j2",
    provider_id: "prov-j",
    effective_config_hash: "j1".repeat(32),
    job_type: "chat_reply",
    status: "running",
    cancel_requested: 0,
    attempt_generation: 1,
    ...over,
  });
}

async function seed(db: Db): Promise<void> {
  await insert(db, "app_users", {
    ...ts,
    id: "user-j",
    auth_subject_id: "subject-j",
    display_name: "利用者J",
  });
  await insert(db, "ai_providers", {
    ...ts,
    id: "prov-j",
    provider_key: "fixture-j-provider",
    display_name: "Fixture J",
    adapter_type: "gemini_agy",
    is_enabled: 1,
    supports_model_selection: 1,
    supports_effort_selection: 1,
    supports_custom_prompt: 1,
    supports_usage_reporting: 0,
    supports_server_session: 0,
    supports_file_injection: 0,
    supports_streaming: 0,
  });
  await insert(db, "ai_provider_models", {
    id: "model-j1",
    provider_id: "prov-j",
    model_slug: "model-j1",
    display_name: "Model J1",
    allowed_efforts_json: '["low","high"]',
    is_default: 1,
    is_enabled: 1,
    sort_order: 1,
  });
  for (const n of [1, 2]) {
    await insert(db, "ai_members", {
      ...ts,
      id: "m-j" + n,
      name: "Member J" + n,
      provider_id: "prov-j",
      is_archived: 0,
      default_model: "model-j1",
      default_effort: "low",
      default_custom_prompt: "メンバー既定" + n,
    });
  }
  for (const n of [1, 2]) {
    await insert(db, "projects", {
      ...ts,
      id: "p-j" + n,
      name: "Project J" + n,
      status: "active",
    });
    await insert(db, "project_members", {
      ...ts,
      id: "assignment-j" + n + "-1",
      member_id: "m-j1",
      project_id: "p-j" + n,
      is_active: 1,
    });
    await insert(db, "project_members", {
      ...ts,
      id: "assignment-j" + n + "-2",
      member_id: "m-j2",
      project_id: "p-j" + n,
      is_active: 1,
    });
    await insert(db, "conversations", {
      ...ts,
      id: "conv-j" + n,
      scope_type: "project_stream",
      project_id: "p-j" + n,
      is_archived: 0,
      last_server_seq: n === 1 ? 5 : 1,
      last_turn_seq: n === 1 ? 3 : 1,
    });
  }
  // 宛先メンバーの上書き（有効な配属の上書きと追加指示が現行値になる）。
  await db
    .prepare(
      "UPDATE project_members SET override_effort = ?, project_prompt_append = ? WHERE id = ?",
    )
    .bind("high", "プロジェクト追記", "assignment-j1-2")
    .run();

  await insert(db, "mcp_connections", {
    ...ts,
    id: "conn-j1",
    display_name: "Connection J",
    member_id: "m-j1",
    qualification: "viewer",
    status: "active",
    include_main: 0,
    secret_hash_current: sha(secret),
  });
  await insert(db, "mcp_connections", {
    ...ts,
    id: "conn-j-actor",
    display_name: "Actor J",
    member_id: "m-j1",
    qualification: "actor",
    status: "active",
    include_main: 0,
    secret_hash_current: sha(actorSecret),
    expires_at: "2099-01-01T00:00:00.000Z",
  });
  await insert(db, "mcp_connection_project_grants", {
    ...ts,
    id: "grant-j1",
    connection_id: "conn-j1",
    project_id: "p-j1",
    is_active: 1,
    revoked_at: null,
  });
  await insert(db, "mcp_connection_project_grants", {
    ...ts,
    id: "grant-j-actor",
    connection_id: "conn-j-actor",
    project_id: "p-j1",
    is_active: 1,
    revoked_at: null,
  });

  // conv-j1: 確定済みの利用者発言と AI 完了発言だけが履歴になる（取消は入らない）。
  await addMessage(db, "conv-j1", "p-j1", 1, 1, "user", "accepted", "J質問1");
  await addMessage(db, "conv-j1", "p-j1", 2, 1, "ai_member", "completed", "J応答1");
  await addMessage(db, "conv-j1", "p-j1", 3, 2, "user", "accepted", "J質問2");
  await addMessage(db, "conv-j1", "p-j1", 4, 2, "ai_member", "cancelled", "J途中出力");
  await addMessage(db, "conv-j1", "p-j1", 5, 3, "user", "accepted", "J質問3");
  await addMessage(db, "conv-j2", "p-j2", 1, 1, "user", "accepted", "J範囲外");

  await addJob(db, "job-j1", {
    message_id: "msg-j-conv-j1-5",
    turn_seq: 3,
    history_cutoff_turn_seq: 3,
    history_cutoff_server_seq: 3,
  });
  await addJob(db, "job-j2", {
    message_id: "msg-j-conv-j2-1",
    turn_group_id: "msg-j-conv-j2-1",
    conversation_id: "conv-j2",
    project_id: "p-j2",
    turn_seq: 1,
    history_cutoff_turn_seq: 1,
    history_cutoff_server_seq: 0,
  });

  // 同じ許可範囲（conv-j1 / p-j1）にありながら claim 済み（running）ではないジョブ。
  // 未 claim（queued）・終端（completed / failed）・語彙に無い状態を用意し、
  // どれも not_found になり内容を漏らさないことを実測する。
  const sameTurn = {
    message_id: "msg-j-conv-j1-5",
    turn_seq: 3,
    history_cutoff_turn_seq: 3,
    history_cutoff_server_seq: 3,
  };
  await addJob(db, "job-j-queued", { ...sameTurn, status: "queued" });
  await addJob(db, "job-j-completed", { ...sameTurn, status: "completed" });
  await addJob(db, "job-j-failed", { ...sameTurn, status: "failed" });
  await addJob(db, "job-j-unknown-status", { ...sameTurn, status: "mystery_state" });

  // conv-j3: 確定履歴の本文が上限（200,000 文字）を超える会話。
  await insert(db, "conversations", {
    ...ts,
    id: "conv-j3",
    scope_type: "project_stream",
    project_id: "p-j1",
    is_archived: 0,
    last_server_seq: 4,
    last_turn_seq: 4,
  });
  await addMessage(db, "conv-j3", "p-j1", 1, 1, "user", "accepted", bigBody);
  await addMessage(db, "conv-j3", "p-j1", 2, 2, "user", "accepted", bigBody);
  await addMessage(db, "conv-j3", "p-j1", 3, 3, "user", "accepted", bigBody);
  await addMessage(db, "conv-j3", "p-j1", 4, 4, "user", "accepted", "J上限の起点");
  await addJob(db, "job-j3", {
    message_id: "msg-j-conv-j3-4",
    turn_group_id: "msg-j-conv-j3-4",
    conversation_id: "conv-j3",
    turn_seq: 4,
  });

  // 参照文書は正本かつ自動参照対象だけ（project_bundle と同じ選定）。
  await insert(db, "documents", {
    ...ts,
    id: "doc-j1-pinned",
    project_id: "p-j1",
    doc_status: "canonical",
    author_type: "user",
    is_pinned_context: 1,
    revision: 2,
    title: "J参照",
    content_md: "J参照本文",
  });
  await insert(db, "documents", {
    ...ts,
    id: "doc-j1-unpinned",
    project_id: "p-j1",
    doc_status: "canonical",
    author_type: "user",
    is_pinned_context: 0,
    revision: 1,
    title: "J非参照",
    content_md: "J非参照本文",
  });
  await insert(db, "documents", {
    ...ts,
    id: "doc-j1-draft",
    project_id: "p-j1",
    doc_status: "draft",
    author_type: "user",
    is_pinned_context: 1,
    revision: 1,
    title: "J下書き",
    content_md: "J下書き本文",
  });
  await insert(db, "documents", {
    ...ts,
    id: "doc-j2-pinned",
    project_id: "p-j2",
    doc_status: "canonical",
    author_type: "user",
    is_pinned_context: 1,
    revision: 1,
    title: "J範囲外参照",
    content_md: "J範囲外参照本文",
  });

  // 記憶・ルールは承認済み有効版だけ。プロジェクトと席（宛先メンバー）に効くものを読む。
  const lesson = {
    ...ts,
    category: "rule",
    status: "approved",
    is_active: 1,
    revision: 1,
    approved_by: "user-j",
    approved_at: at,
    approval_ref: "approval-j",
    source_type: "user_correction",
  };
  // 並びは既存の教訓の読み出し（lessons/recall の ORDER BY approved_at ASC, id ASC）に合わせる。
  // 承認時刻をずらして、並びが承認の古い順で決まることを実測できるようにする。
  await insert(db, "memories_and_rules", {
    ...lesson,
    id: "lesson-j-project",
    scope_type: "project",
    scope_id: "p-j1",
    approved_at: "2026-12-21T00:00:00.000Z",
    title: "Jプロジェクト規則",
    content_md: "Jプロジェクト規則の本文",
  });
  await insert(db, "memories_and_rules", {
    ...lesson,
    id: "lesson-j-member",
    scope_type: "member",
    scope_id: "m-j2",
    approved_at: "2026-12-22T00:00:00.000Z",
    title: "J席の記憶",
    content_md: "J席の記憶の本文",
  });
  await insert(db, "memories_and_rules", {
    ...lesson,
    id: "lesson-j-other",
    scope_type: "project",
    scope_id: "p-j2",
    title: "J範囲外規則",
    content_md: "J範囲外規則の本文",
  });
  await insert(db, "memories_and_rules", {
    ...lesson,
    id: "lesson-j-draft",
    scope_type: "project",
    scope_id: "p-j1",
    status: "draft",
    is_active: 0,
    approved_by: null,
    approved_at: null,
    approval_ref: null,
    title: "J下書き規則",
    content_md: "J下書き規則の本文",
  });
}

function object(x: unknown): JsonObject {
  if (x === null || typeof x !== "object" || Array.isArray(x)) {
    throw new Error("expected a JSON object");
  }
  return x as JsonObject;
}

function rows(x: unknown): JsonObject[] {
  if (!Array.isArray(x)) throw new Error("expected a JSON array");
  return x.map(object);
}

let serial = 0;
async function callRaw(
  h: Harness,
  name: string,
  args: JsonObject,
  credential: string = secret,
): Promise<JsonObject> {
  const id = ++serial;
  const response = await h.dispatchFetch(PUBLIC_ORIGIN + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const rpc = object(JSON.parse(await response.text()));
  expect(rpc.jsonrpc).toBe("2.0");
  expect(rpc.id).toBe(id);
  expect(rpc).not.toHaveProperty("error");
  return object(rpc.result);
}

async function data(h: Harness, args: JsonObject): Promise<JsonObject> {
  const result = await callRaw(h, "read_job_context", args);
  const envelope = object(result.structuredContent);
  if (result.isError === true) {
    throw new Error("read_job_context: " + String(object(envelope.error).code));
  }
  expect(result.isError).toBe(false);
  expect(envelope).toMatchObject({
    principal: { member_id: "m-j1", qualification: "viewer" },
    observed_at: expect.any(String),
    snapshot: { snapshot_id: expect.any(String), objects: expect.any(Array) },
    next_cursor: null,
  });
  return object(envelope.data);
}

async function expectCode(
  h: Harness,
  args: JsonObject,
  code: string,
  credential: string = secret,
): Promise<void> {
  const result = await callRaw(h, "read_job_context", args, credential);
  expect(result.isError).toBe(true);
  const envelope = object(result.structuredContent);
  expect(object(envelope.error).code).toBe(code);
  expect(envelope).not.toHaveProperty("data");
}

async function toolNames(h: Harness, credential: string): Promise<string[]> {
  const id = ++serial;
  const response = await h.dispatchFetch(PUBLIC_ORIGIN + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + credential },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: {} }),
  });
  expect(response.status).toBe(200);
  const rpc = object(JSON.parse(await response.text()));
  return rows(object(rpc.result).tools)
    .map((tool) => String(tool.name))
    .sort();
}

describe("MCP 読み口 J：read_job_context", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
    await seed(harness.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  it(
    "正常系: ジョブの文脈を全項目返し、指紋は確定履歴の順序と一致する",
    async () => {
      const d = await data(harness, { job_id: "job-j1" });
      expect(d).toMatchObject({
        job_id: "job-j1",
        conversation_id: "conv-j1",
        member: {
          member_id: "m-j2",
          display_name: "Member J2",
          model: "model-j1",
          effort: "high",
          custom_prompt: "メンバー既定2\n\nプロジェクト追記",
        },
        origin_message: {
          message_id: "msg-j-conv-j1-5",
          author_name: "利用者J",
          body_md: "J質問3",
          created_at: at,
        },
        latest_confirmed_id: "msg-j-conv-j1-5",
        assembled_at: expect.any(String),
        project_reference_docs: [
          { document_id: "doc-j1-pinned", title: "J参照", body_md: "J参照本文" },
        ],
        // 承認の古い順（project → member）に1本へまとめる。範囲外・下書きは入らない。
        memory_rules_md: "Jプロジェクト規則の本文\n\nJ席の記憶の本文",
        size_status: "ok",
      });
      // 確定した利用者発言と AI 完了発言だけを確定順に返す（取消は入らない）。
      const history = rows(d.confirmed_history);
      expect(history.map((m) => [m.message_id, m.role, m.author_name, m.body_md])).toEqual([
        ["msg-j-conv-j1-1", "user", "利用者J", "J質問1"],
        ["msg-j-conv-j1-2", "ai_member", "Member J2", "J応答1"],
        ["msg-j-conv-j1-3", "user", "利用者J", "J質問2"],
        ["msg-j-conv-j1-5", "user", "利用者J", "J質問3"],
      ]);
      for (const m of history) expect(m.confirmed_at).toBe(at);
      // 指紋は確定履歴の message_id を順序どおり連結したものの SHA-256。
      const ids = history.map((m) => String(m.message_id));
      expect(d.history_fingerprint).toBe(sha(ids.join("")));
      expect(d.history_fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(d.history_fingerprint).not.toBe(sha([...ids].reverse().join("")));
      expect(typeof d.assembled_at).toBe("string");
      expect(Number.isNaN(Date.parse(String(d.assembled_at)))).toBe(false);
    },
    testTimeout,
  );

  it(
    "fingerprint_only は指紋と末尾の確定 ID だけを返す",
    async () => {
      const full = await data(harness, { job_id: "job-j1" });
      const only = await data(harness, { job_id: "job-j1", fingerprint_only: true });
      expect(Object.keys(only).sort()).toEqual([
        "assembled_at",
        "history_fingerprint",
        "job_id",
        "latest_confirmed_id",
      ]);
      expect(only).toMatchObject({
        job_id: "job-j1",
        history_fingerprint: full.history_fingerprint,
        latest_confirmed_id: full.latest_confirmed_id,
        assembled_at: expect.any(String),
      });
    },
    testTimeout,
  );

  it(
    "上限超過: 履歴を載せず reconstruction_unavailable だけを返し、指紋は返せる",
    async () => {
      const capped = await data(harness, { job_id: "job-j3" });
      expect(capped).toStrictEqual({ size_status: "reconstruction_unavailable" });

      // 上限超過でも fingerprint_only は指紋と末尾 ID を返す。
      const only = await data(harness, { job_id: "job-j3", fingerprint_only: true });
      expect(only).toMatchObject({
        job_id: "job-j3",
        latest_confirmed_id: "msg-j-conv-j3-4",
        history_fingerprint: sha(
          ["msg-j-conv-j3-1", "msg-j-conv-j3-2", "msg-j-conv-j3-3", "msg-j-conv-j3-4"].join(""),
        ),
      });
    },
    testTimeout,
  );

  it(
    "範囲外・不存在のジョブは not_found",
    async () => {
      await expectCode(harness, { job_id: "job-j2" }, "not_found");
      await expectCode(harness, { job_id: "job-j-missing" }, "not_found");
    },
    testTimeout,
  );

  it(
    "claim 前（queued）のジョブは範囲内でも not_found（通常形・fingerprint_only のどちらも）",
    async () => {
      // 同じ許可範囲（conv-j1 / p-j1）にあるが、まだ claim されていないジョブ。
      await expectCode(harness, { job_id: "job-j-queued" }, "not_found");
      await expectCode(harness, { job_id: "job-j-queued", fingerprint_only: true }, "not_found");
      // 対照: 同じ会話の claim 済み（running）ジョブは引き続き返る。
      const ok = await data(harness, { job_id: "job-j1" });
      expect(ok).toMatchObject({ job_id: "job-j1", size_status: "ok" });
    },
    testTimeout,
  );

  it(
    "終端（completed / failed）と状態不明のジョブは not_found",
    async () => {
      await expectCode(harness, { job_id: "job-j-completed" }, "not_found");
      await expectCode(harness, { job_id: "job-j-completed", fingerprint_only: true }, "not_found");
      await expectCode(harness, { job_id: "job-j-failed" }, "not_found");
      await expectCode(harness, { job_id: "job-j-failed", fingerprint_only: true }, "not_found");
      // 語彙に無い状態（状態を確認できない行）も同じ not_found。
      await expectCode(harness, { job_id: "job-j-unknown-status" }, "not_found");
      await expectCode(
        harness,
        { job_id: "job-j-unknown-status", fingerprint_only: true },
        "not_found",
      );
    },
    testTimeout,
  );

  it(
    "actor 資格からは read_job_context が not_found、一覧にも出さない",
    async () => {
      await expectCode(harness, { job_id: "job-j1" }, "not_found", actorSecret);
      expect(await toolNames(harness, actorSecret)).not.toContain("read_job_context");
      expect(await toolNames(harness, secret)).toContain("read_job_context");
    },
    testTimeout,
  );

  it(
    "引数の検証: 未知のプロパティと型不一致は validation_error",
    async () => {
      await expectCode(harness, { job_id: "job-j1", unknown_key: 1 }, "validation_error");
      await expectCode(harness, { job_id: "job-j1", fingerprint_only: "yes" }, "validation_error");
      await expectCode(harness, {}, "validation_error");
    },
    testTimeout,
  );

  it(
    "引数の検証: fingerprint_only の明示的な null と数値・オブジェクトは validation_error",
    async () => {
      // 明示的な null は「省略」ではなく型エラー。データも返さない。
      await expectCode(harness, { job_id: "job-j1", fingerprint_only: null }, "validation_error");
      await expectCode(harness, { job_id: "job-j1", fingerprint_only: 0 }, "validation_error");
      await expectCode(harness, { job_id: "job-j1", fingerprint_only: 1 }, "validation_error");
      await expectCode(harness, { job_id: "job-j1", fingerprint_only: {} }, "validation_error");
      // 省略は従来どおり既定（false）で通常応答になる。
      const full = await data(harness, { job_id: "job-j1" });
      expect(full).toMatchObject({ job_id: "job-j1", size_status: "ok" });
    },
    testTimeout,
  );
});
