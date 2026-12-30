import { createHash } from "node:crypto";
import type { Response } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const T0 = "2026-12-23T00:00:00.000Z";
const T1 = "2026-12-23T00:00:01.000Z";
const T2 = "2026-12-23T00:00:02.000Z";
const A1 = "mcp-secret-a1";
const A2 = "mcp-secret-a2";
const timeout = 60_000;

type FixtureTable =
  | "ai_providers"
  | "ai_provider_models"
  | "ai_members"
  | "projects"
  | "project_members";
type Column = { name: string; notnull: number; pk: number; dflt_value: string | null };
type Value = string | number | null;

// 0001 の必須列は明示し、既定値・NULL を使う列は必要なものだけ指定する。
// 必須列・制約の不足はセットアップ失敗にし、空の DB のまま拒否を「成功」にしない。
async function insertFixture(
  db: D1Database,
  table: FixtureTable,
  required: readonly string[],
  values: Record<string, Value>,
): Promise<void> {
  const { results: columns } = await db.prepare("PRAGMA table_info(" + table + ")").all<Column>();
  const available = new Set(columns.map((column) => column.name));
  for (const key of required) {
    if (!available.has(key) || !Object.hasOwn(values, key)) {
      throw new Error("Fixture/schema mismatch: " + table + "." + key);
    }
  }
  const entries = Object.entries(values).filter(([key]) => available.has(key));
  const supplied = new Set(entries.map(([key]) => key));
  for (const column of columns) {
    if ((column.notnull || column.pk) && column.dflt_value === null && !supplied.has(column.name)) {
      throw new Error("Missing explicit fixture value: " + table + "." + column.name);
    }
  }
  // 表は固定の5種類。列名はこの試験の固定レコードのキーだけ。値はすべて bind。
  const sql =
    "INSERT INTO " +
    table +
    " (" +
    entries.map(([key]) => key).join(", ") +
    ") VALUES (" +
    entries.map(() => "?").join(", ") +
    ")";
  await db
    .prepare(sql)
    .bind(...entries.map(([, value]) => value))
    .run();
}

async function seed(h: Harness): Promise<void> {
  const db = h.appDb;
  const timestamps = { created_at: T0, updated_at: T0 };
  await insertFixture(
    db,
    "ai_providers",
    [
      "id",
      "provider_key",
      "display_name",
      "adapter_type",
      "created_at",
      "updated_at",
      "supports_model_selection",
      "supports_effort_selection",
      "supports_custom_prompt",
    ],
    {
      id: "prov-a",
      provider_key: "fixture_rm_a",
      display_name: "Test Provider A",
      adapter_type: "gemini_agy",
      supports_model_selection: 0,
      supports_effort_selection: 0,
      supports_custom_prompt: 0,
      ...timestamps,
    },
  );
  await insertFixture(
    db,
    "ai_provider_models",
    [
      "id",
      "provider_id",
      "model_slug",
      "display_name",
      "is_default",
      "is_enabled",
      "allowed_efforts_json",
      "sort_order",
    ],
    {
      id: "model-a",
      provider_id: "prov-a",
      model_slug: "model-a",
      display_name: "Test Model A",
      is_default: 1,
      is_enabled: 1,
      allowed_efforts_json: "[]",
      sort_order: 0,
    },
  );
  for (const [suffix, updated] of [
    ["1", T1],
    ["2", T2],
  ] as const) {
    const member = "m-a" + suffix;
    const project = "p-a" + suffix;
    await insertFixture(
      db,
      "ai_members",
      ["id", "provider_id", "name", "is_archived", "created_at", "updated_at"],
      {
        id: member,
        provider_id: "prov-a",
        name: "Member A" + suffix,
        is_archived: 0,
        created_at: T0,
        updated_at: updated,
      },
    );
    await insertFixture(db, "projects", ["id", "name", "status", "created_at", "updated_at"], {
      id: project,
      name: "Project A" + suffix,
      status: "active",
      description: "Private fixture A" + suffix,
      created_at: T0,
      updated_at: updated,
    });
    await insertFixture(
      db,
      "project_members",
      ["id", "project_id", "member_id", "is_active", "created_at", "updated_at"],
      {
        id: "pm-a" + suffix,
        project_id: project,
        member_id: member,
        is_active: 1,
        created_at: T0,
        updated_at: updated,
      },
    );
  }
  for (const [id, status, secret, updated] of [
    ["conn-a1", "active", A1, T1],
    ["conn-a2", "suspended", A2, T2],
  ] as const) {
    await db
      .prepare(
        "INSERT INTO mcp_connections (id, display_name, member_id, qualification, status, " +
          "include_main, secret_hash_current, created_at, updated_at) " +
          "VALUES (?, ?, 'm-a1', 'viewer', ?, 0, ?, ?, ?)",
      )
      .bind(
        id,
        "Fixture " + id,
        status,
        createHash("sha256").update(secret).digest("hex"),
        T0,
        updated,
      )
      .run();
    await db
      .prepare(
        "INSERT INTO mcp_connection_project_grants " +
          "(id, connection_id, project_id, is_active, revoked_at, created_at, updated_at) " +
          "VALUES (?, ?, 'p-a1', 1, NULL, ?, ?)",
      )
      .bind("grant-a-" + id, id, T0, updated)
      .run();
  }
}

