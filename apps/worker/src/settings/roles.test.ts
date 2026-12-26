import { Hono } from "hono";
import { Miniflare } from "miniflare";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AppEnv } from "../env";
import { readMemberRoleLabel } from "./members";
import { type RoleRow, registerRoleRoutes } from "./roles";

// 独立した架空D1のユーザー編集データのみ。実DB、実認証、ジョブ・接続・実行設定は使わない。
describe("role master ordinary editable data (isolated fixture)", () => {
  let fixture: Miniflare;
  let db: D1Database;
  let app: Hono<AppEnv>;
  const ts = "2026-01-01T00:00:00.000Z";

  beforeEach(async () => {
    fixture = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response(null); } };",
      d1Databases: ["APP_DB"],
    });
    db = (await fixture.getD1Database("APP_DB")) as unknown as D1Database;
    await db
      .prepare(
        `CREATE TABLE ai_members (
        id TEXT PRIMARY KEY, role_title TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      )`,
      )
      .run();
    await db
      .prepare(
        `CREATE TABLE roles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        prompt TEXT NOT NULL DEFAULT '', sort_order REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      )`,
      )
      .run();
    await db
      .prepare("ALTER TABLE ai_members ADD COLUMN role_id TEXT NULL REFERENCES roles(id)")
      .run();
    app = new Hono<AppEnv>();
    // 本番の入口ではなく独立したユーザー編集データ用ハンドラの試験。
    registerRoleRoutes(app, { now: () => Date.parse(ts) });
  });

  afterEach(async () => {
    await fixture?.dispose();
  });

  function request(path: string, method = "GET", body?: Record<string, unknown>) {
    return app.request(
      path,
      body === undefined
        ? { method }
        : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      { APP_DB: db } as AppEnv["Bindings"],
    );
  }

  async function create(name: string, extra: Record<string, unknown> = {}) {
    const response = await request("/api/v1/roles", "POST", { name, ...extra });
    expect(response.status).toBe(201);
    return ((await response.json()) as { role: RoleRow }).role;
  }

  test("create/list/reorder/update/delete, stored text preserved", async () => {
    const first = await create("  Label A  ", {
      description: "description A",
      prompt: "  stored note\n",
    });
    const second = await create("Label B");
    expect(first.name).toBe("Label A");
    expect(first.prompt).toBe("  stored note\n");
    expect(second.description).toBe("");
    expect(second.prompt).toBe("");
    expect(second.sort_order).toBe(first.sort_order + 1);
    const listed = (await (await request("/api/v1/roles")).json()) as { roles: RoleRow[] };
    expect(listed.roles.map((r) => r.id)).toEqual([first.id, second.id]);
    const edited = await request(`/api/v1/roles/${second.id}`, "PATCH", {
      name: "Label B2",
      sort_order: -1,
      prompt: "second stored note",
    });
    expect(edited.status).toBe(200);
    const changed = ((await edited.json()) as { role: RoleRow }).role;
    expect(changed).toMatchObject({
      id: second.id,
      name: "Label B2",
      sort_order: -1,
      prompt: "second stored note",
    });
    expect(changed.updated_at > second.updated_at).toBe(true);
    const reordered = (await (await request("/api/v1/roles")).json()) as { roles: RoleRow[] };
    expect(reordered.roles.map((r) => r.id)).toEqual([second.id, first.id]);
    await expect((await request(`/api/v1/roles/${first.id}`, "DELETE")).json()).resolves.toEqual({
      ok: true,
    });
    const left = (await (await request("/api/v1/roles")).json()) as { roles: RoleRow[] };
    expect(left.roles.map((r) => r.id)).toEqual([second.id]);
  });

  test("tie order uses ID, invalid input and missing ID returns existing error shapes", async () => {
    const a = await create("A");
    const b = await create("B");
    expect((await request(`/api/v1/roles/${a.id}`, "PATCH", { sort_order: 7 })).status).toBe(200);
    expect((await request(`/api/v1/roles/${b.id}`, "PATCH", { sort_order: 7 })).status).toBe(200);
    const sorted = (await (await request("/api/v1/roles")).json()) as { roles: RoleRow[] };
    expect(sorted.roles.map((r) => r.id)).toEqual([a.id, b.id].sort());
    const blank = await request("/api/v1/roles", "POST", { name: "  " });
    expect(blank.status).toBe(400);
    expect(await blank.json()).toEqual({
      error: "validation_error",
      details: [{ field: "name", reason: "expected_nonempty_string" }],
    });
    expect((await request("/api/v1/roles", "POST", { name: "bad", prompt: 10 })).status).toBe(400);
    expect((await request(`/api/v1/roles/${a.id}`, "PATCH", { name: "" })).status).toBe(400);
    expect((await request(`/api/v1/roles/${a.id}`, "PATCH", { sort_order: "7" })).status).toBe(400);
    expect((await request("/api/v1/roles/no-such-role", "PATCH", { name: "missing" })).status).toBe(
      404,
    );
    expect((await request("/api/v1/roles/no-such-role", "DELETE")).status).toBe(404);
  });

  test("role label lookup validates ordinary assignment and preserves null/omitted distinction", async () => {
    const role = await create("Display label", { prompt: "not read by the label helper" });
    expect(
      await readMemberRoleLabel(db, { role_id: role.id, role_title: "ignore this input" }),
    ).toEqual({ role_id: role.id, role_title: role.name });
    expect(await readMemberRoleLabel(db, { role_id: null, role_title: " my label " })).toEqual({
      role_id: null,
      role_title: "my label",
    });
    expect(await readMemberRoleLabel(db, { role_id: null })).toEqual({
      role_id: null,
      role_title: undefined,
    });
    expect(await readMemberRoleLabel(db, {})).toEqual({
      role_id: undefined,
      role_title: undefined,
    });
    await expect(readMemberRoleLabel(db, { role_id: "absent" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(readMemberRoleLabel(db, { role_id: 13 })).rejects.toMatchObject({ status: 400 });
  });

  test("deleting one role removes only its display label references", async () => {
    const a = await create("A");
    const b = await create("B");
    const add = (id: string, title: string, role: string | null) =>
      db
        .prepare("INSERT INTO ai_members(id, role_title, role_id, updated_at) VALUES (?, ?, ?, ?)")
        .bind(id, title, role, ts)
        .run();
    await add("a1", a.name, a.id);
    await add("a2", a.name, a.id);
    await add("b1", b.name, b.id);
    await add("legacy", "free text", null);
    expect((await request(`/api/v1/roles/${a.id}`, "DELETE")).status).toBe(200);
    const { results } = await db
      .prepare("SELECT id, role_id, role_title, updated_at FROM ai_members ORDER BY id")
      .all<{ id: string; role_id: string | null; role_title: string; updated_at: string }>();
    expect(results.map(({ id, role_id, role_title }) => ({ id, role_id, role_title }))).toEqual([
      { id: "a1", role_id: null, role_title: "" },
      { id: "a2", role_id: null, role_title: "" },
      { id: "b1", role_id: b.id, role_title: b.name },
      { id: "legacy", role_id: null, role_title: "free text" },
    ]);
    expect((results[0]?.updated_at ?? "") > ts).toBe(true);
    expect((results[1]?.updated_at ?? "") > ts).toBe(true);
    expect(results[2]?.updated_at).toBe(ts);
    expect(results[3]?.updated_at).toBe(ts);
  });

  test("sort_order accepts only safe integers", async () => {
    const role = await create("Order");
    for (const valid of [0, -1, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
      const response = await request(`/api/v1/roles/${role.id}`, "PATCH", { sort_order: valid });
      expect(response.status).toBe(200);
      expect(((await response.json()) as { role: RoleRow }).role.sort_order).toBe(valid);
    }
    for (const bad of [1.5, Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1]) {
      const response = await request(`/api/v1/roles/${role.id}`, "PATCH", { sort_order: bad });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "validation_error",
        details: [{ field: "sort_order", reason: "expected_safe_integer" }],
      });
    }
  });

  test("renaming one role syncs only linked members' role_title", async () => {
    const a = await create("A");
    const b = await create("B");
    const add = (id: string, title: string, role: string | null) =>
      db
        .prepare("INSERT INTO ai_members(id, role_title, role_id, updated_at) VALUES (?, ?, ?, ?)")
        .bind(id, title, role, ts)
        .run();
    await add("a1", a.name, a.id);
    await add("a2", a.name, a.id);
    await add("b1", b.name, b.id);
    await add("legacy", "free text", null);
    expect((await request(`/api/v1/roles/${b.id}`, "PATCH", { sort_order: 5 })).status).toBe(200);
    expect((await request(`/api/v1/roles/${a.id}`, "PATCH", { name: "A renamed" })).status).toBe(
      200,
    );
    const { results } = await db
      .prepare("SELECT id, role_id, role_title, updated_at FROM ai_members ORDER BY id")
      .all<{ id: string; role_id: string | null; role_title: string; updated_at: string }>();
    expect(results.map(({ id, role_id, role_title }) => ({ id, role_id, role_title }))).toEqual([
      { id: "a1", role_id: a.id, role_title: "A renamed" },
      { id: "a2", role_id: a.id, role_title: "A renamed" },
      { id: "b1", role_id: b.id, role_title: b.name },
      { id: "legacy", role_id: null, role_title: "free text" },
    ]);
    expect((results[0]?.updated_at ?? "") > ts).toBe(true);
    expect((results[1]?.updated_at ?? "") > ts).toBe(true);
    expect(results[2]?.updated_at).toBe(ts);
    expect(results[3]?.updated_at).toBe(ts);
  });

  test("creating a role when sort_order is at MAX_SAFE_INTEGER renumbers densely and preserves order", async () => {
    const first = await create("Upper bound");
    const patchedResponse = await request(`/api/v1/roles/${first.id}`, "PATCH", {
      sort_order: Number.MAX_SAFE_INTEGER,
    });
    expect(patchedResponse.status).toBe(200);
    const patched = ((await patchedResponse.json()) as { role: RoleRow }).role;
    expect(patched.sort_order).toBe(Number.MAX_SAFE_INTEGER);

    const secondResponse = await request("/api/v1/roles", "POST", { name: "After upper bound" });
    expect(secondResponse.status).toBe(201);
    const second = ((await secondResponse.json()) as { role: RoleRow }).role;
    expect(Number.isSafeInteger(second.sort_order)).toBe(true);

    const listed = (await (await request("/api/v1/roles")).json()) as { roles: RoleRow[] };
    expect(listed.roles.map((r) => r.id)).toEqual([first.id, second.id]);
    expect(listed.roles.every((r) => Number.isSafeInteger(r.sort_order))).toBe(true);
    expect(listed.roles.map((r) => r.sort_order)).toEqual([0, 1]);
    expect(listed.roles[0]?.updated_at).toBe(patched.updated_at);

    const thirdResponse = await request("/api/v1/roles", "POST", { name: "Third" });
    expect(thirdResponse.status).toBe(201);
    const third = ((await thirdResponse.json()) as { role: RoleRow }).role;
    expect(Number.isSafeInteger(third.sort_order)).toBe(true);
    const listedAfterThird = (await (await request("/api/v1/roles")).json()) as {
      roles: RoleRow[];
    };
    expect(listedAfterThird.roles.map((r) => r.id)).toEqual([first.id, second.id, third.id]);
    expect(listedAfterThird.roles.map((r) => r.sort_order)).toEqual([0, 1, 2]);
  });
});
