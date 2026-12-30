import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import { newId } from "../src/settings/members";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const initial = Date.parse("2026-12-01T00:00:00.000Z"),
  hookTimeout = 120000;
type Fixture = {
  projectId: string;
  providerId: string;
  providerKey: string;
  conversationId: string;
  members: [string, string];
};

describe("U-32 authenticated case writes and board views", () => {
  let harness: Harness;
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let appUserId: string;
  let clock = initial;

  const iso = () => new Date(clock).toISOString();
  const id = () => newId(clock);

  beforeAll(async () => {
    harness = await createHarness();
    app = createApp({ now: () => clock });
    const email = "u32-fixture@example.com";
    const password = "test-U32-board-password-1234";
    const auth = createAuth(harness.env, { allowSignUp: true });
    const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Commander" } });
    appUserId = id();
    await harness.appDb
      .prepare(
        `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
         VALUES (?, ?, 'Commander', ?, ?)`,
      )
      .bind(appUserId, user.id, iso(), iso())
      .run();

    const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    expect(response.status).toBe(200);
    const session = response.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Secure-better-auth.session_token="));
    if (!session) throw new Error("Missing Better Auth session cookie");
    cookie = session.split(";", 1).join("");
  }, hookTimeout);

  afterAll(async () => {
    await harness?.dispose();
  }, hookTimeout);

  beforeEach(() => {
    clock = initial;
  });

  function userReq(path: string, method: "GET" | "POST" | "PATCH", body?: object) {
    return app.request(
      `${PUBLIC_ORIGIN}${path}`,
      {
        method,
        headers: {
          Cookie: cookie,
          Origin: PUBLIC_ORIGIN,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      harness.env,
    );
  }

  async function seedFixture(): Promise<Fixture> {
    const db = harness.appDb;
    const projectId = id();
    const providerId = id();
    const providerKey = `codex-${providerId}`;
    const conversationId = id();
    const memberA = id();
    const memberB = id();
    const nowIso = iso();

    await db.batch([
      db
        .prepare(
          `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
           VALUES (?, 'Project B8', '', 'active', 0, ?, ?)`,
        )
        .bind(projectId, nowIso, nowIso),
      db
        .prepare(
          `INSERT INTO ai_providers (
             id, provider_key, display_name, adapter_type, is_enabled,
             supports_model_selection, supports_effort_selection, supports_custom_prompt,
             supports_usage_reporting, supports_server_session, created_at, updated_at
           ) VALUES (?, ?, 'Codex', 'codex_exec', 1, 1, 1, 1, 1, 1, ?, ?)`,
        )
        .bind(providerId, providerKey, nowIso, nowIso),
      db
        .prepare(
          `INSERT INTO ai_provider_models (
             id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled, sort_order
           ) VALUES (?, ?, 'gpt-5-codex', 'GPT-5 Codex', '["low","medium","high"]', 1, 1, 0)`,
        )
        .bind(id(), providerId),
      ...[
        [memberA, "Alpha", 10],
        [memberB, "Beta", 20],
      ].flatMap(([memberId, name, sortOrder]) => [
        db
          .prepare(
            `INSERT INTO ai_members (
               id, name, role_title, provider_id, default_model, default_effort, created_at, updated_at
             ) VALUES (?, ?, 'Worker', ?, 'gpt-5-codex', 'medium', ?, ?)`,
          )
          .bind(memberId, name, providerId, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO project_members (
               id, project_id, member_id, is_active, sort_order, created_at, updated_at
             ) VALUES (?, ?, ?, 1, ?, ?, ?)`,
          )
          .bind(id(), projectId, memberId, sortOrder, nowIso, nowIso),
      ]),
      db
        .prepare(
          `INSERT INTO conversations (id, scope_type, project_id, title, created_at, updated_at)
           VALUES (?, 'project_stream', ?, 'Main Stream', ?, ?)`,
        )
        .bind(conversationId, projectId, nowIso, nowIso),
    ]);

    return { projectId, providerId, providerKey, conversationId, members: [memberA, memberB] };
  }

  async function acceptJob(fixture: Fixture, memberId: string, content = "タスクを実行して") {
    const messageId = id();
    const res = await userReq(`/api/v1/conversations/${fixture.conversationId}/messages`, "POST", {
      message_id: messageId,
      content_md: content,
      recipients: [{ member_id: memberId }],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { job_ids: string[] };
    const jobId = body.job_ids[0];
    if (!jobId) throw new Error("Missing job_id");
    return { messageId, jobId };
  }

  const base = {
    title: "署名を確認",
    state: "awaiting_action",
    waiting_on: "self",
    condition_kind: "event",
    condition_text: "返信が届く",
  };
  async function post(path: string, body: object) {
    return userReq(path, "POST", body);
  }
  test("writes are session gated, conditional and replayable; invalid inputs do not create a row", async () => {
    const op = id(),
      input = { ...base, operation_id: op };
    const anon = await app.request(
      PUBLIC_ORIGIN + "/api/v1/cases",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: PUBLIC_ORIGIN },
        body: JSON.stringify(input),
      },
      harness.env,
    );
    expect(anon.status).toBe(401);
    expect((await post("/api/v1/cases", { ...input, condition_text: "two\nlines" })).status).toBe(
      400,
    );
    expect((await post("/api/v1/cases", { ...input, member_id: "missing" })).status).toBe(400);
    const res = await post("/api/v1/cases", input);
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; revision: number };
    expect(created.revision).toBe(1);
    expect(await (await post("/api/v1/cases", input)).json()).toEqual(created);
    expect((await post("/api/v1/cases", { ...input, title: "different" })).status).toBe(409);
    const path = "/api/v1/cases/" + created.id,
      patch = { operation_id: id(), base_revision: 1, title: "改題" };
    expect((await userReq(path, "PATCH", patch)).status).toBe(200);
    expect((await userReq(path, "PATCH", patch)).status).toBe(200);
    expect(
      (await userReq(path, "PATCH", { ...patch, operation_id: id(), title: "stale" })).status,
    ).toBe(409);
    expect(
      (await post(path + "/state", { operation_id: id(), base_revision: 2, state: "completed" }))
        .status,
    ).toBe(200);
    expect(
      await harness.appDb
        .prepare("SELECT revision,state,title FROM board_cases WHERE id=?")
        .bind(created.id)
        .first(),
    ).toEqual({ revision: 3, state: "completed", title: "改題" });
  }, 60000);
  async function referencedCase() {
    const projectId = id();
    await harness.appDb
      .prepare("INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,?,?)")
      .bind(projectId, "revision fixture", iso(), iso())
      .run();
    const res = await post("/api/v1/cases", { ...base, operation_id: id(), project_id: projectId });
    expect(res.status).toBe(201);
    const { id: caseId, revision } = (await res.json()) as { id: string; revision: number };
    expect(revision).toBe(1);
    const path = "/api/v1/cases/" + caseId;
    const row = () =>
      harness.appDb
        .prepare("SELECT project_id,revision FROM board_cases WHERE id=?")
        .bind(caseId)
        .first();
    return { projectId, caseId, path, row };
  }

  test("deleting a referenced project retains the case, rejects the stale PATCH, and accepts its current revision", async () => {
    const { projectId, caseId, path, row } = await referencedCase();
    await harness.appDb.prepare("DELETE FROM projects WHERE id=?").bind(projectId).run();
    expect(await row()).toEqual({ project_id: null, revision: 2 });
    const patch = (revision: number) =>
      userReq(path, "PATCH", {
        operation_id: id(),
        base_revision: revision,
        title: "確認後の改題",
      });
    const conflict = await patch(1);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ current_revision: 2 });
    const ok = await patch(2);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id: caseId, revision: 3 });
    expect(await row()).toEqual({ project_id: null, revision: 3 });
  }, 60000);

  test("an explicit PATCH clearing a reference advances the stored revision exactly once", async () => {
    const { caseId, path, row } = await referencedCase();
    const ok = await userReq(path, "PATCH", {
      operation_id: id(),
      base_revision: 1,
      project_id: null,
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id: caseId, revision: 2 });
    expect(await row()).toEqual({ project_id: null, revision: 2 });
  }, 60000);

  test("project and cross-project sections include null associations and count precisely the four action states", async () => {
    const project = id(),
      other = id();
    for (const pid of [project, other])
      await harness.appDb
        .prepare("INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,?,?)")
        .bind(pid, "U32 " + pid, iso(), iso())
        .run();
    for (const state of [
      "awaiting_action",
      "failed",
      "stopped",
      "review",
      "working",
      "completed",
      "cancelled",
    ]) {
      expect(
        (await post("/api/v1/cases", { ...base, operation_id: id(), project_id: project, state }))
          .status,
      ).toBe(201);
    }
    const extra = (await (
      await post("/api/v1/cases", { ...base, operation_id: id(), project_id: null })
    ).json()) as { id: string };
    expect(
      (await post("/api/v1/cases", { ...base, operation_id: id(), project_id: other })).status,
    ).toBe(201);
    type Result = {
      action_required_total: number;
      sections: {
        section: string;
        cards: { card_key: string; project_id: string | null; card_type: string }[];
      }[];
    };
    const pj = (await (
      await userReq("/api/v1/projects/" + project + "/board", "GET")
    ).json()) as Result;
    expect(pj.sections.map((b) => b.section)).toEqual([
      "awaiting_action",
      "failed",
      "stopped",
      "review",
      "working",
      "completed",
    ]);
    expect(pj.sections.map((b) => b.cards.length)).toEqual([1, 1, 1, 1, 1, 2]);
    expect(pj.action_required_total).toBe(4);
    const all = (await (await userReq("/api/v1/board", "GET")).json()) as Result;
    expect(all.sections[0]!.cards).toContainEqual(
      expect.objectContaining({ card_key: extra.id, card_type: "case", project_id: null }),
    );
    expect(all.action_required_total).toBe(
      all.sections.slice(0, 4).reduce((n, b) => n + b.cards.length, 0),
    );
  }, 60000);
  test("real project entry keeps legacy groups while showing current job section", async () => {
    const fixture = await seedFixture(),
      { jobId } = await acceptJob(fixture, fixture.members[0], "U-32 確認用");
    for (const [status, section] of [
      ["waiting_approval", "awaiting_action"],
      ["failed", "failed"],
      ["unresumable", "stopped"],
      ["manual_review", "review"],
      ["running", "working"],
      ["handoff", "working"],
      ["queued", "working"],
      ["completed", "completed"],
      ["cancelled", "completed"],
    ] as const) {
      await harness.appDb
        .prepare("UPDATE ai_jobs SET status=? WHERE id=?")
        .bind(status, jobId)
        .run();
      const body = (await (
        await userReq("/api/v1/projects/" + fixture.projectId + "/board", "GET")
      ).json()) as {
        action_required_total: number;
        sections: { section: string; cards: { card_key: string }[] }[];
      };
      expect(
        body.sections.find((b) => b.section === section)?.cards.some((c) => c.card_key === jobId),
      ).toBe(true);
      expect(body.action_required_total).toBe(
        section === "working" || section === "completed" ? 0 : 1,
      );
    }
  }, 60000);
});
