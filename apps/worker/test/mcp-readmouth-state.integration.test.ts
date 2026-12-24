/**
 * 基礎表のシード値は同梱の 0001 を正本とする。
 * 移行後の隔離 DB では insert が列を照合し、未知の必須列はエラーにする。
 * 実サービスには接続しない。以下の識別子・Bearer・lease はすべて架空。
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const secret = "mcp-secret-c1";
const secretHash = createHash("sha256").update(secret, "utf8").digest("hex");
const lease = "LEASE-TOKEN-C1-SECRET";
const t0 = "2026-12-23T00:00:00.000Z";
const t1 = "2026-12-23T00:00:01.000Z";
const t2 = "2026-12-23T00:00:02.000Z";
const t3 = "2026-12-23T00:00:03.000Z";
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

async function seed(db: Db): Promise<void> {
  const ts = { created_at: t0, updated_at: t0 };
  const origin = "msg-c-user";
  const provider = "prov-c";
  await insert(
    db,
    "ai_providers",
    {
      ...ts,
      id: provider,
      provider_key: "fixture-c-provider",
      adapter_type: "gemini_agy",
      display_name: "Fixture C",
      is_enabled: 1,
      supports_model_selection: 0,
      supports_effort_selection: 0,
      supports_custom_prompt: 0,
    },
    { name: "Fixture C", slug: "fixture-c", sort_order: 1 },
  );
  await insert(
    db,
    "ai_provider_models",
    {
      id: "model-c1",
      provider_id: provider,
      model_slug: "model-c1",
      display_name: "Model C",
      allowed_efforts_json: "[]",
      is_default: 1,
      is_enabled: 1,
      sort_order: 1,
    },
    { ...ts, model_name: "Model C" },
  );
  await insert(
    db,
    "ai_members",
    {
      ...ts,
      id: "m-c1",
      name: "Member C",
      provider_id: provider,
      is_archived: 0,
      default_model: "model-c1",
    },
    { slug: "member-c1", sort_order: 1 },
  );
  await insert(
    db,
    "projects",
    {
      id: "p-c1",
      name: "Project C",
      status: "active",
      created_at: t0,
      updated_at: t1,
      description: "Fixture C",
      sort_order: 1,
    },
    { slug: "project-c1" },
  );
  await insert(db, "project_members", {
    ...ts,
    id: "assignment-c1",
    project_id: "p-c1",
    member_id: "m-c1",
    is_active: 1,
    sort_order: 1,
  });
  await insert(db, "mcp_connections", {
    ...ts,
    id: "conn-c1",
    display_name: "Connection C",
    member_id: "m-c1",
    qualification: "viewer",
    status: "active",
    include_main: 0,
    secret_hash_current: secretHash,
  });
  await insert(db, "mcp_connection_project_grants", {
    ...ts,
    id: "grant-c1",
    connection_id: "conn-c1",
    project_id: "p-c1",
    is_active: 1,
    revoked_at: null,
  });
  await insert(db, "conversations", {
    id: "conv-c1",
    project_id: "p-c1",
    scope_type: "project_stream",
    last_server_seq: 2,
    last_turn_seq: 1,
    created_at: t0,
    updated_at: t2,
    title: "Conversation C",
    last_message_at: t2,
  });
  for (const [id, sender, member, delivery, seq, time] of [
    [origin, "user", null, "accepted", 1, t1],
    ["msg-c-ai", "ai_member", "m-c1", "completed", 2, t2],
  ] as const) {
    await insert(
      db,
      "messages",
      {
        id,
        conversation_id: "conv-c1",
        project_id: "p-c1",
        sender_type: sender,
        sender_member_id: member,
        delivery_status: delivery,
        server_seq: seq,
        turn_seq: 1,
        content_md: "fixture " + id,
        created_at: time,
        updated_at: time,
      },
      { client_message_id: "client-" + id },
    );
  }
  // 0001: 起点参照とターングループは、上で作成した同じユーザー投稿を指す。
  await insert(db, "ai_jobs", {
    id: "job-c1",
    message_id: origin,
    turn_group_id: origin,
    turn_seq: 1,
    project_id: "p-c1",
    conversation_id: "conv-c1",
    target_member_id: "m-c1",
    provider_id: provider,
    effective_config_hash: "c1".repeat(32),
    job_type: "chat_reply",
    status: "queued",
    lease_token: lease,
    attempt_generation: 0,
    cancel_requested: 0,
    created_at: t2,
    updated_at: t3,
  });
}

const tables = [
  "conversations",
  "messages",
  "documents",
  "tasks",
  "ai_jobs",
  "operations",
  "audit_logs",
  "mcp_connections",
  "mcp_connection_project_grants",
] as const;

async function one<T>(db: Db, sql: string, ...values: Value[]): Promise<T> {
  const stmt = db.prepare(sql);
  const row = await (values.length ? stmt.bind(...values) : stmt).first<T>();
  if (row === null) throw new Error("fixture: expected one row: " + sql);
  return row;
}
async function count(db: Db, table: (typeof tables)[number]): Promise<number> {
  return (await one<{ n: number }>(db, "SELECT COUNT(*) AS n FROM " + ident(table))).n;
}
async function auditCounts(db: Db) {
  return { operations: await count(db, "operations"), audit_logs: await count(db, "audit_logs") };
}
async function measure(db: Db) {
  const counts: Record<string, number> = {};
  for (const table of tables) counts[table] = await count(db, table);
  return {
    counts,
    maxSeq: await one(db, "SELECT MAX(server_seq) AS value FROM messages"),
    maxGeneration: await one(db, "SELECT MAX(attempt_generation) AS value FROM ai_jobs"),
    conversation: await one(
      db,
      "SELECT last_server_seq, last_turn_seq FROM conversations WHERE id = ?",
      "conv-c1",
    ),
    project: await one(db, "SELECT status, updated_at FROM projects WHERE id = ?", "p-c1"),
    job: await one(
      db,
      "SELECT status, lease_token, attempt_generation, updated_at FROM ai_jobs WHERE id = ?",
      "job-c1",
    ),
  };
}

function object(x: unknown): Record<string, unknown> {
  if (x === null || typeof x !== "object" || Array.isArray(x))
    throw new Error("expected a JSON object");
  return x as Record<string, unknown>;
}
let serial = 0;
async function read(h: Harness, kind: "index" | "list"): Promise<string> {
  const id = ++serial;
  const payload =
    kind === "index"
      ? {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "get_index", arguments: { project_id: "p-c1" } },
        }
      : { jsonrpc: "2.0", id, method: "tools/list", params: {} };
  const response = await h.dispatchFetch(PUBLIC_ORIGIN + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
    body: JSON.stringify(payload),
  });
  expect(response.status).toBe(200);
  const raw = await response.text();
  const rpc = object(JSON.parse(raw));
  expect(rpc.jsonrpc).toBe("2.0");
  expect(rpc.id).toBe(id);
  expect(rpc).not.toHaveProperty("error");
  const result = object(rpc.result);
  if (kind === "list") {
    expect(result.tools).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "get_index" })]),
    );
  } else {
    const body = object(result.structuredContent);
    if (result.isError === true) throw new Error("get_index: " + String(object(body.error).code));
    expect(result.isError).toBe(false);
    expect(body).toMatchObject({
      principal: { member_id: "m-c1", qualification: "viewer" },
      observed_at: expect.any(String),
      snapshot: { snapshot_id: expect.any(String), objects: expect.any(Array) },
      data: {
        scope: {
          include_main: false,
          projects: expect.arrayContaining([expect.objectContaining({ id: "p-c1" })]),
        },
        items: expect.arrayContaining([
          expect.objectContaining({ type: "project", id: "p-c1" }),
          expect.objectContaining({ type: "conversation", id: "conv-c1" }),
          expect.objectContaining({ type: "member_settings", member_id: "m-c1" }),
        ]),
      },
      next_cursor: null,
    });
  }
  return raw;
}

async function repeatReads(h: Harness) {
  for (let i = 0; i < 10; i++) {
    await read(h, "index");
    await read(h, "list");
  }
}

describe("MCP 読み口・無変更と秘密非混入（段1+2）", () => {
  let harness: Harness;
  beforeAll(async () => {
    harness = await createHarness();
    await seed(harness.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  it(
    "RM-13: 成功した各10回の読み取りで測定対象を変更しない",
    async () => {
      const before = await measure(harness.appDb);
      expect(before.job).toMatchObject({ status: "queued", lease_token: lease, updated_at: t3 });
      expect(before.project).toMatchObject({ status: "active", updated_at: t1 });
      expect(before.conversation).toMatchObject({ last_server_seq: 2, last_turn_seq: 1 });
      await repeatReads(harness);
      expect(await measure(harness.appDb)).toStrictEqual(before);
    },
    testTimeout,
  );
  it(
    "RM-14: 同じ読み取りを独立に実施して操作・監査行を増やさない",
    async () => {
      const before = await auditCounts(harness.appDb);
      await repeatReads(harness);
      expect(await auditCounts(harness.appDb)).toStrictEqual(before);
    },
    testTimeout,
  );
  it(
    "RM-20: 成功した両応答のJSON全体に架空秘密・照合ハッシュ・接続IDを出さない",
    async () => {
      for (const kind of ["index", "list"] as const) {
        const raw = await read(harness, kind);
        // 元の応答と正規化した値の両方。text/structuredContent、トップ階層も含む。
        const normalized = JSON.stringify(JSON.parse(raw));
        for (const marker of [secret, secretHash, lease, "conn-c1"]) {
          expect(raw).not.toContain(marker);
          expect(normalized).not.toContain(marker);
        }
      }
    },
    testTimeout,
  );
});
