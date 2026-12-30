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
  // Dedicated rows for same-job before/after projection contrasts.
  await addJob(db, "version_terminal", { ...base, turn_seq: 9, status: "completed" });
  await addJob(db, "version_queued", base);
}

function object(x: unknown): JsonObject {
  if (x === null || typeof x !== "object" || Array.isArray(x)) {
    throw new Error("expected a JSON object");
  }
  return x as JsonObject;
}

type FixtureTable = { name: string; sql: string | null };
const auditTable = "fixture_signalstate_write_audit";

async function fixtureTables(db: Db): Promise<FixtureTable[]> {
  return (
    await db
      .prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name")
      .all<FixtureTable>()
  ).results;
}

/** Full visible table data; sort rows canonically without assuming every table has a PK. */
async function allTableSnapshot(db: Db) {
  // D1's own _cf_ metadata tables are outside this comparison: D1 prohibits
  // reading them (SQLITE_AUTH on _cf_METADATA.key), and the tool's D1 SQL
  // interface cannot write to them either. Every other table is compared.
  const tables = (await fixtureTables(db)).filter(({ name }) => !name.startsWith("_cf_"));
  return Promise.all(
    tables.map(async ({ name, sql }) => {
      const rows = (await db.prepare("SELECT * FROM " + ident(name)).all()).results;
      const stableRows = rows.map((row) =>
        JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      );
      return { name, sql, rows: stableRows.sort() };
    }),
  );
}

async function installWriteAudit(db: Db) {
  const tables = await fixtureTables(db);
  // Only ordinary application tables accept these fixture-only DML triggers.
  // SQLite internals that remain readable are still covered by the full
  // snapshot comparison; _cf_ tables are excluded from both (see
  // allTableSnapshot). Do not claim row-operation coverage for them.
  const targets = tables.filter(
    ({ name, sql }) =>
      !name.startsWith("sqlite_") &&
      !name.startsWith("_cf_") &&
      !/^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(sql ?? ""),
  );
  expect(targets.map(({ name }) => name)).toEqual(expect.arrayContaining(["ai_jobs", "messages"]));
  await db
    .prepare(
      "CREATE TABLE " + ident(auditTable) + " (table_name TEXT NOT NULL, operation TEXT NOT NULL)",
    )
    .run();

  const triggers: string[] = [];
  // Row-operation observation: INSERT, UPDATE (including same-value changes),
  // DELETE on every target. Not a statement trace: zero-row or rolled-back DML,
  // DDL and system/virtual-table writes are not detected by these triggers.
  // All-target trigger installation is mandatory; a failure must fail the test.
  for (const [i, { name }] of targets.entries()) {
    const table = ident(name);
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const trigger = "fixture_signalstate_audit_" + i + "_" + operation.toLowerCase();
      await db
        .prepare(
          "CREATE TRIGGER " +
            ident(trigger) +
            " AFTER " +
            operation +
            " ON " +
            table +
            " BEGIN INSERT INTO " +
            ident(auditTable) +
            " (table_name,operation) VALUES ('" +
            name +
            "','" +
            operation +
            "'); END",
        )
        .run();
      triggers.push(trigger);
    }
  }
  return triggers;
}

