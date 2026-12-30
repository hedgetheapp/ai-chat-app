import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const secret = "mcp-secret-j1";
const actorSecret = "mcp-actor-secret-j1";
const at = "2026-12-23T00:00:00.000Z";
const ts = { created_at: at, updated_at: at };
const hookTimeout = 120_000;
const body = " BIZ5信号\r\n未整形🙂 ";
const tool = "read_job_signal_state";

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
    target_member_id: "m-j1",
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

  await addMessage(db, "conv-j1", "p-j1", 5, 3, "user", "accepted", body);
  await addMessage(db, "conv-j1", "p-j1", 6, 4, "ai_member", "completed", "reply");
  await addMessage(db, "conv-j1", "p-j1", 7, 5, "ai_member", "cancelled", "ineligible");
  await addMessage(db, "conv-j2", "p-j2", 1, 1, "user", "accepted", "outside");
  const base = {
    message_id: "msg-j-conv-j1-5",
    turn_seq: 3,
    history_cutoff_turn_seq: 3,
    history_cutoff_server_seq: 4,
    status: "queued",
  };
  for (const [id, over] of Object.entries<Record<string, Values>>({
    ready: {},
    cancelling: { cancel_requested: 1, attempt_generation: 2 },
    ai: { message_id: "msg-j-conv-j1-6", turn_seq: 4 },
    other_member: { target_member_id: "m-j2" },
    no_grant: {
      conversation_id: "conv-j2",
      project_id: "p-j2",
      message_id: "msg-j-conv-j2-1",
      turn_seq: 1,
    },
    wrong_project: { project_id: "p-j2" },
    wrong_turn: { turn_seq: 4 },
    wrong_conv: { message_id: "msg-j-conv-j2-1", turn_seq: 1 },
    ineligible: { message_id: "msg-j-conv-j1-7", turn_seq: 5 },
  }))
    await addJob(db, id, { ...base, ...over });
  // Nonqueued states must be readable without validating the origin.
  for (const status of [
    "running",
    "completed",
    "failed",
    "unresumable",
    "cancelled",
    "handoff",
    "waiting_approval",
    "manual_review",
  ])
    await addJob(db, status, { ...base, turn_seq: 9, status });
}

function object(x: unknown): JsonObject {
  if (x === null || typeof x !== "object" || Array.isArray(x)) {
    throw new Error("expected a JSON object");
  }
  return x as JsonObject;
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

describe("MCP read_job_signal_state", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);
  async function read(id: string) {
    const res = await callRaw(h, tool, { job_id: id });
    expect(res.isError).toBe(false);
    // A plain marker catches leaks even inside the JSON-encoded text form of the envelope.
    expect(JSON.stringify(res)).not.toContain("BIZ5信号");
    const env = object(res.structuredContent);
    expect(object(env.snapshot).objects).toHaveLength(1);
    return object(env.data);
  }
  it("returns only the scoped queued fields, using exact stored UTF-8 bytes", async () => {
    for (const [id, gen, cancel, value] of [
      ["ready", 1, false, body],
      ["cancelling", 2, true, body],
      ["ai", 1, false, "reply"],
    ] as const) {
      expect(await read(id)).toEqual({
        job_id: id,
        state: "queued",
        attempt_generation: gen,
        cancel_requested: cancel,
        origin_fingerprint: sha(value),
      });
    }
  });
  it.each([
    ["running", "claimed"],
    ["completed", "terminal"],
    ["failed", "terminal"],
    ["cancelled", "terminal"],
    ["unresumable", "terminal"],
    ["handoff", "other"],
    ["waiting_approval", "other"],
    ["manual_review", "other"],
  ])("only classifies %s", async (id, state) => {
    expect(await read(id)).toEqual({ job_id: id, state });
  });
  it("returns identical not_found for a missing, out-of-scope or ineligible job", async () => {
    const missing = await callRaw(h, tool, { job_id: "absent" });
    expect(missing).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "not_found" } },
    });
    for (const id of [
      "other_member",
      "no_grant",
      "wrong_project",
      "wrong_turn",
      "wrong_conv",
      "ineligible",
    ])
      expect(await callRaw(h, tool, { job_id: id })).toEqual(missing);
  });
  it("denies actors and rejects unexpected keys and blank IDs", async () => {
    expect(await callRaw(h, tool, { job_id: "ready" }, actorSecret)).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "not_found" } },
    });
    for (const args of [{ job_id: "ready", other: true }, { job_id: " " }, {}])
      expect(await callRaw(h, tool, args)).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "validation_error" } },
      });
  });
  it("does not change job or message rows", async () => {
    const snapshot = async () =>
      Promise.all(
        ["ai_jobs", "messages"].map(
          async (table) =>
            (
              await h.appDb
                .prepare("SELECT id,updated_at FROM " + ident(table) + " ORDER BY id")
                .all()
            ).results,
        ),
      );
    const before = await snapshot();
    await read("ready");
    await read("running");
    expect(await snapshot()).toEqual(before);
  });
});
