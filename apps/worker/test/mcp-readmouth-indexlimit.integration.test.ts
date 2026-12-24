import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const secret = "mcp-secret-h1";
const secretHash = createHash("sha256").update(secret, "utf8").digest("hex");
const t0 = "2026-12-23T00:00:00.000Z";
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

const ceiling = 65_536;
const encoder = new TextEncoder();
const num = (i: number) => String(i).padStart(2, "0");
const at = (i: number) => "2026-12-23T00:00:" + num(i) + ".000Z";
const numbers = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const convId = (i: number) => "conv-h" + num(i);
const docId = (i: number) => "doc-h" + num(i);
const stem = "長いタイトル".repeat(134);
const title = (id: string) => id + ":" + stem;
const convIds = numbers(40).reverse().map(convId);
const docIds = numbers(10).reverse().map(docId);
// 許可範囲に1プロジェクト。設定はプロジェクト別、次に全体。候補数は items 外の要約。
const expected = ["p-h1", ...convIds, ...docIds, "m-h1:p-h1", "m-h1"];

async function seed(db: Db): Promise<void> {
  const ts = { created_at: t0, updated_at: t0 };
  const provider = "prov-h";
  await insert(
    db,
    "ai_providers",
    {
      ...ts,
      id: provider,
      provider_key: "fixture-h-provider",
      adapter_type: "gemini_agy",
      display_name: "Fixture H",
      is_enabled: 1,
      supports_model_selection: 0,
      supports_effort_selection: 0,
      supports_custom_prompt: 0,
    },
    { name: "Fixture H", slug: "fixture-h", sort_order: 1 },
  );
  await insert(
    db,
    "ai_provider_models",
    {
      id: "model-h1",
      provider_id: provider,
      model_slug: "model-h1",
      display_name: "Model H",
      allowed_efforts_json: "[]",
      is_default: 1,
      is_enabled: 1,
      sort_order: 1,
    },
    { ...ts, model_name: "Model H" },
  );
  await insert(
    db,
    "ai_members",
    {
      ...ts,
      id: "m-h1",
      name: "Member H",
      provider_id: provider,
      is_archived: 0,
      default_model: "model-h1",
    },
    { slug: "member-h1", sort_order: 1 },
  );
  await insert(
    db,
    "projects",
    {
      id: "p-h1",
      name: "Project H",
      status: "active",
      created_at: t0,
      updated_at: t0,
      description: "Fixture H",
      sort_order: 1,
    },
    { slug: "project-h1" },
  );
  await insert(db, "project_members", {
    ...ts,
    id: "assignment-h1",
    project_id: "p-h1",
    member_id: "m-h1",
    is_active: 1,
    sort_order: 1,
  });
  await insert(db, "mcp_connections", {
    ...ts,
    id: "conn-h1",
    display_name: "Connection H",
    member_id: "m-h1",
    qualification: "viewer",
    status: "active",
    include_main: 0,
    secret_hash_current: secretHash,
  });
  await insert(db, "mcp_connection_project_grants", {
    ...ts,
    id: "grant-h1",
    connection_id: "conn-h1",
    project_id: "p-h1",
    is_active: 1,
    revoked_at: null,
  });
  // 表間の依存を確定してから、独立した行を少数ずつまとめて投入する。
  for (let base = 0; base < 40; base += 5) {
    await Promise.all(
      numbers(5).map((offset) => {
        const i = base + offset;
        const id = convId(i);
        return insert(db, "conversations", {
          id,
          project_id: "p-h1",
          scope_type: "project_stream",
          title: title(id),
          last_server_seq: 0,
          last_turn_seq: 0,
          created_at: t0,
          updated_at: at(i),
          last_message_at: at(i),
          is_archived: 0,
        });
      }),
    );
  }
  for (let base = 0; base < 10; base += 5) {
    await Promise.all(
      numbers(5).map((offset) => {
        const i = base + offset;
        const id = docId(i);
        return insert(db, "documents", {
          id,
          project_id: "p-h1",
          doc_kind: "project_note",
          doc_status: "canonical",
          author_type: "user",
          title: title(id),
          content_md: "本文 " + id,
          revision: 1,
          is_pinned_context: 0,
          created_at: t0,
          updated_at: at(40 + i),
        });
      }),
    );
  }
}

