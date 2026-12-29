import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type C, q } from "../src/mcp/read-common";
import { createHarness, type Harness } from "./harness";

// Frozen pre-U1 reference, independent of both candidate modules (including whitespace).
const OLD_BASE = `WITH viewer AS (
 SELECT k.member_id, (k.include_main=1 AND ?5=1) AS include_main
 FROM mcp_connections k JOIN ai_members m ON m.id=k.member_id
 WHERE k.id=?1 AND k.member_id=?2 AND k.status='active' AND k.qualification='viewer'
 AND (k.expires_at IS NULL OR k.expires_at>?3) AND m.is_archived=0),
 permitted AS (SELECT p.id FROM projects p JOIN project_members pm ON pm.project_id=p.id
 JOIN mcp_connection_project_grants g ON g.project_id=p.id AND g.connection_id=?1
 JOIN viewer ON viewer.member_id=pm.member_id
 WHERE p.status='active' AND pm.is_active=1 AND g.is_active=1 AND g.revoked_at IS NULL
 AND p.id IN (SELECT value FROM json_each(?4))),
 conv AS (SELECT c.id,c.project_id,c.title,c.scope_type,c.last_server_seq,c.last_turn_seq,c.last_message_at
 FROM conversations c LEFT JOIN conversations parent ON parent.id=c.parent_conversation_id
 WHERE EXISTS(SELECT 1 FROM viewer) AND 
  c.is_archived = 0
  AND (
    (c.scope_type = 'project_stream' AND c.project_id IN (SELECT id FROM permitted))
    OR (
      c.scope_type = 'thread'
      AND c.parent_conversation_id IS NOT NULL
      AND parent.id IS NOT NULL
      AND parent.is_archived = 0
      AND (
        (c.project_id IN (SELECT id FROM permitted) AND parent.project_id = c.project_id)
        OR (
          (SELECT include_main FROM viewer) = 1
          AND c.project_id IS NULL
          AND parent.project_id IS NULL
          AND parent.scope_type = 'main'
        )
      )
    )
    OR ((SELECT include_main FROM viewer) = 1 AND c.scope_type = 'main' AND c.project_id IS NULL)
  )
) `;
const IDS = "SELECT id FROM conv ORDER BY id";
const PREFIX = "u1.eq.";
const id = (key: string) => PREFIX + key;
const T0 = "2026-01-01T00:00:00.000Z";
const NOW = "2026-01-03T00:00:00.000Z";
const PAST = "2026-01-02T00:00:00.000Z";
const FUTURE = "2026-01-04T00:00:00.000Z";
const projects = ["a", "b", "no-db", "no-principal", "revoked", "inactive-pm", "archived",
  "legacy-revoked", "legacy-inactive"] as const;
const grants = projects.filter((p) => p !== "no-principal").map(id);
type Case = {
  name: string;
  live: 0 | 1;
  snapshot: boolean;
  expires?: string | null;
  status?: "suspended" | "revoked";
  actor?: boolean;
  archived?: boolean;
  otherMember?: boolean;
  noProjects?: boolean;
  viewer: boolean;
};
const cases: Case[] = [
  { name: "off-off", live: 0, snapshot: false, viewer: true },
  { name: "off-on", live: 0, snapshot: true, viewer: true },
  { name: "on-off", live: 1, snapshot: false, viewer: true },
  { name: "on-on", live: 1, snapshot: true, viewer: true },
  { name: "no-expiry", live: 1, snapshot: true, expires: null, viewer: true },
  { name: "expired", live: 1, snapshot: true, expires: PAST, viewer: false },
  { name: "expires-now", live: 1, snapshot: true, expires: NOW, viewer: false },
  { name: "suspended", live: 1, snapshot: true, status: "suspended", viewer: false },
  { name: "revoked", live: 1, snapshot: true, status: "revoked", viewer: false },
  { name: "not-viewer", live: 1, snapshot: true, actor: true, viewer: false },
  { name: "archived-member", live: 1, snapshot: true, archived: true, viewer: false },
  { name: "wrong-member", live: 1, snapshot: true, otherMember: true, viewer: false },
  { name: "no-snapshot-projects", live: 1, snapshot: true, noProjects: true, viewer: true },
];

