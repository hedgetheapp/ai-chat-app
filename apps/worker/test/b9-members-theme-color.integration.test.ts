import { afterAll, beforeAll, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const membersPath = "/api/v1/members";
const timestamp = "2026-01-01T00:00:00.000Z";
const providerId = "theme-provider";
const nextProviderId = "theme-provider-next";
const colors = ["blue", "green", "purple", "amber", "rose"] as const;
let harness: Harness;
let cookie: string;

beforeAll(async () => {
  // Existing synthetic Miniflare authentication fixture; never uses a real account.
  harness = await createHarness();
  const email = "b9-theme-color@example.com";
  const password = "theme-test-password-1234";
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
         VALUES (?, ?, 'Theme provider', 'test', 0, 0, 0, ?, ?),
                (?, ?, 'Theme provider next', 'test', 0, 0, 0, ?, ?)`,
      )
      .bind(
        providerId,
        providerId,
        timestamp,
        timestamp,
        nextProviderId,
        nextProviderId,
        timestamp,
        timestamp,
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

type Member = {
  id: string;
  name: string;
  updated_at: string;
  theme_color: (typeof colors)[number] | `#${string}` | null;
};
type Assignment = {
  id: string;
  member_id: string;
  member: Pick<Member, "name" | "theme_color">;
};

function createMember(name: string, extra: Record<string, unknown> = {}) {
  return api<Member>(membersPath, 201, "POST", { name, provider_id: providerId, ...extra });
}

function memberPath(id: string) {
  return `${membersPath}/${id}`;
}

async function expectTheme(id: string, color: Member["theme_color"]) {
  expect(await api(memberPath(id), 200)).toMatchObject({ id, theme_color: color });
  const list = await api<{ members: Member[] }>(membersPath, 200);
  expect(list.members.filter((member) => member.id === id)).toEqual([
    expect.objectContaining({ id, theme_color: color }),
  ]);
  expect(
    await harness.appDb.prepare("SELECT theme_color FROM ai_members WHERE id = ?").bind(id).first(),
  ).toEqual({ theme_color: color });
}

test("F-14: POST accepts all five keys, returning exactly the saved key in POST/GET/list", async () => {
  for (const color of colors) {
    const member = await createMember(`theme-create-${color}`, { theme_color: color });
    expect(member.theme_color).toBe(color);
    await expectTheme(member.id, color);
  }
}, 60_000);

test("F-14: POST with omission or explicit null returns null (automatic)", async () => {
  const omitted = await createMember("theme-auto-omitted");
  const cleared = await createMember("theme-auto-null", { theme_color: null });
  expect(omitted).toHaveProperty("theme_color", null);
  expect(cleared).toHaveProperty("theme_color", null);
  await expectTheme(omitted.id, null);
  await expectTheme(cleared.id, null);
}, 60_000);

test("F-14: PATCH sets a key, preserves it on omission, and clears with explicit null", async () => {
  const member = await createMember("theme-patch");
  const path = memberPath(member.id);
  expect(await api(path, 200, "PATCH", { theme_color: "green" })).toMatchObject({
    id: member.id,
    theme_color: "green",
  });
  await expectTheme(member.id, "green");

  expect(await api(path, 200, "PATCH", { name: "theme-renamed" })).toMatchObject({
    id: member.id,
    name: "theme-renamed",
    theme_color: "green",
  });
  expect(await api(path, 200, "PATCH", {})).toMatchObject({ theme_color: "green" });
  await expectTheme(member.id, "green");

  expect(await api(path, 200, "PATCH", { theme_color: null })).toMatchObject({
    id: member.id,
    theme_color: null,
  });
  await expectTheme(member.id, null);

  expect(await api(path, 200, "PATCH", { name: "theme-after-clear" })).toMatchObject({
    theme_color: null,
  });
  await expectTheme(member.id, null);
}, 60_000);

test("F-14: invalid values reject POST and PATCH with the field, with no partial mutation", async () => {
  const member = await createMember("theme-safe-before", { theme_color: "rose" });
  const path = memberPath(member.id);
  const before = await api<Member>(path, 200);
  const listBefore = await api<{ members: Member[] }>(membersPath, 200);
  const invalidValues: unknown[] = [
    "red",
    1,
    true,
    false,
    {},
    ["blue"],
    "",
    " blue ",
    "BLUE",
    "constructor",
  ];
  for (const value of invalidValues) {
    const rejected = {
      error: "validation_error",
      details: [{ field: "theme_color", reason: "invalid_theme_color" }],
    };
    expect(
      await api(membersPath, 400, "POST", {
        name: "theme-invalid-create",
        provider_id: providerId,
        theme_color: value,
      }),
    ).toEqual(rejected);
    expect(
      await api(path, 400, "PATCH", { theme_color: value, name: "theme-invalid-patch" }),
    ).toEqual(rejected);
  }
  const after = await api<Member>(path, 200);
  expect(after).toMatchObject({
    name: before.name,
    updated_at: before.updated_at,
    theme_color: "rose",
  });
  const listAfter = await api<{ members: Member[] }>(membersPath, 200);
  expect(listAfter.members.map(({ id }) => id)).toEqual(listBefore.members.map(({ id }) => id));
  await expectTheme(member.id, "rose");
}, 60_000);

test("U-18: POST and PATCH accept #rrggbb hex colors verbatim", async () => {
  const created = await createMember("theme-hex-create", { theme_color: "#C5221F" });
  expect(created.theme_color).toBe("#C5221F");
  await expectTheme(created.id, "#C5221F");

  const updated = await createMember("theme-hex-patch");
  const path = memberPath(updated.id);
  expect(await api(path, 200, "PATCH", { theme_color: "#C5221F" })).toMatchObject({
    id: updated.id,
    theme_color: "#C5221F",
  });
  await expectTheme(updated.id, "#C5221F");
}, 60_000);

test("F-14: existing assignment returns latest shared member color and null after clear", async () => {
  const member = await createMember("theme-assigned", { theme_color: "blue" });
  const project = await api<{ id: string }>("/api/v1/projects", 201, "POST", {
    name: "theme-project",
  });
  const path = `/api/v1/projects/${project.id}/members`;
  const assignment = await api<Assignment>(path, 201, "POST", { member_id: member.id });
  expect(assignment.member).toMatchObject({ theme_color: "blue" });
  const expectAssignment = async (color: Member["theme_color"]) => {
    expect(await api(path, 200)).toMatchObject({
      assignments: [{ id: assignment.id, member_id: member.id, member: { theme_color: color } }],
    });
  };
  await expectAssignment("blue");
  await api(memberPath(member.id), 200, "PATCH", { theme_color: "amber" });
  await expectAssignment("amber");
  await api(memberPath(member.id), 200, "PATCH", { theme_color: null });
  await expectAssignment(null);
}, 60_000);

test("F-14: shared create path /projects/:id/members/new also validates and persists color", async () => {
  const project = await api<{ id: string }>("/api/v1/projects", 201, "POST", {
    name: "theme-project-new-member",
  });
  const path = `/api/v1/projects/${project.id}/members/new`;
  expect(
    await api(path, 400, "POST", {
      name: "theme-invalid-project-member",
      provider_id: providerId,
      theme_color: "red",
    }),
  ).toEqual({
    error: "validation_error",
    details: [{ field: "theme_color", reason: "invalid_theme_color" }],
  });
  expect(await api(`/api/v1/projects/${project.id}/members`, 200)).toEqual({ assignments: [] });
  const assignment = await api<Assignment>(path, 201, "POST", {
    name: "theme-project-member",
    provider_id: providerId,
    theme_color: "purple",
  });
  expect(assignment.member).toMatchObject({ theme_color: "purple" });
  await expectTheme(assignment.member_id, "purple");
}, 60_000);

test("F-14: a legacy-shaped insert with no color column has SQL NULL and returns JSON null", async () => {
  const id = "019b76da-a800-7000-8000-000000000014";
  // Column is omitted as it was before migration 0016; no app-level default involved.
  await harness.appDb
    .prepare(
      `INSERT INTO ai_members
         (id, name, role_title, icon_preset_id, provider_id, default_model, default_effort,
          default_custom_prompt, created_at, updated_at)
       VALUES (?, 'theme-legacy', '', NULL, ?, NULL, NULL, NULL, ?, ?)`,
    )
    .bind(id, providerId, timestamp, timestamp)
    .run();
  await expectTheme(id, null);
}, 60_000);

test("F-14: provider switch preview/confirm keeps the existing theme preference", async () => {
  const member = await createMember("theme-switch", { theme_color: "amber" });
  const path = `${memberPath(member.id)}/switch-provider`;
  const preview = await api<{ applied: boolean }>(path, 200, "POST", {
    provider_id: nextProviderId,
  });
  expect(preview.applied).toBe(false);
  expect(await api(memberPath(member.id), 200)).toMatchObject({
    provider_id: providerId,
    theme_color: "amber",
  });
  const confirmed = await api<{ applied: boolean }>(path, 200, "POST", {
    provider_id: nextProviderId,
    confirm: true,
  });
  expect(confirmed.applied).toBe(true);
  expect(await api(memberPath(member.id), 200)).toMatchObject({
    provider_id: nextProviderId,
    theme_color: "amber",
  });
  await expectTheme(member.id, "amber");
}, 60_000);
