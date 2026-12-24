/**
 * E: read_context の版固定・ページ分割。実接続ではなく test/harness の
 * 一時 APP_DB だけを仕込む。秘密、プロジェクト、会話、文書はすべて架空。
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const secret = "mcp-secret-e1";
const t0 = "2026-12-23T00:00:00.000Z";
const t1 = "2026-12-23T00:00:01.000Z";
const hookTimeout = 120_000;
const testTimeout = 60_000;
const project = "p-e1";
const member = "m-e1";
const conversation = "conv-e1";
const docId = "doc-e1";
const original = Array.from(
  { length: 30 },
  (_, i) => "line-" + String(i + 1).padStart(2, "0") + "\n",
).join("");
const replacement = "E版2のみ\n";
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
  const provider = "prov-e";
  await insert(db, "ai_providers", {
    ...ts,
    id: provider,
    provider_key: "fixture-e-provider",
    display_name: "Fixture E",
    adapter_type: "gemini_agy",
    is_enabled: 1,
    supports_model_selection: 1,
    supports_effort_selection: 1,
    supports_custom_prompt: 1,
  });
  for (const n of [1, 2]) {
    const slug = "model-e" + n;
    await insert(db, "ai_provider_models", {
      id: slug,
      provider_id: provider,
      model_slug: slug,
      display_name: "Model E" + n,
      is_default: n === 1 ? 1 : 0,
      is_enabled: 1,
      allowed_efforts_json: "[]",
      sort_order: n,
    });
  }
  await insert(db, "ai_members", {
    ...ts,
    id: member,
    name: "Member E",
    provider_id: provider,
    default_model: "model-e1",
    default_effort: null,
    default_custom_prompt: null,
    is_archived: 0,
  });
  await insert(db, "projects", {
    ...ts,
    id: project,
    name: "Project E",
    status: "active",
  });
  await insert(db, "project_members", {
    ...ts,
    id: "assignment-e1",
    project_id: project,
    member_id: member,
    is_active: 1,
    override_model: null,
    override_effort: null,
    override_custom_prompt: null,
    project_prompt_append: null,
  });
  await insert(db, "mcp_connections", {
    ...ts,
    id: "conn-e1",
    display_name: "Connection E",
    member_id: member,
    qualification: "viewer",
    status: "active",
    include_main: 0,
    secret_hash_current: sha(secret),
  });
  await insert(db, "mcp_connection_project_grants", {
    ...ts,
    id: "grant-e1",
    connection_id: "conn-e1",
    project_id: project,
    is_active: 1,
    revoked_at: null,
  });
  // doc-e15 は RM-15 専用。RM-10 の更新失敗や実行順に依存しない。
  for (const id of [docId, "doc-e15"]) {
    await insert(db, "documents", {
      ...ts,
      id,
      project_id: project,
      doc_kind: "project_note",
      title: "Fixture " + id,
      author_type: "user",
      doc_status: "canonical",
      revision: 1,
      is_pinned_context: id === docId ? 1 : 0,
      content_md: original,
    });
  }
  await insert(db, "conversations", {
    ...ts,
    id: conversation,
    project_id: project,
    scope_type: "project_stream",
    title: "Conversation E",
    last_server_seq: 60,
    last_turn_seq: 30,
    last_message_at: t0,
  });
  for (let turn = 1; turn <= 30; turn++) {
    for (const isUser of [true, false]) {
      const seq = 2 * turn - (isUser ? 1 : 0);
      await insert(db, "messages", {
        ...ts,
        id: "msg-e-" + seq,
        conversation_id: conversation,
        project_id: project,
        server_seq: seq,
        turn_seq: turn,
        sender_type: isUser ? "user" : "ai_member",
        sender_member_id: isUser ? null : member,
        delivery_status: isUser ? "accepted" : "completed",
        content_md: (isUser ? "E質問" : "E応答") + turn,
      });
    }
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
async function read(h: Harness, args: Obj) {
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
  expect(body).toMatchObject({
    principal: { member_id: member, qualification: "viewer" },
    observed_at: expect.any(String),
    snapshot: { snapshot_id: expect.any(String), objects: expect.any(Array) },
  });
  expect(body).toHaveProperty("data");
  expect(body).toHaveProperty("next_cursor");
  return body;
}

function snapshotChanged(result: Obj, forbidden: readonly string[] = []) {
  expect(result.isError).toBe(true);
  const failure = obj(result.structuredContent);
  expect(obj(failure.error).code).toBe("snapshot_changed");
  expect(failure).not.toHaveProperty("data");
  expect(failure).not.toHaveProperty("content_md");
  // 同じ失敗がテキスト形式でも返る。構造化側だけを見て本文混入を見逃さない。
  expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);
  if (!Array.isArray(result.content)) throw new Error("expected MCP content");
  expect(JSON.parse(string(obj(result.content[0]).text))).toEqual(failure);
  const wire = JSON.stringify(result);
  for (const marker of forbidden) expect(wire).not.toContain(marker);
}

function doc(document_id: string, expected_revision: number) {
  return { kind: "document", document_id, expected_revision };
}
function bundle(pins: Obj = {}) {
  return { subject: { kind: "project_bundle", project_id: project, ...pins } };
}

describe("MCP 読み口 E: 文書・設定の版固定とページの復元", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb);
  }, hookTimeout);
  afterAll(async () => {
    if (h) await h.dispose();
  }, hookTimeout);

  it(
    "RM-10: 更新前の版では新旧どちらの本文も返さない",
    async () => {
      const first = success(await read(h, { subject: doc(docId, 1) }));
      expect(first.data).toMatchObject({
        id: docId,
        project_id: project,
        source: "app_db_canonical",
        revision: 1,
        content_md: original,
        sha256: sha(original),
        total_lines: 30,
        next_start_line: null,
      });
      await h.appDb
        .prepare("UPDATE documents SET revision=2, content_md=?, updated_at=? WHERE id=?")
        .bind(replacement, t1, docId)
        .run();
      snapshotChanged(await read(h, { subject: doc(docId, 1) }), ["line-", "E版2のみ"]);
      const current = success(await read(h, { subject: doc(docId, 2) }));
      expect(current.data).toMatchObject({
        id: docId,
        project_id: project,
        revision: 2,
        updated_at: t1,
        content_md: replacement,
        sha256: sha(replacement),
        total_lines: 1,
        next_start_line: null,
      });
    },
    testTimeout,
  );

  it(
    "RM-11: 実効モデルの変更だけで旧 config_hash と旧版がそれぞれ拒否される",
    async () => {
      const before = obj(success(await read(h, bundle())).data);
      expect(before).toMatchObject({
        source: "operational",
        project: { id: project },
        member: { id: member },
        settings: { model: "model-e1" },
      });
      const h1 = string(obj(before.settings).config_hash);
      const v1 = string(before.version);
      // 版の変化をモデル変更に帰属させるため、時刻など他の列には触れない。
      await h.appDb
        .prepare("UPDATE project_members SET override_model=? WHERE project_id=? AND member_id=?")
        .bind("model-e2", project, member)
        .run();
      const after = obj(success(await read(h, bundle())).data);
      expect(after).toMatchObject({ settings: { model: "model-e2" } });
      const h2 = string(obj(after.settings).config_hash);
      const v2 = string(after.version);
      expect(h2).not.toBe(h1);
      expect(v2).not.toBe(v1);
      snapshotChanged(await read(h, bundle({ expected_config_hash: h1 })), [
        "model-e1",
        "model-e2",
      ]);
      snapshotChanged(await read(h, bundle({ expected_version: v1 })), ["model-e1", "model-e2"]);
      // 常に拒否する実装を通さないため、新しい両方の指定は通ることも確認。
      const valid = success(
        await read(h, bundle({ expected_config_hash: h2, expected_version: v2 })),
      );
      expect(valid.data).toMatchObject({
        settings: { model: "model-e2", config_hash: h2 },
        version: v2,
      });
    },
    testTimeout,
  );

  it(
    "RM-15: 文書の次行を辿り、最終改行も含む同じ版の30行を復元する",
    async () => {
      let start = 1;
      const chunks: string[] = [];
      let snapshot: string | undefined;
      let finished = false;
      for (let n = 0; n < 30; n++) {
        const env = success(
          await read(h, {
            subject: doc("doc-e15", 1),
            part: { start_line: start, line_limit: 10 },
          }),
        );
        const sid = string(obj(env.snapshot).snapshot_id);
        snapshot ??= sid;
        expect(sid).toBe(snapshot);
        const data = obj(env.data);
        expect(data).toMatchObject({
          id: "doc-e15",
          project_id: project,
          source: "app_db_canonical",
          revision: 1,
          sha256: sha(original),
          total_lines: 30,
          start_line: start,
        });
        const count = data.line_count;
        if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 10) {
          throw new Error("invalid document page size: " + String(count));
        }
        const next = start + count;
        expect(next).toBeLessThanOrEqual(31);
        const part = string(data.content_md);
        expect(part).toBe(
          Array.from(
            { length: count },
            (_, j) => "line-" + String(start + j).padStart(2, "0") + "\n",
          ).join(""),
        );
        chunks.push(part);
        if (data.next_start_line === null) {
          expect(next).toBe(31);
          finished = true;
          break;
        }
        expect(data.next_start_line).toBe(next);
        if (typeof data.next_start_line !== "number") throw new Error("invalid next line");
        start = data.next_start_line;
      }
      expect(finished).toBe(true);
      expect(chunks.length).toBeGreaterThanOrEqual(3);
      expect(chunks.join("")).toBe(original);
    },
    testTimeout,
  );

  it(
    "RM-15: 会話の上端を初回で固定し、次カーソルから確定60発言を一度ずつ復元する",
    async () => {
      const rows: Obj[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let through: number | undefined;
      let snapshot: string | undefined;
      let finished = false;
      for (let n = 0; n < 60; n++) {
        const env = success(
          await read(h, {
            subject: {
              kind: "conversation",
              conversation_id: conversation,
              ...(through === undefined ? {} : { through_server_seq: through }),
            },
            page: { limit: 25, ...(cursor === undefined ? {} : { cursor }) },
          }),
        );
        const data = obj(env.data);
        expect(data).toMatchObject({
          kind: "conversation",
          source: "app_db_canonical",
          conversation_id: conversation,
          through_server_seq: 60,
        });
        if (typeof data.through_server_seq !== "number") throw new Error("missing upper bound");
        through ??= data.through_server_seq;
        const sid = string(obj(env.snapshot).snapshot_id);
        snapshot ??= sid;
        expect(sid).toBe(snapshot);
        if (!Array.isArray(data.messages)) throw new Error("missing message list");
        expect(data.messages.length).toBeGreaterThan(0);
        expect(data.messages.length).toBeLessThanOrEqual(25);
        rows.push(...data.messages.map(obj));
        expect(rows.length).toBeLessThanOrEqual(60);
        if (env.next_cursor === null) {
          finished = true;
          break;
        }
        cursor = string(env.next_cursor);
        expect(seenCursors.has(cursor)).toBe(false);
        seenCursors.add(cursor);
      }
      expect(finished).toBe(true);
      expect(seenCursors.size).toBeGreaterThanOrEqual(2);
      expect(rows.map((row) => row.server_seq)).toEqual(
        Array.from({ length: 60 }, (_, i) => i + 1),
      );
      for (const [index, row] of rows.entries()) {
        const seq = index + 1;
        const turn = Math.ceil(seq / 2);
        const isUser = seq % 2 === 1;
        expect(row).toMatchObject({
          id: "msg-e-" + seq,
          turn_seq: turn,
          sender_type: isUser ? "user" : "ai_member",
          sender_member_id: isUser ? null : member,
          content_md: (isUser ? "E質問" : "E応答") + turn,
        });
      }
    },
    testTimeout,
  );
});
