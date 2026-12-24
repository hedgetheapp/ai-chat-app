/**
 * G: read_context の署名付き継続票（必須1／RM-16）の拒否挙動。
 * 調整役が隔離環境で作成（Dot 依頼 job-20261223-032945-3f0e は blocked のため）。
 * 正常な継続が通ることと、改ざん・別鍵・他接続・他対象・旧形式の票が
 * すべて validation_error で拒否され、本文を返さないことを確認する。
 * 秘密、プロジェクト、会話はすべて架空。
 */
import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const secret1 = "mcp-secret-g1";
const secret2 = "mcp-secret-g2";
const t0 = "2026-12-23T00:00:00.000Z";
const hookTimeout = 120_000;
const testTimeout = 60_000;
const project = "p-g1";
const member = "m-g1";
const conversation = "conv-g1";
const docId = "doc-g1";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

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
  const provider = "prov-g";
  await insert(db, "ai_providers", {
    ...ts,
    id: provider,
    provider_key: "fixture-g-provider",
    display_name: "Fixture G",
    adapter_type: "gemini_agy",
    is_enabled: 1,
    supports_model_selection: 1,
    supports_effort_selection: 1,
    supports_custom_prompt: 1,
  });
  await insert(db, "ai_provider_models", {
    id: "model-g1",
    provider_id: provider,
    model_slug: "model-g1",
    display_name: "Model G1",
    is_default: 1,
    is_enabled: 1,
    allowed_efforts_json: "[]",
    sort_order: 1,
  });
  await insert(db, "ai_members", {
    ...ts,
    id: member,
    name: "Member G",
    provider_id: provider,
    default_model: "model-g1",
    default_effort: null,
    default_custom_prompt: null,
    is_archived: 0,
  });
  await insert(db, "projects", { ...ts, id: project, name: "Project G", status: "active" });
  await insert(db, "project_members", {
    ...ts,
    id: "assignment-g1",
    project_id: project,
    member_id: member,
    is_active: 1,
    override_model: null,
    override_effort: null,
    override_custom_prompt: null,
    project_prompt_append: null,
  });
  for (const n of [1, 2]) {
    await insert(db, "mcp_connections", {
      ...ts,
      id: "conn-g" + n,
      display_name: "Connection G" + n,
      member_id: member,
      qualification: "viewer",
      status: "active",
      include_main: 0,
      secret_hash_current: sha(n === 1 ? secret1 : secret2),
    });
    await insert(db, "mcp_connection_project_grants", {
      ...ts,
      id: "grant-g" + n,
      connection_id: "conn-g" + n,
      project_id: project,
      is_active: 1,
      revoked_at: null,
    });
  }
  await insert(db, "documents", {
    ...ts,
    id: docId,
    project_id: project,
    doc_kind: "project_note",
    title: "Fixture doc-g1",
    author_type: "user",
    doc_status: "canonical",
    revision: 1,
    is_pinned_context: 0,
    content_md: "G文書の行\n",
  });
  await insert(db, "conversations", {
    ...ts,
    id: conversation,
    project_id: project,
    scope_type: "project_stream",
    title: "Conversation G",
    last_server_seq: 30,
    last_turn_seq: 15,
    last_message_at: t0,
  });
  for (let seq = 1; seq <= 30; seq++) {
    await insert(db, "messages", {
      ...ts,
      id: "msg-g-" + seq,
      conversation_id: conversation,
      project_id: project,
      server_seq: seq,
      turn_seq: Math.ceil(seq / 2),
      sender_type: seq % 2 === 1 ? "user" : "ai_member",
      sender_member_id: seq % 2 === 1 ? null : member,
      delivery_status: seq % 2 === 1 ? "accepted" : "completed",
      content_md: "G本文" + seq,
    });
  }
}

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("fixture: expected JSON object");
  }
  return value as Obj;
}

function string(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new Error("expected nonempty string");
  return value;
}

