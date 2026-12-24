/**
 * 読み口 D：隔離ハーネスの架空データだけを使う。APP_DB の変更は試験側の準備のみ。
 * 候補の参照は再生成しない。後着発言・running の挿入は下の通常 it 順に行う。
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const secret = "mcp-secret-d1";
const at = "2026-12-23T00:00:00.000Z";
const ts = { created_at: at, updated_at: at };
const documentBody = "D正本1行目\nD正本2行目\nD正本3行目";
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

type ChatStatus = "accepted" | "completed" | "cancelled" | "failed";
type JobStatus = "queued" | "running" | "waiting_approval" | "completed";
type JsonObject = Record<string, unknown>;
type Tool = "list_candidates" | "read_context";

async function addMessage(
  db: Db,
  area: 1 | 2,
  seq: number,
  turn: number,
  sender: "user" | "ai_member",
  delivery: ChatStatus,
  body: string,
): Promise<void> {
  await insert(db, "messages", {
    ...ts,
    id: "msg-d" + area + "-" + seq,
    conversation_id: "conv-d" + area,
    project_id: "p-d" + area,
    server_seq: seq,
    turn_seq: turn,
    sender_type: sender,
    sender_member_id: sender === "user" ? null : "m-d2",
    delivery_status: delivery,
    content_md: body,
  });
}

async function addJob(
  db: Db,
  id: string,
  area: 1 | 2,
  seq: number,
  turn: number,
  member: string,
  status: JobStatus,
  cancel: 0 | 1 = 0,
): Promise<void> {
  const origin = "msg-d" + area + "-" + seq;
  await insert(db, "ai_jobs", {
    ...ts,
    id,
    message_id: origin,
    turn_group_id: origin,
    turn_seq: turn,
    project_id: "p-d" + area,
    conversation_id: "conv-d" + area,
    target_member_id: member,
    provider_id: "prov-d",
    effective_config_hash: "d1".repeat(32),
    job_type: "chat_reply",
    status,
    cancel_requested: cancel,
  });
}

async function seed(db: Db): Promise<void> {
  await insert(db, "ai_providers", {
    ...ts,
    id: "prov-d",
    provider_key: "fixture-d-provider",
    display_name: "Fixture D",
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
  await insert(db, "ai_provider_models", {
    id: "model-d1",
    provider_id: "prov-d",
    model_slug: "model-d1",
    display_name: "Model D",
    allowed_efforts_json: "[]",
    is_default: 1,
    is_enabled: 1,
    sort_order: 1,
  });
  for (const area of [1, 2] as const) {
    const member = "m-d" + area;
    const project = "p-d" + area;
    await insert(db, "ai_members", {
      ...ts,
      id: member,
      name: "Member D" + area,
      provider_id: "prov-d",
      is_archived: 0,
    });
    await insert(db, "projects", {
      ...ts,
      id: project,
      name: "Project D" + area,
      status: "active",
    });
    await insert(db, "project_members", {
      ...ts,
      id: "assignment-d" + area,
      member_id: member,
      project_id: project,
      is_active: 1,
    });
    await insert(db, "conversations", {
      ...ts,
      id: "conv-d" + area,
      scope_type: "project_stream",
      project_id: project,
      is_archived: 0,
      last_server_seq: area === 1 ? 8 : 1,
      last_turn_seq: area === 1 ? 4 : 1,
    });
  }
  await insert(db, "mcp_connections", {
    ...ts,
    id: "conn-d1",
    display_name: "Connection D",
    member_id: "m-d1",
    qualification: "viewer",
    status: "active",
    include_main: 0,
    secret_hash_current: createHash("sha256").update(secret, "utf8").digest("hex"),
  });
  await insert(db, "mcp_connection_project_grants", {
    ...ts,
    id: "grant-d1",
    connection_id: "conn-d1",
    project_id: "p-d1",
    is_active: 1,
    revoked_at: null,
  });

  await addMessage(db, 1, 1, 1, "user", "accepted", "D質問1");
  await addMessage(db, 1, 2, 1, "ai_member", "completed", "D応答1");
  await addMessage(db, 1, 3, 2, "user", "accepted", "D質問2");
  await addMessage(db, 1, 4, 2, "ai_member", "cancelled", "D途中出力");
  await addMessage(db, 1, 5, 2, "ai_member", "failed", "D失敗発言");
  await addMessage(db, 1, 6, 2, "ai_member", "completed", "D応答2");
  await addMessage(db, 1, 7, 3, "user", "accepted", "D質問3");
  await addMessage(db, 1, 8, 4, "user", "accepted", "D質問4");
  await addMessage(db, 2, 1, 1, "user", "accepted", "D範囲外");
  await addJob(db, "job-d0", 1, 3, 2, "m-d2", "waiting_approval");
  await addJob(db, "job-d1", 1, 7, 3, "m-d1", "queued");
  await addJob(db, "job-d2", 1, 8, 4, "m-d1", "queued");
  await addJob(db, "job-d8", 1, 7, 3, "m-d1", "queued", 1);
  await addJob(db, "job-d7", 1, 7, 3, "m-d1", "completed");
  await addJob(db, "job-d9", 2, 1, 1, "m-d1", "queued");
  await insert(db, "documents", {
    ...ts,
    id: "doc-d1",
    project_id: "p-d1",
    doc_status: "canonical",
    author_type: "user",
    revision: 1,
    title: "D正本",
    content_md: documentBody,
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
async function call(h: Harness, name: Tool, args: JsonObject): Promise<JsonObject> {
  const id = ++serial;
  const response = await h.dispatchFetch(PUBLIC_ORIGIN + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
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

async function data(h: Harness, name: Tool, args: JsonObject): Promise<JsonObject> {
  const result = await call(h, name, args);
  const envelope = object(result.structuredContent);
  if (result.isError === true) throw new Error(name + ": " + String(object(envelope.error).code));
  expect(result.isError).toBe(false);
  expect(envelope).toMatchObject({
    principal: { member_id: "m-d1", qualification: "viewer" },
    observed_at: expect.any(String),
    snapshot: { snapshot_id: expect.any(String), objects: expect.any(Array) },
    next_cursor: null, // この小さい fixture は1ページに収まる
  });
  return object(envelope.data);
}

async function candidates(h: Harness): Promise<JsonObject[]> {
  const list = await data(h, "list_candidates", {});
  expect(list.source).toBe("operational");
  return rows(list.items);
}

function select(items: JsonObject[], id: string): JsonObject {
  const item = items.find((row) => row.job_id === id);
  if (!item) throw new Error("missing candidate: " + id);
  return item;
}

describe("MCP 読み口 D：候補・確定履歴・正本文書", () => {
  let harness: Harness;
  let original: { ref: JsonObject; messages: JsonObject[]; fingerprint: string } | undefined;

  beforeAll(async () => {
    harness = await createHarness();
    await seed(harness.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  // 通常 it の先頭で採取した本来の参照を保持。絞り込みで単独実行しても、変更前に採取する。
  async function initial() {
    if (original) return original;
    const items = await candidates(harness);
    expect(items.map((j) => j.job_id)).toEqual(["job-d1", "job-d2"]);
    const ref = object(select(items, "job-d1").context_ref);
    expect(ref).toMatchObject({
      kind: "candidate",
      job_id: "job-d1",
      conversation_id: "conv-d1",
      trigger_message_id: "msg-d1-7",
      through_server_seq: 7,
    });
    const fingerprint = ref.history_fingerprint;
    if (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/i.test(fingerprint)) {
      throw new Error("missing or malformed candidate history fingerprint");
    }
    const first = await data(harness, "read_context", { subject: ref });
    expect(first).toMatchObject({
      kind: "candidate",
      source: "app_db_canonical",
      job_id: "job-d1",
      conversation_id: "conv-d1",
      through_server_seq: 7,
      history_fingerprint: fingerprint,
    });
    original = { ref, messages: rows(first.messages), fingerprint };
    return original;
  }

  it(
    "RM-02: 自分宛てかつ範囲内の未取消queuedだけを返し、起点まで読める",
    async () => {
      const { messages } = await initial();
      expect(messages.map((m) => m.server_seq)).toEqual([1, 2, 3, 6, 7]);
    },
    testTimeout,
  );

  it(
    "RM-02: 指定した revision の正本文書3行を欠落なく読める",
    async () => {
      const d = await data(harness, "read_context", {
        subject: { kind: "document", document_id: "doc-d1", expected_revision: 1 },
        part: { start_line: 1, line_limit: 3 },
      });
      expect(d).toMatchObject({
        id: "doc-d1",
        source: "app_db_canonical",
        revision: 1,
        total_lines: 3,
        start_line: 1,
        line_count: 3,
        next_start_line: null,
        content_md: documentBody,
      });
    },
    testTimeout,
  );

  it(
    "RM-07: 確定した利用者発言とAI完了発言だけをturn/seq順に返す",
    async () => {
      const { messages } = await initial();
      expect(
        messages.map((m) => [m.id, m.turn_seq, m.server_seq, m.sender_type, m.content_md]),
      ).toEqual([
        ["msg-d1-1", 1, 1, "user", "D質問1"],
        ["msg-d1-2", 1, 2, "ai_member", "D応答1"],
        ["msg-d1-3", 2, 3, "user", "D質問2"],
        ["msg-d1-6", 2, 6, "ai_member", "D応答2"],
        ["msg-d1-7", 3, 7, "user", "D質問3"],
      ]);
    },
    testTimeout,
  );

  it(
    "先行ターンの未終端と同一メンバー実行中を独立に表示する",
    async () => {
      const before = select(await candidates(harness), "job-d1");
      expect(before).toMatchObject({ blocked_by_predecessor: true, blocked_by_same_member: false });
      await addJob(harness.appDb, "job-dr", 1, 7, 3, "m-d1", "running");
      const items = await candidates(harness);
      expect(items.map((j) => j.job_id)).toEqual(["job-d1", "job-d2"]);
      expect(select(items, "job-d1")).toMatchObject({
        blocked_by_predecessor: true,
        blocked_by_same_member: true,
      });
    },
    testTimeout,
  );

  it(
    "RM-08: 起点後の発言が保存されても同じ参照は同じ版・同じ全履歴を返す",
    async () => {
      const first = await initial();
      await addMessage(harness.appDb, 1, 9, 4, "ai_member", "completed", "D応答4");
      const updated = await harness.appDb
        .prepare(
          "UPDATE conversations SET last_server_seq = 9 WHERE id = ? AND last_server_seq = 8",
        )
        .bind("conv-d1")
        .run();
      expect(updated.meta.changes).toBe(1);
      const next = await data(harness, "read_context", { subject: first.ref });
      expect(next.through_server_seq).toBe(7);
      expect(next.history_fingerprint).toBe(first.fingerprint);
      expect(next.messages).toStrictEqual(first.messages);
      expect(rows(next.messages).map((m) => m.server_seq)).toEqual([1, 2, 3, 6, 7]);
    },
    testTimeout,
  );

  it(
    "RM-09: 候補を取り直さず2回読み、本文と履歴指紋が一致する",
    async () => {
      const first = await initial();
      const a = await data(harness, "read_context", { subject: first.ref });
      const b = await data(harness, "read_context", { subject: first.ref });
      const pairs = (ms: unknown) => rows(ms).map((m) => [m.id, m.content_md]);
      expect(pairs(a.messages)).toStrictEqual(pairs(first.messages));
      expect(pairs(b.messages)).toStrictEqual(pairs(a.messages));
      expect(a.history_fingerprint).toBe(first.fingerprint);
      expect(b.history_fingerprint).toBe(a.history_fingerprint);
    },
    testTimeout,
  );

  it(
    "範囲外プロジェクトを明示しても範囲は広がらず、本文は返らない",
    async () => {
      const failed = await call(harness, "list_candidates", { project_id: "p-d2" });
      expect(failed.isError).toBe(true);
      const body = object(failed.structuredContent);
      expect(object(body.error).code).toBe("not_found");
      expect(body).not.toHaveProperty("data");
      expect(JSON.stringify(failed)).not.toContain("D範囲外");
    },
    testTimeout,
  );
});
