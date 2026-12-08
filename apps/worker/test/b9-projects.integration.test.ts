import { afterAll, beforeAll, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const projectsPath = "/api/v1/projects";
const membersPath = "/api/v1/members";
const timestamp = "2026-01-01T00:00:00.000Z";
let harness: Harness;
let cookie: string;

beforeAll(async () => {
  harness = await createHarness();
  const email = "b9-projects@example.com";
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
      .bind(user.id, timestamp, timestamp),
    db
      .prepare(
        `INSERT INTO ai_providers
           (id, provider_key, display_name, adapter_type, supports_model_selection,
            supports_effort_selection, supports_custom_prompt, created_at, updated_at)
         VALUES ('test', 'test', 'Test provider', 'test', 1, 1, 1, ?, ?)`,
      )
      .bind(timestamp, timestamp),
    db.prepare(
      `INSERT INTO ai_provider_models
         (id, provider_id, model_slug, display_name, is_default, allowed_efforts_json)
       VALUES ('base-model', 'test', 'base', 'Base', 1, '["low","high"]'),
              ('alternate-model', 'test', 'alternate', 'Alternate', 0, '["low","high"]'),
              ('high-model', 'test', 'high-only', 'High only', 0, '["high"]')`,
    ),
  ]);
}, 120_000);

afterAll(async () => {
  await harness?.dispose();
}, 120_000);

