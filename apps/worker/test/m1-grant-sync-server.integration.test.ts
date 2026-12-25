import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { buildMuseSeatGrantStatements } from "../src/settings/projects";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const projectsPath = "/api/v1/projects";
const timestamp = "2026-01-01T00:00:00.000Z";

// フィクスチャの識別子（本番 ID は一切使わない。行はすべて DB から引く）。
const museProviderId = "prov-muse";
const museMemberId = "member-muse";
const viewerConnectionId = "conn-muse-viewer";
const actorConnectionId = "conn-muse-actor";
// 負例フィクスチャ：対象外のメンバー（別 provider の在籍メンバー）と、
// muse_gadget provider だがアーカイブ済みのメンバー。どちらも付与対象にしてはならない。
const otherProviderId = "test";
const otherMemberId = "member-other";
// 並び順（sort_order）の検証で既存所属行を2件必要とするため、対象外メンバーをもう1件足す。
// このメンバーには接続を持たせない（所属行の並び順だけを見る）。
const otherMember2Id = "member-other-2";
const otherConnectionId = "conn-other";
const archivedMuseMemberId = "member-muse-archived";
const archivedMuseConnectionId = "conn-muse-archived";
// secret_hash_current は SHA-256 小文字64桁 hex 形の固定文字列。
const viewerSecretHash = "1111111111111111111111111111111111111111111111111111111111111111";
const actorSecretHash = "2222222222222222222222222222222222222222222222222222222222222222";
const otherSecretHash = "3333333333333333333333333333333333333333333333333333333333333333";
const archivedMuseSecretHash = "4444444444444444444444444444444444444444444444444444444444444444";

let harness: Harness;
let cookie: string;
let grantedProject: Project;

type Project = { id: string; name: string; created_at: string; updated_at: string };
type MembershipRow = {
  id: string;
  project_id: string;
  member_id: string;
  is_active: number;
  is_chair: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
};
type GrantRow = {
  id: string;
  connection_id: string;
  project_id: string;
  is_active: number;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
};