type Obj = Record<string, unknown>;
function obj(x: unknown): Obj {
  if (x === null || typeof x !== "object" || Array.isArray(x)) throw new Error("expected object");
  return x as Obj;
}
let rpcId = 0;
async function index(h: Harness, args: Obj) {
  const id = ++rpcId;
  const res = await h.dispatchFetch(PUBLIC_ORIGIN + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "get_index", arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  // 解析・再直列化する前の本文を測定（text/structuredContent、RPC外形とも含む）。
  const bytes = encoder.encode(text).byteLength;
  expect(bytes).toBeLessThanOrEqual(ceiling);
  const rpc = obj(JSON.parse(text));
  expect(rpc.jsonrpc).toBe("2.0");
  expect(rpc.id).toBe(id);
  expect(rpc).not.toHaveProperty("error");
  return obj(rpc.result);
}

async function page(h: Harness, args: Obj) {
  const result = await index(h, args);
  expect(result.isError).toBe(false);
  const body = obj(result.structuredContent);
  // 二重搭載の一方を省いたり、項目の文字列を短くして成功したりしてはならない。
  if (!Array.isArray(result.content) || result.content.length !== 1) throw new Error("bad content");
  const block = obj(result.content[0]);
  expect(block.type).toBe("text");
  if (typeof block.text !== "string") throw new Error("missing text content");
  expect(JSON.parse(block.text)).toStrictEqual(body);
  const items = obj(body.data).items;
  if (!Array.isArray(items)) throw new Error("missing items");
  const ids = items.map((value: unknown) => {
    const item = obj(value);
    if (typeof item.id !== "string") throw new Error("bad item id");
    if (item.id.startsWith("conv-h") || item.id.startsWith("doc-h")) {
      expect(item.title).toBe(title(item.id));
    }
    return item.id;
  });
  const next = body.next_cursor;
  if (next !== null && (typeof next !== "string" || !next)) throw new Error("bad next_cursor");
  return { ids, next };
}

// 長さと prefix 比較で、循環・空ページ・重複・順序の逆転をその場で検出する。
// 終端 null まで進み、末尾を欠いた成功も見逃さない。
async function walk(h: Harness, args: Obj, limit: number) {
  const seen = new Set<string>();
  let cursor: string | null = null;
  const all: string[] = [];
  for (let n = 0; n < expected.length; n++) {
    const p = await page(h, cursor === null ? args : { ...args, cursor });
    expect(p.ids.length).toBeGreaterThan(0);
    expect(p.ids.length).toBeLessThanOrEqual(limit);
    all.push(...p.ids);
    expect(all).toEqual(expected.slice(0, all.length));
    if (p.next === null) {
      expect(all).toEqual(expected);
      expect(new Set(all).size).toBe(expected.length);
      expect(n).toBeGreaterThan(0);
      return;
    }
    expect(seen.has(p.next)).toBe(false);
    seen.add(p.next);
    cursor = p.next;
  }
  throw new Error("get_index: expected a finite traversal");
}

describe("読み口 get_index: §6.6 最終送信形とページ境界", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    await h?.dispose();
  }, hookTimeout);

  it(
    "100件未満でも全件を詰めず、実応答64 KiB以下の成功ページと続きを返す",
    async () => {
      // 長い日本語タイトルだけでも 50 × 804 × 3 = 120,600B（1コピーでの下限）。
      expect(expected.length).toBeLessThan(100);
      expect(50 * encoder.encode(stem).byteLength).toBeGreaterThan(ceiling);
      const p = await page(h, { limit: 100 });
      expect(p.ids.length).toBeGreaterThan(0);
      expect(p.ids.length).toBeLessThan(expected.length);
      expect(p.next).toEqual(expect.any(String));
    },
    testTimeout,
  );

  it(
    "limit=100: 各ページは上限内、全53項目に正順・重複なしで到達",
    async () => {
      await walk(h, { limit: 100 }, 100);
    },
    testTimeout,
  );

  it(
    "limit省略: 各ページは50件以下かつ64 KiB以下、同じ全件に到達",
    async () => {
      await walk(h, {}, 50);
    },
    testTimeout,
  );

  it(
    "文書だけなら10件が欠けずに1ページで返る",
    async () => {
      const p = await page(h, { project_id: "p-h1", object_types: ["document"] });
      expect(p.ids).toEqual(docIds);
      expect(p.next).toBeNull();
    },
    testTimeout,
  );

  it(
    "1項目で上限を超えれば、切り詰めた成功でなく response_too_large",
    async () => {
      const db = h.appDb;
      const stamp = { created_at: t0, updated_at: at(55) };
      await insert(db, "projects", {
        ...stamp,
        id: "p-h2",
        name: "Project H2",
        description: "あ".repeat(70_000),
        status: "active",
        sort_order: 2,
      });
      await insert(db, "project_members", {
        ...stamp,
        id: "assignment-h2",
        project_id: "p-h2",
        member_id: "m-h1",
        is_active: 1,
        sort_order: 2,
      });
      await insert(db, "mcp_connection_project_grants", {
        ...stamp,
        id: "grant-h2",
        connection_id: "conn-h1",
        project_id: "p-h2",
        is_active: 1,
        revoked_at: null,
      });
      try {
        const result = await index(h, { project_id: "p-h2", object_types: ["project"] });
        expect(result.isError).toBe(true);
        expect(obj(obj(result.structuredContent).error).code).toBe("response_too_large");
        expect(result.structuredContent).not.toHaveProperty("data");
      } finally {
        // 他のケースの既定 scope は p-h1 だけのままにする。
        await db
          .prepare("DELETE FROM mcp_connection_project_grants WHERE id = ?")
          .bind("grant-h2")
          .run();
        await db.prepare("DELETE FROM project_members WHERE id = ?").bind("assignment-h2").run();
        await db.prepare("DELETE FROM projects WHERE id = ?").bind("p-h2").run();
      }
    },
    testTimeout,
  );
});
