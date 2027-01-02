import { afterAll, beforeAll, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const membersPath = "/api/v1/members";
const timestamp = "2026-01-01T00:00:00.000Z";
let harness: Harness;
let cookie: string;

beforeAll(async () => {
  harness = await createHarness();
  const email = "b9-members@example.com";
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
         VALUES ('old', 'old', 'Old', 'test', 1, 1, 1, ?, ?),
                ('next', 'next', 'Next', 'test', 1, 1, 1, ?, ?),
                ('muse', 'muse_gadget', 'Muse', 'test', 0, 0, 0, ?, ?)`,
      )
      .bind(timestamp, timestamp, timestamp, timestamp, timestamp, timestamp),
    db.prepare(
      `INSERT INTO ai_provider_models
         (id, provider_id, model_slug, display_name, is_default, allowed_efforts_json)
       VALUES ('old-default', 'old', 'old-base', 'Old base', 1, '["low"]'),
              ('old-extra', 'old', 'old-extra', 'Old extra', 0, '["low"]'),
              ('next-default', 'next', 'next-base', 'Next base', 1, '["high"]')`,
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

type Member = { id: string; updated_at: string; default_model: string | null };
type Assignment = { id: string; updated_at: string };
type Dropped = { field: string; reason: string };
type Impact = {
  applied: boolean;
  member_dropped: Dropped[];
  impact: {
    project_member_id: string;
    is_active: number;
    dropped: Dropped[];
    effective_settings: {
      model: string | null;
      adjustments: { field: string; reason: string }[];
    };
  }[];
};

test("名鑑の作成・表示名検索・部分編集・アーカイブ", async () => {
  const member = await api<Member>(membersPath, 201, "POST", {
    name: "ネオン担当",
    provider_id: "muse",
    icon_preset_id: "star",
  });
  expect(await api(membersPath, 200)).toMatchObject({
    members: [
      {
        id: member.id,
        icon_preset_id: "star",
        provider_display_name: "Muse",
        effective_settings: { model: null, adjustments: [] },
        jobs: { queued: 0, running: 0 },
      },
    ],
  });
  expect(await api(`${membersPath}?q=${encodeURIComponent("オン担")}`, 200)).toMatchObject({
    members: [{ id: member.id }],
  });
  expect(await api(`${membersPath}?q=${member.id}`, 200)).toEqual({ members: [] });

  await harness.appDb
    .prepare("UPDATE ai_members SET default_model = ? WHERE id = ?")
    .bind("legacy-model", member.id)
    .run();
  const edited = await api<Member>(`${membersPath}/${member.id}`, 200, "PATCH", {
    name: "ネオン改",
  });
  expect(edited).toMatchObject({ name: "ネオン改", default_model: "legacy-model" });

  const archivePath = `${membersPath}/${member.id}/archive`;
  const archiveRequest = {
    is_archived: 1,
    expected_is_archived: 0,
    expected_updated_at: edited.updated_at,
  };
  const archived = await api<{ updated_at: string }>(archivePath, 200, "POST", archiveRequest);
  expect(archived).toMatchObject({ is_archived: 1, jobs: { queued: 0, running: 0 } });
  expect(await api(archivePath, 200, "POST", archiveRequest)).toEqual(archived);
  expect(
    await api(archivePath, 409, "POST", {
      is_archived: 0,
      expected_updated_at: edited.updated_at,
    }),
  ).toEqual({
    error: "stale_state",
    current: { is_archived: 1, updated_at: archived.updated_at },
  });
  expect(await api(membersPath, 200)).toEqual({ members: [] });
  expect(await api(`${membersPath}?include_archived=1`, 200)).toMatchObject({
    members: [{ id: member.id, is_archived: 1, updated_at: archived.updated_at }],
  });
}, 60_000);

test("接続が対応しない設定に非 NULL を渡すと拒否する", async () => {
  expect(
    await api(membersPath, 400, "POST", {
      name: "Muse member",
      provider_id: "muse",
      default_model: "unsupported-model",
      default_effort: "high",
      default_custom_prompt: "prompt",
    }),
  ).toEqual({
    error: "validation_error",
    details: [
      { field: "default_model", reason: "unsupported" },
      { field: "default_effort", reason: "unsupported" },
      { field: "default_custom_prompt", reason: "unsupported" },
    ],
  });
}, 60_000);

test("差し替えのプレビューと確定、解除済み配属の影響、受付済みジョブの保持", async () => {
  const member = await api<Member>(membersPath, 201, "POST", {
    name: "Carbon",
    provider_id: "old",
    default_model: "old-base",
    default_effort: "low",
    default_custom_prompt: "old default",
  });
  const projectA = await api<{ id: string; conversation_id: string }>(
    "/api/v1/projects",
    201,
    "POST",
    { name: "A" },
  );
  const projectB = await api<{ id: string }>("/api/v1/projects", 201, "POST", { name: "B" });
  const pathA = `/api/v1/projects/${projectA.id}/members`;
  const pathB = `/api/v1/projects/${projectB.id}/members`;
  const assignmentA = await api<Assignment>(pathA, 201, "POST", {
    member_id: member.id,
    override_model: "old-extra",
    project_prompt_append: "old project rule",
  });
  const assignmentB = await api<Assignment>(pathB, 201, "POST", {
    member_id: member.id,
    override_model: "old-extra",
  });
  await api(`${pathB}/${assignmentB.id}/active`, 200, "POST", { is_active: 0 });

  const db = harness.appDb;
  await db.batch([
    db
      .prepare(
        `INSERT INTO messages
           (id, conversation_id, project_id, server_seq, turn_seq, sender_type, content_md, created_at, updated_at)
         VALUES ('accepted-message', ?, ?, 1, 1, 'user', 'switch test', ?, ?)`,
      )
      .bind(projectA.conversation_id, projectA.id, timestamp, timestamp),
    db
      .prepare(
        `INSERT INTO ai_jobs
           (id, message_id, project_id, conversation_id, turn_group_id, turn_seq, target_member_id,
            provider_id, effective_model, effective_effort, effective_config_hash, job_type,
            created_at, updated_at)
         VALUES ('accepted-job', 'accepted-message', ?, ?, 'accepted-message', 1, ?,
                 'old', 'old-base', 'low', 'original-config', 'chat_reply', ?, ?)`,
      )
      .bind(projectA.id, projectA.conversation_id, member.id, timestamp, timestamp),
  ]);

  const loadJob = () => db.prepare("SELECT * FROM ai_jobs WHERE id = 'accepted-job'").first();
  const loadMember = () =>
    db.prepare("SELECT * FROM ai_members WHERE id = ?").bind(member.id).first();
  const loadAssignments = () =>
    db
      .prepare("SELECT * FROM project_members WHERE member_id = ? ORDER BY id")
      .bind(member.id)
      .all();

  const jobBefore = await loadJob();
  expect(jobBefore).toMatchObject({ status: "queued", provider_id: "old" });
  const memberBefore = await loadMember();
  const assignmentsBefore = (await loadAssignments()).results;
  const request = {
    provider_id: "next",
    default_model: "next-base",
    default_effort: "high",
    default_custom_prompt: "new default",
    assignment_updates: [
      {
        project_member_id: assignmentA.id,
        override_model: null,
        override_effort: "high",
        project_prompt_append: "project rule",
      },
    ],
  };

  const switchPath = `${membersPath}/${member.id}/switch-provider`;
  const invalidUpdates = [
    {
      defaults: { provider_id: "muse" },
      patch: { project_prompt_append: "explicit prompt" },
      detail: { field: "project_prompt_append", reason: "unsupported" },
    },
    {
      defaults: { provider_id: "next" },
      patch: { override_model: "old-extra" },
      detail: { field: "override_model", reason: "model_unavailable" },
    },
    {
      defaults: { provider_id: "next" },
      patch: { override_model: "next-base", override_effort: "low" },
      detail: { field: "override_effort", reason: "effort_unavailable" },
    },
    {
      defaults: { provider_id: "next", default_model: "next-base" },
      patch: { override_model: null, override_effort: "low" },
      detail: { field: "override_effort", reason: "effort_unavailable" },
    },
  ];
  for (const { defaults, patch, detail } of invalidUpdates) {
    const body = {
      ...defaults,
      assignment_updates: [
        { project_member_id: assignmentB.id, override_model: null },
        { project_member_id: assignmentA.id, ...patch },
      ],
    };
    for (const input of [body, { ...body, confirm: true }]) {
      expect(await api(switchPath, 400, "POST", input)).toEqual({
        error: "validation_error",
        details: [detail],
      });
      expect(await loadMember()).toEqual(memberBefore);
      expect((await loadAssignments()).results).toEqual(assignmentsBefore);
    }
  }

  const unsupportedPreview = await api<Impact>(switchPath, 200, "POST", { provider_id: "muse" });
  const dropped = [
    { field: "model", reason: "not_set" },
    { field: "effort", reason: "unsupported" },
    { field: "custom_prompt", reason: "unsupported" },
  ];
  expect(unsupportedPreview).toMatchObject({ applied: false, member_dropped: dropped });
  expect(unsupportedPreview.impact).toContainEqual(
    expect.objectContaining({
      project_member_id: assignmentA.id,
      dropped,
      effective_settings: expect.objectContaining({ custom_prompt: null }),
    }),
  );
  expect(await loadMember()).toEqual(memberBefore);
  expect((await loadAssignments()).results).toEqual(assignmentsBefore);

  const preview = await api<Impact>(switchPath, 200, "POST", request);
  expect(preview.applied).toBe(false);
  expect(preview.member_dropped).toEqual([]);
  expect(preview.impact).toHaveLength(2);
  expect(preview.impact).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        project_member_id: assignmentA.id,
        dropped: [],
        effective_settings: expect.objectContaining({
          model: "next-base",
          effort: "high",
          custom_prompt: "new default\n\nproject rule",
          adjustments: [],
        }),
      }),
      expect.objectContaining({
        project_member_id: assignmentB.id,
        is_active: 0,
        dropped: [
          { field: "model", reason: "model_unavailable" },
          { field: "effort", reason: "model_unresolved" },
        ],
        effective_settings: expect.objectContaining({
          adjustments: [{ field: "model", reason: "model_unavailable", savedValue: "old-extra" }],
        }),
      }),
    ]),
  );
  expect(await loadMember()).toEqual(memberBefore);
  expect((await loadAssignments()).results).toEqual(assignmentsBefore);

  const confirmed = await api<Impact>(switchPath, 200, "POST", { ...request, confirm: true });
  expect(confirmed).toEqual({ ...preview, applied: true });
  expect(await loadMember()).toMatchObject({
    id: member.id,
    name: "Carbon",
    provider_id: "next",
    default_model: "next-base",
    default_effort: "high",
    default_custom_prompt: "new default",
  });
  expect((await loadAssignments()).results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: assignmentA.id,
        override_model: null,
        override_effort: "high",
        project_prompt_append: "project rule",
      }),
      expect.objectContaining({ id: assignmentB.id, override_model: "old-extra", is_active: 0 }),
    ]),
  );
  expect(await loadJob()).toEqual(jobBefore);
}, 60_000);

test("配属がないメンバーの差し替えでも既定プロンプトの喪失を報告する", async () => {
  const member = await api<Member>(membersPath, 201, "POST", {
    name: "Unassigned",
    provider_id: "old",
    default_custom_prompt: "saved prompt",
  });

  expect(
    await api(`${membersPath}/${member.id}/switch-provider`, 200, "POST", {
      provider_id: "muse",
    }),
  ).toEqual({
    applied: false,
    impact: [],
    member_dropped: [
      { field: "model", reason: "not_set" },
      { field: "custom_prompt", reason: "unsupported" },
    ],
  });
}, 60_000);

test("プロンプト対応の接続に切り替えて既定プロンプトを省略すると not_set を報告する", async () => {
  const member = await api<Member>(membersPath, 201, "POST", {
    name: "Prompt inheritance",
    provider_id: "old",
    default_custom_prompt: "saved prompt",
  });
  const project = await api<{ id: string }>("/api/v1/projects", 201, "POST", {
    name: "Prompt inheritance",
  });
  const assignment = await api<Assignment>(`/api/v1/projects/${project.id}/members`, 201, "POST", {
    member_id: member.id,
  });

  const switchPath = `${membersPath}/${member.id}/switch-provider`;
  const request = { provider_id: "next" };
  const preview = await api<Impact>(switchPath, 200, "POST", request);
  const dropped = [{ field: "custom_prompt", reason: "not_set" }];

  expect(preview).toMatchObject({
    applied: false,
    member_dropped: dropped,
    impact: [
      {
        project_member_id: assignment.id,
        dropped,
        effective_settings: { custom_prompt: null },
      },
    ],
  });
  expect(await api(switchPath, 200, "POST", { ...request, confirm: true })).toEqual({
    ...preview,
    applied: true,
  });
}, 60_000);

test("image data URLs retain their validation boundary behind the JSON guard", async () => {
  // Largest valid base64 payload under the existing 262144 character limit.
  const atLimit = `data:image/png;base64,${"A".repeat(262120)}`;
  const overLimit = `${atLimit}AAAA`;
  const member = await api<{ id: string; avatar_image_data: string }>(membersPath, 201, "POST", {
    name: "Image fixture",
    provider_id: "muse",
    avatar_image_data: atLimit,
  });
  expect(member.avatar_image_data).toBe(atLimit);
  const memberPath = `${membersPath}/${member.id}`;
  expect(await api(memberPath, 400, "PATCH", { avatar_image_data: overLimit })).toEqual({
    error: "validation_error",
    details: [{ field: "avatar_image_data", reason: "invalid_avatar_image_data" }],
  });
  expect(await api(memberPath, 200)).toMatchObject({ avatar_image_data: atLimit });
  expect(await api(memberPath, 200, "PATCH", { avatar_image_data: null })).toMatchObject({
    avatar_image_data: null,
  });

  const project = await api<{ id: string; icon_image_data: string }>(
    "/api/v1/projects",
    201,
    "POST",
    { name: "Icon fixture", icon_image_data: atLimit },
  );
  expect(project.icon_image_data).toBe(atLimit);
  const projectPath = `/api/v1/projects/${project.id}`;
  expect(await api(projectPath, 400, "PATCH", { icon_image_data: overLimit })).toEqual({
    error: "validation_error",
    details: [{ field: "icon_image_data", reason: "image_data_too_long" }],
  });
  expect(await api(projectPath, 200)).toMatchObject({ icon_image_data: atLimit });
  expect(await api(projectPath, 200, "PATCH", { icon_image_data: null })).toMatchObject({
    icon_image_data: null,
  });
}, 60_000);
