import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import type { DocumentWithAuthor } from "../src/documents/types";
import { createApp } from "../src/index";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const hookTimeout = 120_000;
const testTimeout = 60_000;
let harness: Harness;
let app: ReturnType<typeof createApp>;
let cookie: string;
let clock = Date.parse("2026-12-13T01:00:00.000Z");
let seq = 0;
type Doc = { document: DocumentWithAuthor };

async function api<T>(path: string, expected: number, method = "GET", body?: unknown): Promise<T> {
  clock += 1000;
  const response = await app.request(
    `${PUBLIC_ORIGIN}${path}`,
    {
      method,
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: PUBLIC_ORIGIN },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    harness.env,
  );
  const json = await response.json();
  expect(response.status, JSON.stringify(json)).toBe(expected);
  return json as T;
}

const seedTimestamp = "2026-12-13T00:00:00.000Z";

beforeAll(async () => {
  harness = await createHarness();
  app = createApp({ now: () => clock });

  const email = "favorite-test@example.com";
  const password = "owner-test-password-1234";
  const { user } = await createAuth(harness.env, { allowSignUp: true }).api.signUpEmail({
    body: { email, password, name: "Owner" },
  });

  const signIn = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(signIn.status).toBe(200);
  const session = signIn.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Secure-better-auth.session_token="));
  if (!session) {
    throw new Error("Missing session cookie");
  }
  cookie = session.split(";")[0] ?? "";

  const db = harness.appDb;
  await db.batch([
    db
      .prepare(
        `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
         VALUES ('owner', ?, 'Owner', ?, ?)`,
      )
      .bind(user.id, seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
         VALUES ('proj-1', 'Project One', '', 'active', 0, ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
  ]);
}, hookTimeout);

afterAll(async () => {
  await harness?.dispose();
}, hookTimeout);

function create(project = false): Promise<Doc> {
  return api<Doc>("/api/v1/documents", 201, "POST", {
    operation_id: `favorite-create-${++seq}`,
    title: "固定試験",
    content_md: "保持する本文",
    ...(project ? { project_id: "proj-1", doc_status: "canonical" } : {}),
  });
}
function favorite(id: string, expected_revision: number, is_favorite: boolean): Promise<Doc> {
  return api<Doc>(`/api/v1/documents/${id}/favorite`, 200, "POST", {
    expected_revision,
    is_favorite,
  });
}

describe("一覧ピン留め（AI 参照とは独立）", () => {
  test(
    "未所属ドラフトでもON/OFF、同値再送は版・時刻不変、古い版は同値でも409",
    async () => {
      const { document: orig } = await create();
      expect(orig.is_favorite).toBe(0);
      const on = (await favorite(orig.id, orig.revision, true)).document;
      expect(on).toMatchObject({
        id: orig.id,
        is_favorite: 1,
        is_pinned_context: 0,
        revision: orig.revision + 1,
        author: orig.author,
      });
      expect(Date.parse(on.updated_at)).toBeGreaterThan(Date.parse(orig.updated_at));
      const same = (await favorite(orig.id, on.revision, true)).document;
      expect(same).toEqual(on);
      const conflict = await api(`/api/v1/documents/${orig.id}/favorite`, 409, "POST", {
        expected_revision: orig.revision,
        is_favorite: true,
      });
      expect(conflict).toEqual({ error: "revision_conflict", current_revision: on.revision });
      const list = await api<{ documents: DocumentWithAuthor[] }>(
        "/api/v1/documents/unaffiliated",
        200,
      );
      expect(list.documents.find((d) => d.id === orig.id)?.is_favorite).toBe(1);
      const detail = await api<Doc>(`/api/v1/documents/${orig.id}`, 200);
      expect(detail.document.is_favorite).toBe(1);
      const off = (await favorite(orig.id, on.revision, false)).document;
      expect(off).toMatchObject({
        is_favorite: 0,
        is_pinned_context: 0,
        revision: on.revision + 1,
      });
      expect(Date.parse(off.updated_at)).toBeGreaterThan(Date.parse(on.updated_at));
    },
    testTimeout,
  );

  test(
    "同一IDの下書きを正本化しても、詳細と未所属一覧でお気に入りが保持される",
    async () => {
      const { document: draft } = await create();
      expect(draft).toMatchObject({ doc_status: "draft", is_favorite: 0 });
      const on = (await favorite(draft.id, draft.revision, true)).document;
      expect(on).toMatchObject({ id: draft.id, doc_status: "draft", is_favorite: 1 });

      const path = `/api/v1/documents/${draft.id}`;
      const promoted = (
        await api<Doc>(`${path}/promote`, 200, "POST", {
          expected_revision: on.revision,
        })
      ).document;
      const expected = { id: draft.id, doc_status: "canonical", is_favorite: 1 };
      expect(promoted).toMatchObject(expected);
      const detail = await api<Doc>(path, 200);
      expect(detail.document).toMatchObject(expected);
      const list = await api<{ documents: DocumentWithAuthor[] }>(
        "/api/v1/documents/unaffiliated",
        200,
      );
      expect(list.documents.find((doc) => doc.id === draft.id)).toMatchObject(expected);
    },
    testTimeout,
  );

  test(
    "プロジェクト正本でAI参照ONはfavoriteのON/OFFで不変。archive後は変更不可",
    async () => {
      const { document: orig } = await create(true);
      const path = `/api/v1/documents/${orig.id}`;
      const pinned = (
        await api<Doc>(`${path}/pinned`, 200, "POST", {
          expected_revision: orig.revision,
          is_pinned_context: true,
        })
      ).document;
      expect(pinned).toMatchObject({ is_favorite: 0, is_pinned_context: 1 });
      const on = (await favorite(orig.id, pinned.revision, true)).document;
      const off = (await favorite(orig.id, on.revision, false)).document;
      expect(on).toMatchObject({ is_favorite: 1, is_pinned_context: 1 });
      expect(off).toMatchObject({ is_favorite: 0, is_pinned_context: 1 });
      const again = (await favorite(orig.id, off.revision, true)).document;
      const list = await api<{ documents: DocumentWithAuthor[] }>(
        "/api/v1/projects/proj-1/documents",
        200,
      );
      expect(list.documents.find((d) => d.id === orig.id)?.is_favorite).toBe(1);
      const archived = (
        await api<Doc>(`${path}/archive`, 200, "POST", {
          expected_revision: again.revision,
        })
      ).document;
      expect(archived).toMatchObject({
        doc_status: "archived",
        is_favorite: 0,
        is_pinned_context: 0,
        content_md: orig.content_md,
        title: orig.title,
        revision: again.revision + 1,
      });
      expect(
        await api(`${path}/favorite`, 409, "POST", {
          expected_revision: archived.revision,
          is_favorite: true,
        }),
      ).toEqual({ error: "favorite_not_allowed" });
      expect((await api<Doc>(path, 200)).document).toMatchObject({
        is_favorite: 0,
        revision: archived.revision,
        updated_at: archived.updated_at,
      });
    },
    testTimeout,
  );

  test(
    "旧形式の作成応答の再生は作成時0、現在のDBの1を巻き戻さない",
    async () => {
      const operation_id = `favorite-legacy-${++seq}`;
      const input = { operation_id, title: "旧形式の応答" };
      const created = (await api<Doc>("/api/v1/documents", 201, "POST", input)).document;
      await favorite(created.id, created.revision, true);
      // 隔離harnessに限り、移行前のcreate_documentスナップショットを再現する。
      const change = await harness.appDb
        .prepare(
          "UPDATE operations SET response_json = json_remove(response_json, '$.document.is_favorite') WHERE app_user_id = ? AND operation_id = ?",
        )
        .bind("owner", operation_id)
        .run();
      expect(change.meta.changes).toBe(1);
      const replay = (await api<Doc>("/api/v1/documents", 200, "POST", input)).document;
      expect(replay).toMatchObject({ id: created.id, revision: created.revision, is_favorite: 0 });
      const fresh = (await api<Doc>(`/api/v1/documents/${created.id}`, 200)).document;
      expect(fresh).toMatchObject({ revision: created.revision + 1, is_favorite: 1 });
    },
    testTimeout,
  );

  test(
    "認証しない更新は拒否され文書も変化しない（隔離入口でのゲート）",
    async () => {
      const { document } = await create();
      const response = await app.request(
        `${PUBLIC_ORIGIN}/api/v1/documents/${document.id}/favorite`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: PUBLIC_ORIGIN },
          body: JSON.stringify({ expected_revision: document.revision, is_favorite: true }),
        },
        harness.env,
      );
      expect([401, 403]).toContain(response.status);
      const fresh = (await api<Doc>(`/api/v1/documents/${document.id}`, 200)).document;
      expect(fresh).toMatchObject({ revision: document.revision, is_favorite: 0 });
    },
    testTimeout,
  );

  test(
    "入力と未存在のエラー。通常の認証済みJSON経路で検証",
    async () => {
      const id = (await create()).document.id;
      for (const [payload, field, reason] of [
        [
          { expected_revision: 0, is_favorite: true },
          "expected_revision",
          "expected_positive_integer",
        ],
        [
          { expected_revision: 1.5, is_favorite: true },
          "expected_revision",
          "expected_positive_integer",
        ],
        [{ expected_revision: 1, is_favorite: 1 }, "is_favorite", "expected_boolean"],
      ] as const) {
        expect(await api(`/api/v1/documents/${id}/favorite`, 400, "POST", payload)).toEqual({
          error: "validation_error",
          details: [{ field, reason }],
        });
      }
      expect(
        await api("/api/v1/documents/00000000-0000-7000-8000-000000000001/favorite", 404, "POST", {
          expected_revision: 1,
          is_favorite: true,
        }),
      ).toEqual({ error: "document_not_found" });
    },
    testTimeout,
  );
});
