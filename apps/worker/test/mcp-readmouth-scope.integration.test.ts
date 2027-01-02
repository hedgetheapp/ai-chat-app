import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const secret = "mcp-secret-b1"; // このファイルの Miniflare fixture 専用
const t = "2026-12-23T00:00:00.000Z";
const revoked = "2026-12-23T00:05:00.000Z";
const allTypes = ["project", "conversation", "document", "member_settings", "task"];
const timeout = 60_000;
let h: Harness;
let seq = 0;

type Value = string | number | null;
type Row = Record<string, Value>;
type Item = { type: string; id: string; project_id?: string | null };
type Data = { scope: { projects: { id: string }[]; include_main: boolean }; items: Item[] };
type ToolResult =
  | { isError: false; structuredContent: { data: Data; next_cursor: string | null } }
  | { isError: true; structuredContent: { error: { code: string } } };
type JsonReply = { jsonrpc: "2.0"; id: number; result: ToolResult };

async function getIndex(project?: string): Promise<ToolResult> {
  const id = ++seq;
  const response = await h.dispatchFetch(`${PUBLIC_ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "get_index",
        arguments: {
          object_types: allTypes,
          limit: 100,
          ...(project === undefined ? {} : { project_id: project }),
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  const reply = (await response.json()) as JsonReply;
  expect(reply.jsonrpc).toBe("2.0");
  expect(reply.id).toBe(id);
  expect(reply).not.toHaveProperty("error");
  expect(reply.result).toBeDefined();
  return reply.result;
}

async function page(project?: string) {
  const result = await getIndex(project);
  expect(result.isError).toBe(false);
  if (result.isError)
    throw new Error(`予期しない道具エラー: ${result.structuredContent.error.code}`);
  // ページ欠落を「非表示」とみなさない。
  expect(result.structuredContent.next_cursor).toBeNull();
  return result.structuredContent.data;
}

async function expectNotFound(project: string) {
  const result = await getIndex(project);
  expect(result.isError).toBe(true);
  if (!result.isError) throw new Error("範囲外 project_id の指定が成功した");
  expect(result.structuredContent.error.code).toBe("not_found");
  expect(result.structuredContent).not.toHaveProperty("data");
}

type Table =
  | "app_users"
  | "ai_providers"
  | "ai_provider_models"
  | "ai_members"
  | "projects"
  | "project_members"
  | "conversations"
  | "documents"
  | "tasks"
  | "mcp_connections"
  | "mcp_connection_project_grants";
type Col = { name: string; type: string; notnull: number; pk: number; dflt_value: string | null };

// 旧基盤の列は 0008 の資料に全定義がない。試験が判定する列は必ず指定し、
// fixture のラベル等だけを実マイグレーションで補う。DB制約を外したり、
// 初期化失敗を skip / 空の検索結果に読み替えたりしない。
async function seed(table: Table, tag: string, required: Row, labels: Row = {}) {
  const db = h.appDb;
  const { results: cols } = await db.prepare(`PRAGMA table_info(${table})`).all<Col>();
  const names = new Set(cols.map((c) => c.name));
  if (names.size === 0) throw new Error(`fixture: missing table ${table}`);
  for (const key of Object.keys(required)) {
    if (!names.has(key)) throw new Error(`fixture: missing ${table}.${key}`);
  }
  const schema = await db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
    .bind(table)
    .first<{ sql: string }>();
  if (!schema) throw new Error(`fixture: missing schema ${table}`);
  const vals: Row = { ...required };
  for (const col of cols) {
    const k = col.name;
    if (k in vals) continue;
    if (labels[k] !== undefined) {
      vals[k] = labels[k];
      continue;
    }
    if (k === "created_at" || k === "updated_at") {
      vals[k] = t;
      continue;
    }
    if (col.dflt_value !== null || (!col.notnull && !col.pk)) continue;
    if (!/^[a-z_][a-z0-9_]*$/i.test(k)) throw new Error(`fixture: unexpected column ${k}`);
    // デフォルトのない旧基盤の表示・分類列だけ。認可に効く列は required に固定。
    const declared = new RegExp(`\\b${k}\\s+IN\\s*\\(\\s*'([^']+)'`, "i").exec(schema.sql)?.[1];
    if (declared !== undefined) vals[k] = declared;
    else if (k === "id" || /(?:slug|name|label|title|key|code)$/.test(k)) vals[k] = tag;
    else if (/(?:body|content|description|prompt)(?:_md|_text|_markdown)?$/.test(k))
      vals[k] = "scope fixture";
    else if (k === "doc_kind") vals[k] = "note";
    else if (k === "content_format" || k === "body_format") vals[k] = "markdown";
    else if (k.endsWith("_json")) vals[k] = k.includes("effort") ? "[]" : "{}";
    else if (/^(?:revision|version|sort_order|position)$/.test(k)) vals[k] = 1;
    else if (/^(?:is_|supports_|last_.*seq)/.test(k)) vals[k] = 0;
    else throw new Error(`fixture: supply required ${table}.${k} explicitly`);
  }
  const keys = Object.keys(vals);
  const query = `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`;
  const inserted = await db
    .prepare(query)
    .bind(...keys.map((key) => vals[key]))
    .run();
  // D1 counts the document's AFTER INSERT history row as well as the
  // document itself. Keep the exact expectation for all other seed tables.
  expect(inserted.meta.changes, `seed ${table} ${tag}`).toBe(table === "documents" ? 2 : 1);
  if (table === "documents") {
    const current = await db
      .prepare("SELECT revision, title, content_md, author_type FROM documents WHERE id = ?")
      .bind(vals.id)
      .first<Row>();
    expect(current).not.toBeNull();
    const { results } = await db
      .prepare(
        "SELECT revision, title, content_md, author_type FROM document_revisions WHERE document_id = ?",
      )
      .bind(vals.id)
      .all<Row>();
    expect(results).toEqual([current]);
  }
}