beforeAll(async () => {
  harness = await createHarness();
  const email = "m1-grant-sync@example.com";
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

async function loadMemberships(projectId: string): Promise<MembershipRow[]> {
  const { results } = await harness.appDb
    .prepare("SELECT * FROM project_members WHERE project_id = ? ORDER BY id")
    .bind(projectId)
    .all<MembershipRow>();
  return results;
}

async function loadGrants(projectId: string): Promise<GrantRow[]> {
  const { results } = await harness.appDb
    .prepare("SELECT * FROM mcp_connection_project_grants WHERE project_id = ? ORDER BY id")
    .bind(projectId)
    .all<GrantRow>();
  return results;
}

// 接続側の include_main（viewer=1／actor=0 で投入）が、プロジェクト作成で変わらないことを見る。
async function loadIncludeMain(): Promise<Record<string, number>> {
  const { results } = await harness.appDb
    .prepare("SELECT id, include_main FROM mcp_connections WHERE id IN (?, ?) ORDER BY id")
    .bind(viewerConnectionId, actorConnectionId)
    .all<{ id: string; include_main: number }>();
  return Object.fromEntries(results.map((row) => [row.id, row.include_main]));
}

test("no muse seat: project creation succeeds and creates no grant rows", async () => {
  const project = await api<Project>(projectsPath, 201, "POST", { name: "たわし席なし" });
  expect(project.id).toBeTruthy();
  expect(await loadMemberships(project.id)).toEqual([]);
  expect(await loadGrants(project.id)).toEqual([]);
}, 60_000);

describe("muse seat fixtures", () => {
  // たわし席（provider_key='muse_gadget' のメンバー）と、その MCP 接続2本
  // （qualification 'viewer' / 'actor'、status 'active'、include_main は 1 と 0 を1つずつ）。
  // あわせて負例フィクスチャとして、対象外メンバー2種（別 provider の在籍メンバーと
  // muse_gadget のアーカイブ済みメンバー）と、その接続をそれぞれ1件ずつ置く。
  beforeAll(async () => {
    const db = harness.appDb;
    await db.batch([
      db
        .prepare(
          `INSERT INTO ai_providers
             (id, provider_key, display_name, adapter_type, supports_model_selection,
              supports_effort_selection, supports_custom_prompt, created_at, updated_at)
           VALUES (?, 'muse_gadget', 'Muse gadget', 'muse_gadget', 0, 0, 0, ?, ?)`,
        )
        .bind(museProviderId, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO ai_members (id, name, role_title, provider_id, is_archived, created_at, updated_at)
           VALUES (?, 'たわし', '', ?, 0, ?, ?)`,
        )
        .bind(museMemberId, museProviderId, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO mcp_connections
             (id, display_name, member_id, qualification, status, include_main, secret_hash_current,
              created_at, updated_at)
           VALUES (?, 'Muse viewer', ?, 'viewer', 'active', 1, ?, ?, ?)`,
        )
        .bind(viewerConnectionId, museMemberId, viewerSecretHash, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO mcp_connections
             (id, display_name, member_id, qualification, status, include_main, secret_hash_current,
              created_at, updated_at)
           VALUES (?, 'Muse actor', ?, 'actor', 'active', 0, ?, ?, ?)`,
        )
        .bind(actorConnectionId, museMemberId, actorSecretHash, timestamp, timestamp),
      // 負例1：別 provider（'test'）のアーカイブされていないメンバーと、その接続1件。
      db
        .prepare(
          `INSERT INTO ai_members (id, name, role_title, provider_id, is_archived, created_at, updated_at)
           VALUES (?, 'よそ者', '', ?, 0, ?, ?)`,
        )
        .bind(otherMemberId, otherProviderId, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO mcp_connections
             (id, display_name, member_id, qualification, status, include_main, secret_hash_current,
              created_at, updated_at)
           VALUES (?, 'Other viewer', ?, 'viewer', 'active', 0, ?, ?, ?)`,
        )
        .bind(otherConnectionId, otherMemberId, otherSecretHash, timestamp, timestamp),
      // 負例2：muse_gadget provider だが is_archived=1 のメンバーと、その接続1件。
      db
        .prepare(
          `INSERT INTO ai_members (id, name, role_title, provider_id, is_archived, created_at, updated_at)
           VALUES (?, 'たわし（アーカイブ済み）', '', ?, 1, ?, ?)`,
        )
        .bind(archivedMuseMemberId, museProviderId, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO mcp_connections
             (id, display_name, member_id, qualification, status, include_main, secret_hash_current,
              created_at, updated_at)
           VALUES (?, 'Archived muse viewer', ?, 'viewer', 'active', 0, ?, ?, ?)`,
        )
        .bind(
          archivedMuseConnectionId,
          archivedMuseMemberId,
          archivedMuseSecretHash,
          timestamp,
          timestamp,
        ),
      // 並び順の検証用の対象外メンバー（接続は持たせない）。
      db
        .prepare(
          `INSERT INTO ai_members (id, name, role_title, provider_id, is_archived, created_at, updated_at)
           VALUES (?, 'よそ者2', '', ?, 0, ?, ?)`,
        )
        .bind(otherMember2Id, otherProviderId, timestamp, timestamp),
    ]);
  }, 120_000);

  test("creation grants membership and both connection grants in grant_sync shape", async () => {
    const includeMainBefore = await loadIncludeMain();
    expect(includeMainBefore).toEqual({
      [viewerConnectionId]: 1,
      [actorConnectionId]: 0,
    });

    const project = await api<Project>(projectsPath, 201, "POST", { name: "たわし席あり" });
    grantedProject = project;

    const memberships = await loadMemberships(project.id);
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({
      project_id: project.id,
      member_id: museMemberId,
      is_active: 1,
      is_chair: 0,
      sort_order: 0,
      created_at: project.created_at,
      updated_at: project.created_at,
    });

    // 対象外メンバー（別 provider の在籍メンバー・muse_gadget のアーカイブ済みメンバー）は
    // 所属にも付与にも現れない（member_id／connection_id の集合で確認）。
    const outOfScopeMemberIds = [otherMemberId, otherMember2Id, archivedMuseMemberId];
    const outOfScopeConnectionIds = [otherConnectionId, archivedMuseConnectionId];
    expect(memberships.filter(({ member_id }) => outOfScopeMemberIds.includes(member_id))).toEqual(
      [],
    );
    expect(new Set(memberships.map(({ member_id }) => member_id))).toEqual(new Set([museMemberId]));

    const grants = await loadGrants(project.id);
    expect(grants).toHaveLength(2);
    expect(grants.map(({ connection_id }) => connection_id).sort()).toEqual(
      [actorConnectionId, viewerConnectionId].sort(),
    );
    expect(
      grants.filter(({ connection_id }) => outOfScopeConnectionIds.includes(connection_id)),
    ).toEqual([]);
    expect(new Set(grants.map(({ connection_id }) => connection_id))).toEqual(
      new Set([actorConnectionId, viewerConnectionId]),
    );
    for (const grant of grants) {
      expect(grant).toMatchObject({
        project_id: project.id,
        is_active: 1,
        revoked_at: null,
        created_at: project.created_at,
        updated_at: project.created_at,
      });
    }

    // 接続側の include_main は投入時のまま（viewer=1／actor=0）で、作成に影響されない。
    expect(await loadIncludeMain()).toEqual(includeMainBefore);
  }, 60_000);

  test("idempotent: re-running the grant builder adds no rows", async () => {
    const db = harness.appDb;
    const before = {
      memberships: await loadMemberships(grantedProject.id),
      grants: await loadGrants(grantedProject.id),
    };
    expect(before.memberships).toHaveLength(1);
    expect(before.grants).toHaveLength(2);

    const statements = await buildMuseSeatGrantStatements(db, grantedProject.id, Date.now());
    // builder が空配列を返す退行でも下の等値表明は空虚に通るため、文数も固定する
    // （所属1件＋接続2件＝3文。実行しても行は増えない）。
    expect(statements).toHaveLength(3);
    await db.batch(statements);

    expect(await loadMemberships(grantedProject.id)).toEqual(before.memberships);
    expect(await loadGrants(grantedProject.id)).toEqual(before.grants);
  }, 60_000);

  test("does not revive inactive rows", async () => {
    const db = harness.appDb;
    const projectId = "proj-inactive-rows";
    // 接続2本の両方に取消済みの付与行を先に置く（どちらの接続でも行数が増えないことを見る）。
    await db.batch([
      db
        .prepare(
          `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
           VALUES (?, '取消済み行を持つプロジェクト', '', 'active', 0, ?, ?)`,
        )
        .bind(projectId, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO project_members
             (id, project_id, member_id, is_active, is_chair, sort_order, created_at, updated_at)
           VALUES ('pm-inactive', ?, ?, 0, 0, 0, ?, ?)`,
        )
        .bind(projectId, museMemberId, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO mcp_connection_project_grants
             (id, connection_id, project_id, is_active, revoked_at, created_at, updated_at)
           VALUES ('grant-inactive-viewer', ?, ?, 0, ?, ?, ?)`,
        )
        .bind(viewerConnectionId, projectId, timestamp, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO mcp_connection_project_grants
             (id, connection_id, project_id, is_active, revoked_at, created_at, updated_at)
           VALUES ('grant-inactive-actor', ?, ?, 0, ?, ?, ?)`,
        )
        .bind(actorConnectionId, projectId, timestamp, timestamp, timestamp),
    ]);

    const before = {
      memberships: await loadMemberships(projectId),
      grants: await loadGrants(projectId),
    };
    expect(before.memberships).toHaveLength(1);
    expect(before.grants).toHaveLength(2);
    expect(before.memberships[0]).toMatchObject({ id: "pm-inactive", is_active: 0 });
    expect(before.grants.every((grant) => grant.is_active === 0)).toBe(true);

    const statements = await buildMuseSeatGrantStatements(db, projectId, Date.now());
    await db.batch(statements);

    const after = {
      memberships: await loadMemberships(projectId),
      grants: await loadGrants(projectId),
    };
    expect(after).toEqual(before);
  }, 60_000);

  test("does not revive inactive rows but still adds a missing key", async () => {
    const db = harness.appDb;
    const projectId = "proj-mixed-rows";
    const firstRunMs = Date.parse("2026-02-01T00:00:00.000Z");
    const firstRunTimestamp = new Date(firstRunMs).toISOString();
    const secondRunMs = Date.parse("2026-03-01T00:00:00.000Z");
    // 所属＝無効行あり、viewer 付与＝取消済み行あり、actor 付与＝行なし、という混合状態。
    await db.batch([
      db
        .prepare(
          `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
           VALUES (?, '混合状態のプロジェクト', '', 'active', 0, ?, ?)`,
        )
        .bind(projectId, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO project_members
             (id, project_id, member_id, is_active, is_chair, sort_order, created_at, updated_at)
           VALUES ('pm-mixed', ?, ?, 0, 0, 0, ?, ?)`,
        )
        .bind(projectId, museMemberId, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO mcp_connection_project_grants
             (id, connection_id, project_id, is_active, revoked_at, created_at, updated_at)
           VALUES ('grant-mixed-viewer', ?, ?, 0, ?, ?, ?)`,
        )
        .bind(viewerConnectionId, projectId, timestamp, timestamp, timestamp),
    ]);

    const before = {
      memberships: await loadMemberships(projectId),
      grants: await loadGrants(projectId),
    };
    expect(before.memberships).toHaveLength(1);
    expect(before.grants).toHaveLength(1);
    expect(before.grants[0]).toMatchObject({
      id: "grant-mixed-viewer",
      connection_id: viewerConnectionId,
      is_active: 0,
      revoked_at: timestamp,
    });

    await db.batch(await buildMuseSeatGrantStatements(db, projectId, firstRunMs));

    // 所属と viewer 付与は復活させない（件数・全列とも実行前のまま）。
    const afterFirstRun = {
      memberships: await loadMemberships(projectId),
      grants: await loadGrants(projectId),
    };
    expect(afterFirstRun.memberships).toEqual(before.memberships);
    expect(afterFirstRun.grants).toHaveLength(2);
    expect(afterFirstRun.grants.filter(({ id }) => id === "grant-mixed-viewer")).toEqual(
      before.grants,
    );

    // actor 付与だけが新規に1件作られる（有効・取消時刻なし・時刻は builder に渡した値）。
    const createdActor = afterFirstRun.grants.filter(
      ({ connection_id }) => connection_id === actorConnectionId,
    );
    expect(createdActor).toHaveLength(1);
    const actorGrant = createdActor[0];
    expect(actorGrant?.id).toBeTruthy();
    expect(actorGrant?.id).not.toBe("grant-mixed-viewer");
    expect(actorGrant).toMatchObject({
      connection_id: actorConnectionId,
      project_id: projectId,
      is_active: 1,
      revoked_at: null,
      created_at: firstRunTimestamp,
      updated_at: firstRunTimestamp,
    });

    // 別時刻で再実行しても、3行（所属1件＋付与2件）は件数・全列とも不変。
    await db.batch(await buildMuseSeatGrantStatements(db, projectId, secondRunMs));
    const afterSecondRun = {
      memberships: await loadMemberships(projectId),
      grants: await loadGrants(projectId),
    };
    expect(afterSecondRun.memberships).toHaveLength(1);
    expect(afterSecondRun.grants).toHaveLength(2);
    expect(afterSecondRun).toEqual(afterFirstRun);
  }, 60_000);

  test("sort_order follows the existing maximum within the project", async () => {
    const db = harness.appDb;
    const projectId = "proj-sort-order";
    const runMs = Date.parse("2026-04-01T00:00:00.000Z");
    // 対象外メンバーの所属行を sort_order=2 と 7 で先に置く（最大は 7）。
    await db.batch([
      db
        .prepare(
          `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
           VALUES (?, '並び順のプロジェクト', '', 'active', 0, ?, ?)`,
        )
        .bind(projectId, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO project_members
             (id, project_id, member_id, is_active, is_chair, sort_order, created_at, updated_at)
           VALUES ('pm-sort-2', ?, ?, 1, 0, 2, ?, ?)`,
        )
        .bind(projectId, otherMemberId, timestamp, timestamp),
      db
        .prepare(
          `INSERT INTO project_members
             (id, project_id, member_id, is_active, is_chair, sort_order, created_at, updated_at)
           VALUES ('pm-sort-7', ?, ?, 1, 0, 7, ?, ?)`,
        )
        .bind(projectId, otherMember2Id, timestamp, timestamp),
    ]);

    const before = await loadMemberships(projectId);
    expect(before).toHaveLength(2);
    expect(before.map(({ sort_order }) => sort_order).sort((a, b) => a - b)).toEqual([2, 7]);

    await db.batch(await buildMuseSeatGrantStatements(db, projectId, runMs));

    const after = await loadMemberships(projectId);
    expect(after).toHaveLength(3);
    // 既存2行は件数・全列とも不変。
    expect(after.filter(({ member_id }) => member_id !== museMemberId)).toEqual(before);
    // たわし席の所属は既存最大 7 の次、8 で作られる。
    const museMemberships = after.filter(({ member_id }) => member_id === museMemberId);
    expect(museMemberships).toHaveLength(1);
    expect(museMemberships[0]).toMatchObject({
      project_id: projectId,
      member_id: museMemberId,
      is_active: 1,
      is_chair: 0,
      sort_order: 8,
    });
  }, 60_000);
});
