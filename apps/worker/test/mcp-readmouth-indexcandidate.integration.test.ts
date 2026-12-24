/** 架空の隔離ハーネス。準備後の6ケースは読み取りのみで、実行順には依存しない。 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const secrets = { 1: "mcp-secret-i1", 2: "mcp-secret-i2" } as const;
const at = "2026-12-23T00:00:00.000Z";
const ts = { created_at: at, updated_at: at };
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
type Tool = "get_index" | "list_candidates";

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
    id: "msg-i" + area + "-" + seq,
    conversation_id: "conv-i" + area,
    project_id: "p-i" + area,
    server_seq: seq,
    turn_seq: turn,
    sender_type: sender,
    sender_member_id: sender === "user" ? null : "m-i2",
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
  const origin = "msg-i" + area + "-" + seq;
  await insert(db, "ai_jobs", {
    ...ts,
    id,
    message_id: origin,
    turn_group_id: origin,
    turn_seq: turn,
    project_id: "p-i" + area,
    conversation_id: "conv-i" + area,
    target_member_id: member,
    provider_id: "prov-i",
    effective_config_hash: "a1".repeat(32),
    job_type: "chat_reply",
    status,
    cancel_requested: cancel,
  });
}

async function seed(db: Db): Promise<void> {
  await insert(db, "ai_providers", {
    ...ts,
    id: "prov-i",
    provider_key: "fixture-i-provider",
    display_name: "Fixture I",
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
    id: "model-i1",
    provider_id: "prov-i",
    model_slug: "model-i1",
    display_name: "Model I",
    allowed_efforts_json: "[]",
    is_default: 1,
    is_enabled: 1,
    sort_order: 1,
  });
  for (const area of [1, 2] as const) {
    const member = "m-i" + area;
    const project = "p-i" + area;
    await insert(db, "ai_members", {
      ...ts,
      id: member,
      name: "Member I" + area,
      provider_id: "prov-i",
      is_archived: 0,
    });
    await insert(db, "projects", {
      ...ts,
      id: project,
      name: "Project I" + area,
      status: "active",
    });
    await insert(db, "project_members", {
      ...ts,
      id: "assignment-i" + area,
      member_id: member,
      project_id: project,
      is_active: 1,
    });
    await insert(db, "conversations", {
      ...ts,
      id: "conv-i" + area,
      scope_type: "project_stream",
      project_id: project,
      is_archived: 0,
      last_server_seq: area === 1 ? 8 : 1,
      last_turn_seq: area === 1 ? 4 : 1,
    });
    await insert(db, "mcp_connections", {
      ...ts,
      id: "conn-i" + area,
      display_name: "Fixture connection I" + area,
      member_id: member,
      qualification: "viewer",
      status: "active",
      include_main: 0,
      secret_hash_current: createHash("sha256").update(secrets[area], "utf8").digest("hex"),
    });
    await insert(db, "mcp_connection_project_grants", {
      ...ts,
      id: "grant-i" + area,
      connection_id: "conn-i" + area,
      project_id: project,
      is_active: 1,
      revoked_at: null,
    });
  }

  await addMessage(db, 1, 1, 1, "user", "accepted", "I質問1");
  await addMessage(db, 1, 2, 1, "ai_member", "completed", "I応答1");
  await addMessage(db, 1, 3, 2, "user", "accepted", "I質問2");
  await addMessage(db, 1, 4, 2, "ai_member", "cancelled", "I途中出力");
  await addMessage(db, 1, 5, 2, "ai_member", "failed", "I失敗発言");
  await addMessage(db, 1, 6, 2, "ai_member", "completed", "I応答2");
  await addMessage(db, 1, 7, 3, "user", "accepted", "I質問3");
  await addMessage(db, 1, 8, 4, "user", "accepted", "I質問4");
  await addMessage(db, 2, 1, 1, "user", "accepted", "I範囲外");
  await addJob(db, "job-i0", 1, 3, 2, "m-i2", "waiting_approval");
  await addJob(db, "job-i1", 1, 7, 3, "m-i1", "queued");
  await addJob(db, "job-i2", 1, 8, 4, "m-i1", "queued");
  await addJob(db, "job-i8", 1, 7, 3, "m-i1", "queued", 1);
  await addJob(db, "job-i7", 1, 7, 3, "m-i1", "completed");
  await addJob(db, "job-i9", 2, 1, 1, "m-i1", "queued");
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
async function call(h: Harness, viewer: 1 | 2, name: Tool, args: JsonObject): Promise<JsonObject> {
  const id = ++serial;
  const response = await h.dispatchFetch(PUBLIC_ORIGIN + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secrets[viewer] },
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

async function success(h: Harness, viewer: 1 | 2, name: Tool, args: JsonObject) {
  const r = await call(h, viewer, name, args);
  expect(r.isError).toBe(false);
  const env = object(r.structuredContent);
  expect(env.principal).toMatchObject({ member_id: "m-i" + viewer, qualification: "viewer" });
  return { data: object(env.data), next: env.next_cursor };
}

// Use the reference actually returned by the index, not a separately constructed project filter.
// Page size 1 forces traversal for the two positive cases. A missing cursor, loop,
// duplicate job, or overlong chain cannot masquerade as the expected two-job set.
async function compareList(h: Harness, summary: JsonObject, project?: string) {
  const expectedArgs = project === undefined ? {} : { project_id: project };
  expect(summary).toStrictEqual({
    count: 2,
    reference: { tool: "list_candidates", arguments: expectedArgs },
  });
  const ref = object(summary.reference);
  const args = object(ref.arguments);
  if (ref.tool !== "list_candidates") throw new Error("unexpected candidate reference");

  const seenCursors = new Set<string>();
  const all: JsonObject[] = [];
  let cursor: string | undefined;
  for (let n = 0; ; n++) {
    if (n >= 3) throw new Error("unexpected extra candidate page");
    const { data, next } = await success(h, 1, ref.tool, {
      ...args,
      limit: 1,
      ...(cursor === undefined ? {} : { cursor }),
    });
    const items = rows(data.items);
    expect(items).toHaveLength(1);
    all.push(...items);
    if (next === null) break;
    if (typeof next !== "string" || !next || seenCursors.has(next)) {
      throw new Error("missing or repeated next_cursor");
    }
    seenCursors.add(next);
    cursor = next;
  }

  expect(all).toHaveLength(2);
  expect(summary.count).toBe(all.length);
  expect(all.map((item) => item.job_id).sort()).toEqual(["job-i1", "job-i2"]);
  expect(all.find((item) => item.job_id === "job-i1")).toMatchObject({
    blocked_by_predecessor: true,
  });
}

describe("MCP 読み口 I：目次の候補件数と参照（§7.3）", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  it(
    "種別省略時は候補2件を数え、返却された参照から辿った全ページと一致する",
    async () => {
      const { data } = await success(h, 1, "get_index", {});
      await compareList(h, object(data.candidate));
      // Neither private job details nor the out-of-scope project belong in the index.
      for (const token of ["job-i1", "job-i2", "job-i8", "job-i7", "job-i9", "p-i2"]) {
        expect(JSON.stringify(data)).not.toContain(token);
      }
    },
    testTimeout,
  );

  it(
    "candidate だけを指定すると件数と参照だけを返し、個別項目は出さない",
    async () => {
      const { data } = await success(h, 1, "get_index", { object_types: ["candidate"] });
      expect(data.candidate).toStrictEqual({
        count: 2,
        reference: { tool: "list_candidates", arguments: {} },
      });
      expect(data.items).toStrictEqual([]);
    },
    testTimeout,
  );

  it(
    "candidate を除いた種別指定ではプロパティ自体を返さない",
    async () => {
      const { data } = await success(h, 1, "get_index", {
        object_types: ["project", "conversation"],
      });
      expect(data).not.toHaveProperty("candidate");
    },
    testTimeout,
  );

  it(
    "プロジェクト指定時は参照も同じプロジェクトを含み、一覧の集合と一致する",
    async () => {
      const { data } = await success(h, 1, "get_index", { project_id: "p-i1" });
      await compareList(h, object(data.candidate), "p-i1");
    },
    testTimeout,
  );

  it(
    "範囲外プロジェクトは不存在と同じ not_found で、件数・参照を返さない",
    async () => {
      for (const project_id of ["p-i2", "p-i-missing"]) {
        const r = await call(h, 1, "get_index", { project_id });
        expect(r.isError).toBe(true);
        const failure = object(r.structuredContent);
        expect(object(failure.error).code).toBe("not_found");
        expect(failure).not.toHaveProperty("data");
        expect(failure).not.toHaveProperty("candidate");
        expect(JSON.stringify(r)).not.toContain("job-i9");
      }
    },
    testTimeout,
  );

  it(
    "別の viewer では候補あり・なしを混同せず、ゼロ件と参照を明示する",
    async () => {
      const { data } = await success(h, 2, "get_index", {});
      expect(data.candidate).toStrictEqual({
        count: 0,
        reference: { tool: "list_candidates", arguments: {} },
      });
      const list = await success(h, 2, "list_candidates", {});
      expect(list.data.items).toStrictEqual([]);
      expect(list.next).toBeNull();
    },
    testTimeout,
  );
});