function rpc(
  h: Harness,
  id: number,
  method: string,
  params: Record<string, unknown>,
  secret?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (secret !== undefined) headers.Authorization = "Bearer " + secret;
  return h.dispatchFetch(PUBLIC_ORIGIN + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

async function resultOf<T>(response: Response, id: number): Promise<T> {
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    jsonrpc: string;
    id: number;
    result: T;
    error?: unknown;
  };
  expect(body.jsonrpc).toBe("2.0");
  expect(body.id).toBe(id);
  expect(body).not.toHaveProperty("error");
  expect(body).toHaveProperty("result");
  return body.result;
}

function index(h: Harness, id: number, args: Record<string, unknown>) {
  return rpc(h, id, "tools/call", { name: "get_index", arguments: args }, A1);
}

async function expectDenied(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  // 認証・接続状態エラーは routes.ts の HTTP 層。RPC 成功の本文や名称を含めない。
  expect(await response.json()).toEqual({ error: code });
}

type IndexSuccess = {
  isError: boolean;
  structuredContent: {
    principal: { member_id: string };
    data: { scope: { projects: Array<{ id: string; name: string }>; include_main: boolean } };
  };
};

describe("読み口 /mcp: RM-01・03・04", () => {
  let harness: Harness;
  beforeAll(async () => {
    harness = await createHarness();
    await seed(harness);
  }, 120_000);
  afterAll(async () => {
    await harness?.dispose();
  }, 120_000);

  it(
    "RM-01: 読み取り5道具だけを列挙する",
    async () => {
      const r = await resultOf<{ tools: Array<{ name: string }> }>(
        await rpc(harness, 1, "tools/list", {}, A1),
        1,
      );
      expect(r.tools.map((t) => t.name).sort()).toEqual([
        "get_index",
        "list_candidates",
        "read_context",
        "read_job_context",
        "read_job_signal_state",
      ]);
    },
    timeout,
  );

  it(
    "RM-01: initialize は対応版を返す",
    async () => {
      const params = {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fixture-a", version: "1.0.0" },
      };
      const r = await resultOf<{ protocolVersion: string }>(
        await rpc(harness, 2, "initialize", params, A1),
        2,
      );
      expect(["2025-06-18", "2025-03-26", "2024-11-05"]).toContain(r.protocolVersion);
    },
    timeout,
  );

  it(
    "RM-03: 資格情報なしでは内容を返さない",
    async () => {
      await expectDenied(await rpc(harness, 3, "tools/list", {}), 401, "unauthorized");
    },
    timeout,
  );

  it(
    "RM-03: 未登録の秘密では内容を返さない",
    async () => {
      await expectDenied(
        await rpc(harness, 4, "tools/list", {}, "mcp-secret-wrong"),
        401,
        "unauthorized",
      );
    },
    timeout,
  );

  it(
    "RM-03: 停止中の接続では内容を返さない",
    async () => {
      await expectDenied(await rpc(harness, 5, "tools/list", {}, A2), 403, "connection_inactive");
    },
    timeout,
  );

  it(
    "RM-04: 引数の member_id で主体や範囲が変わらない",
    async () => {
      const result = await resultOf<IndexSuccess>(
        await index(harness, 6, { member_id: "m-a2" }),
        6,
      );
      expect(result.isError).toBe(false);
      const envelope = result.structuredContent;
      expect(envelope).toMatchObject({
        principal: { member_id: "m-a1", display_name: "Member A1", qualification: "viewer" },
        observed_at: expect.any(String),
        snapshot: { snapshot_id: expect.any(String), objects: expect.any(Array) },
        next_cursor: null,
      });
      expect(envelope.data.scope.projects).toEqual([{ id: "p-a1", name: "Project A1" }]);
      expect(envelope.data.scope.include_main).toBe(false);
    },
    timeout,
  );

  it(
    "RM-04: 実在する範囲外プロジェクトと不存在は同じ道具エラー",
    async () => {
      // negative control が二つとも単なる「不存在」になっていないことを先に確認する。
      const existing = await harness.appDb
        .prepare("SELECT id FROM projects WHERE id IN (?, ?) AND status = 'active' ORDER BY id")
        .bind("p-a2", "p-a-nonexistent")
        .all<{ id: string }>();
      expect(existing.results).toEqual([{ id: "p-a2" }]);
      const call = async (id: number, project_id: string) => {
        const r = await resultOf<{
          isError: boolean;
          structuredContent: { error: { code: string } };
          content: Array<{ type: string; text: string }>;
        }>(await index(harness, id, { project_id }), id);
        expect(r.isError).toBe(true);
        expect(r.structuredContent.error.code).toBe("not_found");
        expect(r.structuredContent).not.toHaveProperty("data");
        // クライアントが読む第2の表現にも、対象の ID や名前を含めない。
        for (const s of ["p-a2", "p-a-nonexistent", "Project A2", "Private fixture A2"]) {
          expect(JSON.stringify(r)).not.toContain(s);
        }
        return { structured: r.structuredContent, content: r.content };
      };
      expect(await call(7, "p-a2")).toEqual(await call(8, "p-a-nonexistent"));
    },
    timeout,
  );
});