async function seed(db: D1Database, configs: readonly Case[]) {
  const stmts: D1PreparedStatement[] = [];
  const add = (sql: string, ...args: (string | number | null)[]) =>
    stmts.push(db.prepare(sql).bind(...args));
  add(`INSERT INTO ai_providers
    (id,provider_key,display_name,adapter_type,created_at,updated_at) VALUES (?1,?1,?1,?1,?2,?2)`,
    id("provider"), T0);
  for (const [member, archived] of [["member", 0], ["retired", 1]] as const) {
    add(`INSERT INTO ai_members (id,name,provider_id,is_archived,created_at,updated_at)
      VALUES (?1,?1,?2,?3,?4,?4)`, id(member), id("provider"), archived, T0);
  }
  for (const p of projects) {
    add(`INSERT INTO projects (id,name,status,created_at,updated_at) VALUES (?1,?1,?2,?3,?3)`,
      id(p), p === "archived" ? "archived" : "active", T0);
    for (const m of ["member", "retired"]) {
      add(`INSERT INTO project_members (id,project_id,member_id,is_active,created_at,updated_at)
        VALUES (?1,?2,?3,?4,?5,?5)`, id("pm." + m + "." + p), id(p), id(m),
        p === "inactive-pm" ? 0 : 1, T0);
    }
  }
  for (const c of configs) {
    const connection = id("conn." + c.name);
    add(`INSERT INTO mcp_connections
      (id,display_name,member_id,qualification,status,include_main,secret_hash_current,
       created_at,updated_at,expires_at) VALUES (?1,?1,?2,?3,?4,?5,?6,?7,?7,?8)`,
      connection, id(c.archived ? "retired" : "member"), c.actor ? "actor" : "viewer",
      c.status ?? "active", c.live, "0".repeat(64), T0, c.expires === undefined ? FUTURE : c.expires);
    for (const p of projects) {
      if (p === "no-db") continue;
      const revoked = p === "revoked";
      add(`INSERT INTO mcp_connection_project_grants
        (id,connection_id,project_id,is_active,revoked_at,created_at,updated_at)
        VALUES (?1,?2,?3,?4,?5,?6,?6)`,
        id("grant." + c.name + "." + p), connection, id(p), revoked ? 0 : 1, revoked ? PAST : null, T0);
    }
  }
  const conv = (key: string, scope: string, proj: string | null, parent: string | null, archived = 0) =>
    add(`INSERT INTO conversations
      (id,scope_type,project_id,parent_conversation_id,is_archived,created_at,updated_at)
      VALUES (?1,?2,?3,?4,?5,?6,?6)`, id(key), scope, proj === null ? null : id(proj),
      parent === null ? null : id(parent), archived, T0);
  for (const p of projects) conv("stream." + p, "project_stream", p, null);
  conv("stream.archived-row", "project_stream", "a", null, 1);
  conv("main", "main", null, null);
  conv("main-wrong-project", "main", "a", null);
  conv("thread.project", "thread", "a", "stream.a");
  // A live matching project parent need not itself be project_stream.
  conv("thread.nested-project", "thread", "a", "thread.project");
  conv("thread.cross-project", "thread", "a", "stream.b");
  conv("thread.main", "thread", null, "main");
  conv("thread.main-wrong-parent-type", "thread", null, "thread.main");
  conv("thread.null-child-on-project", "thread", null, "stream.a");
  conv("thread.project-child-on-main", "thread", "a", "main");
  conv("thread.archived-parent", "thread", "a", "stream.archived-row");
  conv("thread.no-parent", "thread", "a", null);
  conv("thread.archived", "thread", "a", "stream.a", 1);
  conv("thread.orphan-probe", "thread", "a", "thread.nested-project");
  for (let i = 0; i < stmts.length; i += 32) await db.batch(stmts.slice(i, i + 32));
}

async function compare(db: D1Database, c: Case, projected = false) {
  const member = id(c.archived || c.otherMember ? "retired" : "member");
  const connection = id("conn." + c.name);
  const snapshotProjects = c.noProjects ? [] : grants;
  const ctx = { db, principal: { connection_id: connection, member_id: member,
    project_grants: snapshotProjects, include_main: c.snapshot }, observedAt: NOW } as C;
  const old = await db.prepare(OLD_BASE + IDS)
    .bind(connection, member, NOW, JSON.stringify(snapshotProjects), Number(c.snapshot)).all<{ id: string }>();
  const next = await q(ctx, IDS).all<{ id: string }>();
  const oldIds = old.results.map((r) => r.id);
  const ids = next.results.map((r) => r.id);
  expect(ids).toEqual(oldIds); // Entire ordered result, including any migration-seeded rows.
  if (!c.viewer) {
    expect(ids).toEqual([]);
    return;
  }
  const expected: string[] = [];
  if (!c.noProjects) {
    expected.push("stream.a", "stream.b", "thread.project");
    if (!projected) expected.push("thread.nested-project", "thread.orphan-probe",
      "stream.legacy-revoked", "stream.legacy-inactive");
  }
  if (c.live === 1 && c.snapshot) expected.push("main", "thread.main");
  expect(ids.filter((x) => x.startsWith(PREFIX))).toEqual(expected.map(id).sort());
}

describe("MCP read visibility: pre-U1 vs public q()", () => {
  let h: Harness | undefined;
  beforeAll(async () => {
    h = await createHarness();
    await seed(h.appDb, cases);
  }, 120_000);
  afterAll(async () => { await h?.dispose(); });
  it.each(cases)("$name", async (c) => {
    if (!h) throw new Error("Missing harness");
    await compare(h.appDb, c);
  });
});

it("rejects a dangling non-NULL parent and rejects each bad grant flag independently", async () => {
  // Normal migrated tables disallow these inconsistent states (FK + paired grant CHECK).
  // Project the three edge states over valid seeded rows in a separate disposable APP_DB;
  // do not turn constraints off, change any shared DB, or rewrite OLD_BASE / q().
  const h = await createHarness();
  const db = h.appDb;
  try {
    const c: Case = { name: "projection", live: 1, snapshot: true, viewer: true };
    await seed(db, [c]);
    await db.batch([
      db.prepare("ALTER TABLE conversations RENAME TO u1_source_conversations"),
      db.prepare(`CREATE VIEW conversations AS SELECT * FROM u1_source_conversations
        WHERE id <> 'u1.eq.thread.nested-project'`),
      db.prepare("ALTER TABLE mcp_connection_project_grants RENAME TO u1_source_grants"),
      db.prepare(`CREATE VIEW mcp_connection_project_grants AS
        SELECT id, connection_id, project_id,
          CASE WHEN project_id = 'u1.eq.legacy-inactive' THEN 0 ELSE is_active END AS is_active,
          CASE WHEN project_id = 'u1.eq.legacy-revoked' THEN '2026-01-02T00:00:00.000Z'
               ELSE revoked_at END AS revoked_at, created_at, updated_at
        FROM u1_source_grants`),
    ]);
    await compare(db, c, true);
  } finally {
    await h.dispose();
  }
}, 120_000);