const userLabels = {
  created_by_user_id: "user-b",
  updated_by_user_id: "user-b",
  app_user_id: "user-b",
  created_by_app_user_id: "user-b",
  updated_by_app_user_id: "user-b",
};
function project(id: string) {
  return seed(
    "projects",
    id,
    { id, name: id, status: "active" },
    { ...userLabels, description: id },
  );
}
function memberProject(memberId: string, projectId: string) {
  return seed(
    "project_members",
    `${memberId}-${projectId}`,
    {
      project_id: projectId,
      member_id: memberId,
      is_active: 1,
    },
    userLabels,
  );
}
function grant(projectId: string) {
  return seed("mcp_connection_project_grants", projectId, {
    id: `grant-b-${projectId}`,
    connection_id: "conn-b1",
    project_id: projectId,
    is_active: 1,
    revoked_at: null,
    created_at: t,
    updated_at: t,
  });
}
function doc(id: string, projectId: string | null, status: string, n: number) {
  return seed(
    "documents",
    id,
    {
      id,
      title: id,
      project_id: projectId,
      doc_status: status,
      author_type: "user",
      updated_at: `2026-12-23T00:00:0${n}.000Z`,
    },
    { ...userLabels, is_pinned_context: 0, revision: 1 },
  );
}
async function seedBase() {
  await seed("app_users", "user-b", {
    id: "user-b",
    auth_subject_id: "subject-b",
    display_name: "Fixture B",
  });
  await seed("ai_providers", "prov-b", {
    id: "prov-b",
    provider_key: "fixture-rm-b",
    display_name: "Fixture B Provider",
    adapter_type: "gemini_agy",
    supports_model_selection: 0,
    supports_effort_selection: 0,
    supports_custom_prompt: 0,
  });
  await seed(
    "ai_provider_models",
    "model-b",
    {
      provider_id: "prov-b",
      model_slug: "model-b",
      is_default: 1,
      is_enabled: 1,
    },
    { sort_order: 1, allowed_efforts_json: "[]" },
  );
  for (const id of ["m-b1", "m-b2"]) {
    await seed(
      "ai_members",
      id,
      { id, name: id, provider_id: "prov-b", is_archived: 0 },
      {
        ...userLabels,
        default_model: "model-b",
      },
    );
  }
  await project("p-b1");
  await project("p-b2");
  await memberProject("m-b1", "p-b1");
  await memberProject("m-b2", "p-b2");
  await seed("mcp_connections", "conn-b1", {
    id: "conn-b1",
    display_name: "scope B",
    member_id: "m-b1",
    qualification: "viewer",
    status: "active",
    include_main: 0,
    secret_hash_current: createHash("sha256").update(secret, "utf8").digest("hex"),
  });
  await grant("p-b1");
  for (const n of [1, 2]) {
    const id = `conv-b${n}`;
    await seed(
      "conversations",
      id,
      {
        id,
        title: id,
        scope_type: "project_stream",
        project_id: `p-b${n}`,
        is_archived: 0,
      },
      { ...userLabels, last_message_at: `2026-12-23T00:00:0${n}.000Z` },
    );
  }
  await doc("doc-b1-canonical", "p-b1", "canonical", 1);
  await doc("doc-b1-draft", "p-b1", "draft", 2);
  await doc("doc-b2", "p-b2", "canonical", 3);
  await doc("doc-b4-standalone", null, "canonical", 4);
  await seed(
    "tasks",
    "task-b2",
    {
      id: "task-b2",
      title: "task-b2",
      project_id: "p-b2",
      owner_type: "user",
      owner_member_id: null,
    },
    { ...userLabels, owner_user_id: "user-b", owner_app_user_id: "user-b" },
  );
}