let serial = 0;
async function read(h: Harness, secret: string, args: Obj) {
  const id = ++serial;
  const response = await h.dispatchFetch(PUBLIC_ORIGIN + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "read_context", arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const rpc = obj(JSON.parse(await response.text()));
  expect(rpc).toMatchObject({ jsonrpc: "2.0", id });
  expect(rpc).not.toHaveProperty("error");
  return obj(rpc.result);
}

function success(result: Obj): Obj {
  expect(result.isError).toBe(false);
  const body = obj(result.structuredContent);
  expect(body).toHaveProperty("data");
  expect(body).toHaveProperty("next_cursor");
  return body;
}

function rejected(result: Obj) {
  expect(result.isError).toBe(true);
  const failure = obj(result.structuredContent);
  expect(obj(failure.error).code).toBe("validation_error");
  expect(failure).not.toHaveProperty("data");
  // 拒否応答に本文が混ざらないこと。
  expect(JSON.stringify(result)).not.toContain("G本文");
}

/** 署名は正しいが結び付け（接続）が違う票は、版不一致として拒否される。 */
function rejectedBinding(result: Obj) {
  expect(result.isError).toBe(true);
  const failure = obj(result.structuredContent);
  expect(["validation_error", "snapshot_changed"]).toContain(obj(failure.error).code);
  expect(failure).not.toHaveProperty("data");
  expect(JSON.stringify(result)).not.toContain("G本文");
}

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const unb64url = (s: string) => Buffer.from(s, "base64url").toString("utf8");

function convPage(cursor?: string, after?: number) {
  const page: Obj = { limit: 10 };
  if (cursor !== undefined) page.cursor = cursor;
  if (after !== undefined) page.after_server_seq = after;
  const subject: Obj = { kind: "conversation", conversation_id: conversation };
  // 継続（票・明示位置）には版固定 through_server_seq が必須（§6.4）。
  if (cursor !== undefined || after !== undefined) subject.through_server_seq = 30;
  return { subject, page };
}

async function firstCursor(h: Harness): Promise<string> {
  const body = success(await read(h, secret1, convPage()));
  const messages = obj(body.data).messages as Obj[];
  expect(messages.map((m) => m.server_seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const cursor = string(body.next_cursor);
  expect(cursor.startsWith("r2.")).toBe(true);
  return cursor;
}

describe("MCP 読み口 G: 署名付き継続票の拒否挙動（必須1）", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    if (h) await h.dispose();
  }, hookTimeout);

  it(
    "RM-16a: 正規の票で会話の続きを最後まで辿れる",
    async () => {
      const cursor = await firstCursor(h);
      const page2 = success(await read(h, secret1, convPage(cursor)));
      expect((obj(page2.data).messages as Obj[]).map((m) => m.server_seq)).toEqual([
        11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
      ]);
      const page3 = success(await read(h, secret1, convPage(string(page2.next_cursor))));
      expect((obj(page3.data).messages as Obj[]).map((m) => m.server_seq)).toEqual([
        21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
      ]);
      expect(page3.next_cursor).toBeNull();
    },
    testTimeout,
  );

  it(
    "RM-16b: ペイロードを書き換えた票は拒否される",
    async () => {
      const cursor = await firstCursor(h);
      const [, payload, signature] = cursor.split(".");
      const forged = obj(JSON.parse(unb64url(string(payload))));
      forged.afterSeq = 0;
      const tampered = "r2." + b64url(JSON.stringify(forged)) + "." + signature;
      rejected(await read(h, secret1, convPage(tampered)));
    },
    testTimeout,
  );

  it(
    "RM-16c: 署名を書き換えた票は拒否される",
    async () => {
      const cursor = await firstCursor(h);
      const last = cursor.slice(-1);
      const tampered = cursor.slice(0, -1) + (last === "0" ? "1" : "0");
      rejected(await read(h, secret1, convPage(tampered)));
    },
    testTimeout,
  );

  it(
    "RM-16d: 別の鍵で署名した票は拒否される",
    async () => {
      const cursor = await firstCursor(h);
      const [, payload] = cursor.split(".");
      const wrongKey = Buffer.from("ab".repeat(32), "hex");
      const sig = createHmac("sha256", wrongKey)
        .update("r2." + payload, "utf8")
        .digest("hex");
      rejected(await read(h, secret1, convPage("r2." + payload + "." + sig)));
    },
    testTimeout,
  );

  it(
    "RM-16e: 他の接続が発行した票は拒否される",
    async () => {
      const cursor = await firstCursor(h);
      rejectedBinding(await read(h, secret2, convPage(cursor)));
    },
    testTimeout,
  );

  it(
    "RM-16f: 別の対象へ流用した票は拒否される",
    async () => {
      const cursor = await firstCursor(h);
      rejected(
        await read(h, secret1, {
          subject: { kind: "document", document_id: docId, expected_revision: 1 },
          part: { cursor },
        }),
      );
    },
    testTimeout,
  );

  it(
    "RM-16g: 旧形式（無署名）の票とでたらめな文字列は拒否される",
    async () => {
      const legacy = b64url(
        JSON.stringify({
          v: 1,
          object_type: "conversation",
          sort: "fixture",
          id: "10",
          project_id: null,
          object_types: ["conversation"],
        }),
      );
      rejected(await read(h, secret1, convPage(legacy)));
      rejected(await read(h, secret1, convPage("not-a-cursor")));
    },
    testTimeout,
  );

  it(
    "RM-16h: 票と矛盾する明示位置は拒否され、一致する明示位置は通る",
    async () => {
      const cursor = await firstCursor(h);
      rejected(await read(h, secret1, convPage(cursor, 5)));
      const page2 = success(await read(h, secret1, convPage(cursor, 10)));
      expect((obj(page2.data).messages as Obj[]).map((m) => m.server_seq)).toEqual([
        11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
      ]);
    },
    testTimeout,
  );
});