async function auditRows(db: Db) {
  return (
    await db
      .prepare("SELECT table_name,operation FROM " + ident(auditTable))
      .all<{ table_name: string; operation: string }>()
  ).results;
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
  async function readView(id: string) {
    const res = await callRaw(h, tool, { job_id: id });
    expect(res.isError).toBe(false);
    // A plain marker catches leaks even inside the JSON-encoded text form of the envelope.
    expect(JSON.stringify(res)).not.toContain("BIZ5信号");
    const env = object(res.structuredContent);
    const rawObjects = object(env.snapshot).objects;
    if (!Array.isArray(rawObjects)) throw new Error("expected snapshot objects");
    const objects = rawObjects.map(object);
    expect(objects).toHaveLength(1);
    const entry = objects[0];
    if (!entry || typeof entry.version !== "string" || typeof entry.fingerprint !== "string")
      throw new Error("expected snapshot version and fingerprint");
    expect(entry.id).toBe(id);
    return { data: object(env.data), objects, version: entry.version };
  }
  async function read(id: string) {
    return (await readView(id)).data;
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
  it("terminal metadata depends only on the public projection of the same job", async () => {
    const id = "version_terminal";
    const before = await readView(id);
    expect(before.data).toEqual({ job_id: id, state: "terminal" });
    await h.appDb
      .prepare("UPDATE ai_jobs SET status='failed',attempt_generation=9,updated_at=? WHERE id=?")
      .bind("2026-12-24T00:00:00.000Z", id)
      .run();
    const after = await readView(id);
    expect(after.data).toEqual(before.data);
    expect(after.objects).toEqual(before.objects);
  });
  it("queued metadata ignores hidden timestamps but versions public generation changes", async () => {
    const id = "version_queued";
    const before = await readView(id);
    expect(before.data).toEqual({
      job_id: id,
      state: "queued",
      attempt_generation: 1,
      origin_fingerprint: sha(body),
      cancel_requested: false,
    });
    await h.appDb
      .prepare("UPDATE ai_jobs SET updated_at=? WHERE id=?")
      .bind("2026-12-24T00:00:00.000Z", id)
      .run();
    const timeOnly = await readView(id);
    expect(timeOnly.data).toEqual(before.data);
    expect(timeOnly.objects).toEqual(before.objects);

    await h.appDb.prepare("UPDATE ai_jobs SET attempt_generation=2 WHERE id=?").bind(id).run();
    const changed = await readView(id);
    expect(changed.data).toEqual({ ...timeOnly.data, attempt_generation: 2 });
    expect(changed.version).not.toBe(timeOnly.version);
  });
  it(
    "preserves all visible table data and records no committed row DML for success and refusal",
    async () => {
      const db = h.appDb;
      const triggers = await installWriteAudit(db);
      try {
        // Positive controls must detect actual same-value UPDATEs on both principal
        // tables. Setup/control/cleanup are outside the read-call observation window.
        await db.prepare("UPDATE ai_jobs SET updated_at=updated_at WHERE id='ready'").run();
        await db
          .prepare("UPDATE messages SET updated_at=updated_at WHERE id='msg-j-conv-j1-5'")
          .run();
        expect(await auditRows(db)).toEqual(
          expect.arrayContaining([
            { table_name: "ai_jobs", operation: "UPDATE" },
            { table_name: "messages", operation: "UPDATE" },
          ]),
        );
        await db.prepare("DELETE FROM " + ident(auditTable)).run();
        expect(await auditRows(db)).toEqual([]);

        const before = await allTableSnapshot(db);
        const cases: Array<{ args: JsonObject; credential?: string; error?: string }> = [
          { args: { job_id: "ready" } },
          { args: { job_id: "cancelling" } },
          { args: { job_id: "running" } },
          { args: { job_id: "completed" } },
          { args: { job_id: "absent" }, error: "not_found" },
          { args: { job_id: "no_grant" }, error: "not_found" },
          { args: { job_id: "ready", extra: true }, error: "validation_error" },
          { args: { job_id: "ready" }, credential: actorSecret, error: "not_found" },
        ];
        for (const { args, credential, error } of cases) {
          const res = await callRaw(h, tool, args, credential);
          if (error) {
            expect(res).toMatchObject({
              isError: true,
              structuredContent: { error: { code: error } },
            });
          } else {
            expect(res.isError).toBe(false);
          }
          expect(await auditRows(db)).toEqual([]);
          expect(await allTableSnapshot(db)).toEqual(before);
        }
      } finally {
        for (const trigger of triggers) await db.prepare("DROP TRIGGER " + ident(trigger)).run();
        await db.prepare("DROP TABLE " + ident(auditTable)).run();
      }
    },
    hookTimeout,
  );
});