function scopeIds(data: Data) {
  return data.scope.projects.map((p) => p.id).sort();
}
function includesItem(data: Data, type: string, id: string) {
  expect(data.items).toContainEqual(expect.objectContaining({ type, id }));
}

describe("読み口 /mcp: RM-05・RM-06", () => {
  beforeAll(async () => {
    h = await createHarness();
    await seedBase();
  }, timeout);
  afterAll(async () => {
    await h?.dispose();
  }, timeout);

  it(
    "RM-05: conn-b1 は p-b1 の会話・正本を含むが、範囲外・下書き・単独文書を含まない",
    async () => {
      const data = await page();
      expect(scopeIds(data)).toEqual(["p-b1"]);
      expect(data.scope.include_main).toBe(false);
      includesItem(data, "conversation", "conv-b1");
      includesItem(data, "document", "doc-b1-canonical");
      const ids = data.items.map((i) => i.id);
      for (const hidden of ["conv-b2", "doc-b2", "task-b2", "doc-b1-draft", "doc-b4-standalone"]) {
        expect(ids).not.toContain(hidden);
      }
      expect(data.items.some((i) => i.project_id === "p-b2")).toBe(false);
    },
    timeout,
  );

  it(
    "RM-05: 範囲外の p-b2 を明示しても not_found",
    async () => {
      await expectNotFound("p-b2");
    },
    timeout,
  );

  const transitions = [
    [
      "配属無効化",
      "UPDATE project_members SET is_active=0 WHERE project_id='p-b6' AND member_id='m-b1' AND is_active=1",
    ],
    [
      "プロジェクトのアーカイブ",
      "UPDATE projects SET status='archived' WHERE id='p-b6' AND status='active'",
    ],
    [
      "付与の取消",
      `UPDATE mcp_connection_project_grants SET is_active=0, revoked_at='${revoked}', updated_at='${revoked}'
       WHERE connection_id='conn-b1' AND project_id='p-b6' AND is_active=1 AND revoked_at IS NULL`,
    ],
  ] as const;
  for (const [name, sql] of transitions) {
    it(
      `RM-06: ${name}は同じ接続の次の読取りから反映される`,
      async () => {
        // 各ケースでは必ず他の二条件を有効にしてから、この一条件だけを変える。
        await project("p-b6");
        try {
          await memberProject("m-b1", "p-b6");
          await grant("p-b6");
          await doc("doc-b6", "p-b6", "canonical", 6);
          const before = await page();
          expect(scopeIds(before)).toEqual(["p-b1", "p-b6"]);
          includesItem(before, "project", "p-b6");
          includesItem(before, "document", "doc-b6");
          includesItem(await page("p-b6"), "document", "doc-b6");

          expect((await h.appDb.prepare(sql).run()).meta.changes).toBe(1);
          const after = await page();
          expect(scopeIds(after)).toEqual(["p-b1"]);
          includesItem(after, "document", "doc-b1-canonical");
          expect(
            after.items.some(
              (i) => i.id === "p-b6" || i.id === "doc-b6" || i.project_id === "p-b6",
            ),
          ).toBe(false);
          await expectNotFound("p-b6");
        } finally {
          // 単独実行・順番入替でも独立。fixture の子→親の順で後始末する。
          const db = h.appDb;
          await db.batch([
            db.prepare("DELETE FROM documents WHERE id='doc-b6'"),
            db.prepare("DELETE FROM mcp_connection_project_grants WHERE id='grant-b-p-b6'"),
            db.prepare("DELETE FROM project_members WHERE project_id='p-b6' AND member_id='m-b1'"),
            db.prepare("DELETE FROM projects WHERE id='p-b6'"),
          ]);
        }
      },
      timeout,
    );
  }
});