async function api<T = unknown>(
  path: string,
  status: number,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}${path}`, {
    method,
    headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  expect(response.status, JSON.stringify(json)).toBe(status);
  return json as T;
}

type Project = { id: string; conversation_id: string; updated_at: string };
type Assignment = {
  id: string;
  member_id: string;
  sort_order: number;
  is_active: number;
  updated_at: string;
};

test("作成したプロジェクトに初期会話があり、アーカイブ後も会話が保持される", async () => {
  const project = await api<Project>(projectsPath, 201, "POST", {
    name: "新規プロジェクト",
    description: "概要",
    sort_order: 10,
  });
  const projectPath = `${projectsPath}/${project.id}`;
  const loadConversation = () =>
    harness.appDb
      .prepare("SELECT * FROM conversations WHERE id = ?")
      .bind(project.conversation_id)
      .first();

  const conversation = await loadConversation();
  expect(conversation).toMatchObject({
    project_id: project.id,
    scope_type: "project_stream",
    title: "",
  });
  expect(await api(projectPath, 200)).toMatchObject({ name: "新規プロジェクト", status: "active" });
  const edited = await api<Project>(projectPath, 200, "PATCH", {
    description: "更新",
    sort_order: 1,
  });
  expect(edited).toMatchObject({ name: "新規プロジェクト", description: "更新", sort_order: 1 });
  const archivePath = `${projectPath}/archive`;
  const archiveRequest = {
    status: "archived",
    expected_status: "active",
    expected_updated_at: edited.updated_at,
  };
  const archived = await api<{ updated_at: string }>(archivePath, 200, "POST", archiveRequest);
  expect(await api(archivePath, 200, "POST", archiveRequest)).toEqual(archived);
  expect(
    await api(archivePath, 409, "POST", {
      status: "active",
      expected_status: "archived",
      expected_updated_at: edited.updated_at,
    }),
  ).toEqual({ error: "stale_state", current: archived });
  expect(await api(projectsPath, 200)).toEqual({ projects: [] });
  expect(await api(`${projectsPath}?include_archived=1`, 200)).toMatchObject({
    projects: [{ id: project.id, status: "archived", updated_at: archived.updated_at }],
  });
  expect(await loadConversation()).toEqual(conversation);
}, 60_000);

test("呼ぶ・解除・再有効化で同じ配属と保存設定を使う", async () => {
  const project = await api<Project>(projectsPath, 201, "POST", { name: "配属" });
  const path = `${projectsPath}/${project.id}/members`;
  const member = await api<{ id: string }>(membersPath, 201, "POST", {
    name: "Neon",
    provider_id: "test",
    default_model: "base",
    default_effort: "low",
  });
  const assignment = await api<Assignment>(path, 201, "POST", {
    member_id: member.id,
    expected_updated_at: timestamp,
    override_model: "alternate",
    override_effort: "high",
    project_prompt_append: "saved rule",
  });
  await api(path, 201, "POST", {
    member_id: (
      await api<{ id: string }>(membersPath, 201, "POST", {
        name: "Carbon",
        provider_id: "test",
      })
    ).id,
  });

  expect(
    await api(path, 200, "POST", {
      member_id: member.id,
      expected_updated_at: timestamp,
      override_model: "base",
    }),
  ).toEqual(assignment);
  expect((await api<{ assignments: Assignment[] }>(path, 200)).assignments).toHaveLength(2);

  const activePath = `${path}/${assignment.id}/active`;
  const deactivateRequest = {
    is_active: 0,
    expected_is_active: 1,
    expected_updated_at: assignment.updated_at,
  };
  const inactive = await api<{ updated_at: string }>(activePath, 200, "POST", deactivateRequest);
  expect(await api(activePath, 200, "POST", deactivateRequest)).toEqual(inactive);
  expect(
    await api(activePath, 409, "POST", {
      is_active: 1,
      expected_updated_at: assignment.updated_at,
    }),
  ).toEqual({ error: "stale_state", current: inactive });

  const loadAssignment = () =>
    harness.appDb.prepare("SELECT * FROM project_members WHERE id = ?").bind(assignment.id).first();
  const inactiveRow = await loadAssignment();
  expect(inactiveRow).toMatchObject({ is_active: 0, updated_at: inactive.updated_at });
  expect(
    await api(path, 409, "POST", {
      member_id: member.id,
      expected_updated_at: assignment.updated_at,
    }),
  ).toEqual({ error: "stale_state", current: inactiveRow });
  expect(await loadAssignment()).toEqual(inactiveRow);

  await harness.appDb.prepare("UPDATE ai_providers SET is_enabled = 0 WHERE id = 'test'").run();
  try {
    expect(
      await api(path, 200, "POST", {
        member_id: member.id,
        expected_updated_at: inactive.updated_at,
        override_model: null,
      }),
    ).toMatchObject({
      id: assignment.id,
      is_active: 1,
      sort_order: assignment.sort_order,
      reactivated: true,
      override_model: "alternate",
      override_effort: "high",
      project_prompt_append: "saved rule",
      can_nominate: false,
      nomination_reasons: ["provider_disabled"],
    });
  } finally {
    await harness.appDb.prepare("UPDATE ai_providers SET is_enabled = 1 WHERE id = 'test'").run();
  }

  await api(activePath, 200, "POST", { is_active: 0 });
  await harness.appDb
    .prepare("UPDATE ai_provider_models SET is_enabled = 0 WHERE id = 'alternate-model'")
    .run();
  try {
    const blocked = {
      id: assignment.id,
      is_active: 0,
      reactivated: false,
      effective_settings: {
        adjustments: [{ field: "model", reason: "model_unavailable", savedValue: "alternate" }],
      },
    };
    expect(await api(path, 200, "POST", { member_id: member.id })).toMatchObject(blocked);
    expect(await api(activePath, 200, "POST", { is_active: 1 })).toMatchObject(blocked);
    expect(
      await harness.appDb
        .prepare("SELECT is_active FROM project_members WHERE id = ?")
        .bind(assignment.id)
        .first(),
    ).toEqual({ is_active: 0 });
  } finally {
    await harness.appDb
      .prepare("UPDATE ai_provider_models SET is_enabled = 1 WHERE id = 'alternate-model'")
      .run();
  }
}, 60_000);

test("プロジェクト内作成・配属の並び替え・override の部分編集", async () => {
  const project = await api<Project>(projectsPath, 201, "POST", { name: "編集" });
  const path = `${projectsPath}/${project.id}/members`;
  const first = await api<Assignment>(`${path}/new`, 201, "POST", {
    name: "New member",
    provider_id: "test",
    default_model: "base",
    default_effort: "low",
    override_model: "alternate",
    override_effort: "high",
  });
  const second = await api<Assignment>(`${path}/new`, 201, "POST", {
    name: "Second member",
    provider_id: "test",
  });
  expect(await api(`${membersPath}/${first.member_id}`, 200)).toMatchObject({
    id: first.member_id,
    name: "New member",
    default_model: "base",
    default_effort: "low",
  });
  expect(first.sort_order).toBe(0);
  expect(second.sort_order).toBe(1);

  const desired = [second.id, first.id];
  expect(await api(`${path}/reorder`, 200, "POST", { order: desired })).toEqual({ order: desired });

  for (const order of [[first.id], [first.id, second.id, "extra"], [first.id, first.id]]) {
    expect(await api(`${path}/reorder`, 400, "POST", { order })).toMatchObject({
      error: "validation_error",
      details: [{ field: "order" }],
    });
  }

  const list = await api<{ assignments: Assignment[] }>(path, 200);
  expect(list.assignments.map(({ id, sort_order }) => ({ id, sort_order }))).toEqual([
    { id: second.id, sort_order: 0 },
    { id: first.id, sort_order: 1 },
  ]);

  const assignmentPath = `${path}/${first.id}`;
  expect(
    await api(assignmentPath, 200, "PATCH", { project_prompt_append: "append" }),
  ).toMatchObject({
    override_model: "alternate",
    override_effort: "high",
    project_prompt_append: "append",
    effective_settings: { model: "alternate", effort: "high", custom_prompt: "append" },
  });
  expect(
    await api(assignmentPath, 200, "PATCH", { override_model: null, override_effort: null }),
  ).toMatchObject({
    override_model: null,
    override_effort: null,
    project_prompt_append: "append",
    effective_settings: { model: "base", effort: "low", custom_prompt: "append" },
  });
  expect(await api(assignmentPath, 200, "PATCH", { override_model: "high-only" })).toMatchObject({
    override_model: "high-only",
    override_effort: null,
    effective_settings: {
      model: "high-only",
      effort: null,
      custom_prompt: "append",
      adjustments: [{ field: "effort", reason: "effort_unavailable", savedValue: "low" }],
    },
  });
  expect(
    await harness.appDb
      .prepare("SELECT override_model, override_effort FROM project_members WHERE id = ?")
      .bind(first.id)
      .first(),
  ).toEqual({ override_model: "high-only", override_effort: null });
  expect(await api(assignmentPath, 400, "PATCH", { override_effort: "low" })).toEqual({
    error: "validation_error",
    details: [{ field: "override_effort", reason: "effort_unavailable" }],
  });
}, 60_000);
