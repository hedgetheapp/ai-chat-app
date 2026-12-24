/**
 * RM-12 / RM-17。createHarness の使い捨て APP_DB 内の架空 fixture のみ。
 * claim は条件付き UPDATE による模擬。Runner サービスには接続しない。
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const secret = "mcp-secret-f1";
const t0 = "2026-12-23T00:00:00.000Z";
const t1 = "2026-12-23T00:00:01.000Z";
const t2 = "2026-12-23T00:00:02.000Z";
const t3 = "2026-12-23T00:00:03.000Z";
const t4 = "2026-12-23T00:00:04.000Z";
const expiry = "2099-12-23T00:01:00.000Z";
const trigger = "msg-f3";
const transcript = ["F質問1", "F応答1", "F質問2"] as const;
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

async function addJob(db: Db, id: string): Promise<void> {
  await insert(db, "ai_jobs", {
    id,
    message_id: trigger,
    conversation_id: "conv-f1",
    project_id: "p-f1",
    turn_group_id: trigger,
    turn_seq: 2,
    target_member_id: "m-f1",
    provider_id: "prov-f",
    effective_config_hash: "f1".repeat(32),
    job_type: "chat_reply",
    status: "queued",
    cancel_requested: 0,
    attempt_generation: 0,
    lease_token: null,
    lease_expires_at: null,
    created_at: t3,
    updated_at: t3,
  });
}

async function seed(db: Db): Promise<void> {
  const ts = { created_at: t0, updated_at: t0 };
  await insert(db, "ai_providers", {
    ...ts,
    id: "prov-f",
    provider_key: "fixture-f",
    display_name: "Fixture F",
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
    id: "model-f1",
    provider_id: "prov-f",
    model_slug: "model-f1",
    display_name: "Model F1",
    allowed_efforts_json: "[]",
    is_default: 1,
    is_enabled: 1,
    sort_order: 1,
  });
  await insert(db, "ai_members", {
    ...ts,
    id: "m-f1",
    name: "Member F",
    provider_id: "prov-f",
    is_archived: 0,
  });
  await insert(db, "projects", { ...ts, id: "p-f1", name: "Project F", status: "active" });
  await insert(db, "project_members", {
    ...ts,
    id: "membership-f1",
    project_id: "p-f1",
    member_id: "m-f1",
    is_active: 1,
  });
  await insert(db, "mcp_connections", {
    ...ts,
    id: "conn-f1",
    display_name: "Connection F",
    member_id: "m-f1",
    status: "active",
    qualification: "viewer",
    include_main: 0,
    secret_hash_current: createHash("sha256").update(secret, "utf8").digest("hex"),
  });
  await insert(db, "mcp_connection_project_grants", {
    ...ts,
    id: "grant-f1",
    connection_id: "conn-f1",
    project_id: "p-f1",
    is_active: 1,
    revoked_at: null,
  });
  await insert(db, "conversations", {
    ...ts,
    id: "conv-f1",
    project_id: "p-f1",
    scope_type: "project_stream",
    last_server_seq: 3,
    last_turn_seq: 2,
    updated_at: t3,
    last_message_at: t3,
  });
  for (const [id, seq, turn, sender, member, status, content, time] of [
    ["msg-f1", 1, 1, "user", null, "accepted", transcript[0], t1],
    ["msg-f2", 2, 1, "ai_member", "m-f1", "completed", transcript[1], t2],
    [trigger, 3, 2, "user", null, "accepted", transcript[2], t3],
  ] as const) {
    await insert(db, "messages", {
      id,
      conversation_id: "conv-f1",
      project_id: "p-f1",
      server_seq: seq,
      turn_seq: turn,
      sender_type: sender,
      sender_member_id: member,
      delivery_status: status,
      content_md: content,
      created_at: time,
      updated_at: time,
    });
  }
  for (const id of ["job-f1", "job-f2", "job-f3"]) await addJob(db, id);
}

function object(x: unknown): Record<string, unknown> {
  if (x === null || typeof x !== "object" || Array.isArray(x))
    throw new Error("expected a JSON object");
  return x as Record<string, unknown>;
}
type Json = Record<string, unknown>;
function objects(value: unknown): Json[] {
  if (!Array.isArray(value)) throw new Error("expected array");
  return value.map(object);
}

let serial = 0;
async function call(h: Harness, name: "list_candidates" | "read_context", args: Json) {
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
  const rpc = object(await response.json());
  expect(rpc).toMatchObject({ jsonrpc: "2.0", id });
  expect(rpc).not.toHaveProperty("error");
  return { rpc, result: object(rpc.result) };
}

function data(result: Json): Json {
  expect(result.isError).toBe(false);
  const body = object(result.structuredContent);
  expect(body).toMatchObject({
    principal: { member_id: "m-f1", qualification: "viewer" },
    observed_at: expect.any(String),
    snapshot: { snapshot_id: expect.any(String), objects: expect.any(Array) },
    next_cursor: null,
  });
  return object(body.data);
}

async function items(h: Harness): Promise<Json[]> {
  const body = data((await call(h, "list_candidates", { project_id: "p-f1", limit: 50 })).result);
  expect(body.source).toBe("operational");
  return objects(body.items);
}

function readable(result: Json, id: string) {
  const body = data(result);
  expect(body).toMatchObject({
    kind: "candidate",
    source: "app_db_canonical",
    job_id: id,
    conversation_id: "conv-f1",
    through_server_seq: 3,
  });
  const rows = objects(body.messages);
  expect(rows.map((row) => row.content_md)).toStrictEqual([...transcript]);
  expect(rows.map((row) => row.id)).toStrictEqual(["msg-f1", "msg-f2", trigger]);
}

async function validRef(h: Harness, id: string): Promise<Json> {
  const matches = (await items(h)).filter((item) => item.job_id === id);
  expect(matches).toHaveLength(1);
  const item = matches[0];
  if (!item) throw new Error("missing candidate " + id);
  const ref = object(item.context_ref);
  expect(ref).toMatchObject({
    kind: "candidate",
    job_id: id,
    conversation_id: "conv-f1",
    trigger_message_id: trigger,
    through_server_seq: 3,
    history_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  readable((await call(h, "read_context", { subject: ref })).result, id);
  return ref; // 改変・再生成せず、失効後にもこの参照を使う。
}

type Reply = Awaited<ReturnType<typeof call>>;
function unavailable({ rpc, result }: Reply) {
  expect(result.isError).toBe(true);
  const failure = { error: { code: "candidate_no_longer_available", message: expect.any(String) } };
  expect(result.structuredContent).toStrictEqual(failure);
  const blocks = objects(result.content);
  expect(blocks).toHaveLength(1);
  for (const block of blocks) {
    expect(block.type).toBe("text");
    if (typeof block.text !== "string") throw new Error("expected MCP error text");
    expect(JSON.parse(block.text)).toStrictEqual(failure);
  }
  // structuredContent のみでなく、text やエラーメッセージへの fixture 本文混入も拒否。
  for (const marker of transcript) expect(JSON.stringify(rpc)).not.toContain(marker);
}

async function deniedAndAbsent(h: Harness, id: string, ref: Json) {
  unavailable(await call(h, "read_context", { subject: ref }));
  expect((await items(h)).map((item) => item.job_id)).not.toContain(id);
}

async function readJob(db: Db, id: string): Promise<Json> {
  const row = await db.prepare("SELECT * FROM ai_jobs WHERE id = ?").bind(id).first<Json>();
  if (row === null) throw new Error("missing fixture job " + id);
  return row;
}

// 対象行の現状態が変わっていれば 0 件となる。無条件 UPDATE で成功を装わない。
async function claim(db: Db, id: string, lease: string) {
  const write = await db
    .prepare(
      "UPDATE ai_jobs SET status='running', lease_token=?, lease_expires_at=?, " +
        "attempt_generation=attempt_generation+1, updated_at=? WHERE id=? AND status='queued' " +
        "AND cancel_requested=0 AND attempt_generation=0 AND lease_token IS NULL",
    )
    .bind(lease, expiry, t4, id)
    .run();
  expect(write.meta.changes).toBe(1);
  expect(await readJob(db, id)).toMatchObject({
    status: "running",
    lease_token: lease,
    lease_expires_at: expiry,
    attempt_generation: 1,
    cancel_requested: 0,
    updated_at: t4,
  });
}

describe("MCP 読み口 F：候補失効と読み取りの無変更性", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  // 各試験は専用の候補だけを更新し、他の試験の更新順を前提にしない。
  it(
    "RM-12: claim 後、以前の参照から本文が返らず候補一覧にも残らない",
    async () => {
      const id = "job-f1";
      const ref = await validRef(h, id);
      await claim(h.appDb, id, "LEASE-F1-SECRET");
      await deniedAndAbsent(h, id, ref);
    },
    testTimeout,
  );

  it(
    "RM-12: 取消要求後、以前の参照から本文が返らない",
    async () => {
      const id = "job-f2";
      const ref = await validRef(h, id);
      const update = await h.appDb
        .prepare(
          "UPDATE ai_jobs SET cancel_requested=1, updated_at=? WHERE id=? AND status='queued' AND cancel_requested=0",
        )
        .bind(t4, id)
        .run();
      expect(update.meta.changes).toBe(1);
      expect(await readJob(h.appDb, id)).toMatchObject({ status: "queued", cancel_requested: 1 });
      await deniedAndAbsent(h, id, ref);
    },
    testTimeout,
  );

  it(
    "RM-12: 終端化後、以前の参照から本文が返らない",
    async () => {
      const id = "job-f3";
      const ref = await validRef(h, id);
      const update = await h.appDb
        .prepare(
          "UPDATE ai_jobs SET status='completed', updated_at=? WHERE id=? AND status='queued'",
        )
        .bind(t4, id)
        .run();
      expect(update.meta.changes).toBe(1);
      expect(await readJob(h.appDb, id)).toMatchObject({ status: "completed" });
      await deniedAndAbsent(h, id, ref);
    },
    testTimeout,
  );

  it(
    "RM-17: 読み口は全列を不変に保ち、競合しても模擬 claim が1件だけ成立する",
    async () => {
      const id = "job-f4";
      await addJob(h.appDb, id);
      const before = await readJob(h.appDb, id);
      expect(before).toMatchObject({
        status: "queued",
        lease_token: null,
        attempt_generation: 0,
        cancel_requested: 0,
        updated_at: t3,
      });
      const ref = await validRef(h, id); // list_candidates と read_context の成功を含む
      expect(await readJob(h.appDb, id)).toStrictEqual(before);
      // 同時に投入する。D1 がどちらを先に処理してもよく、時間差を合格条件にしない。
      const [raced] = await Promise.all([
        call(h, "read_context", { subject: ref }),
        claim(h.appDb, id, "LEASE-F4-SECRET"),
      ]);
      if (raced.result.isError === true) unavailable(raced);
      else readable(raced.result, id);
      const after = await readJob(h.appDb, id);
      expect(after).toStrictEqual({
        ...before,
        status: "running",
        lease_token: "LEASE-F4-SECRET",
        lease_expires_at: expiry,
        attempt_generation: 1,
        updated_at: t4,
      });
      await deniedAndAbsent(h, id, ref);
      expect(await readJob(h.appDb, id)).toStrictEqual(after);
    },
    testTimeout,
  );
});
