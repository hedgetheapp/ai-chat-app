import { generateUuidV7 } from "@ai-chat-app/shared";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import type { DocumentDetail, DocumentWithAuthor } from "../src/documents/types";
import { createApp } from "../src/index";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const hookTimeout = 120_000;
const testTimeout = 60_000;

let harness: Harness;
let app: ReturnType<typeof createApp>;
let cookie: string;
let clock = Date.parse("2026-12-13T01:00:00.000Z");

function tick(ms = 1000): number {
  clock += ms;
  return clock;
}

function nextId(): string {
  return generateUuidV7({
    timestampMs: tick(),
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
}

async function rawApi<T = unknown>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const response = await app.request(
    `${PUBLIC_ORIGIN}${path}`,
    {
      method,
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        Origin: PUBLIC_ORIGIN,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    harness.env,
  );
  return { status: response.status, body: (await response.json()) as T };
}

async function api<T = unknown>(
  path: string,
  expectedStatus: number,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const { status, body: json } = await rawApi<T>(path, method, body);
  expect(status, JSON.stringify(json)).toBe(expectedStatus);
  return json;
}

const seedTimestamp = "2026-12-13T00:00:00.000Z";

beforeAll(async () => {
  harness = await createHarness();
  app = createApp({ now: () => clock });

  const email = "fix-d@example.com";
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
        `INSERT INTO ai_providers
           (id, provider_key, display_name, adapter_type,
            supports_model_selection, supports_effort_selection, supports_server_session,
            created_at, updated_at)
         VALUES ('prov-1', 'codex_exec', 'Codex', 'codex', 1, 1, 1, ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
    db.prepare(
      `INSERT INTO ai_provider_models
           (id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled, sort_order)
         VALUES ('pm-model-1', 'prov-1', 'gpt-5-codex', 'GPT-5 Codex', '["low","medium","high"]', 1, 1, 0)`,
    ),
    db
      .prepare(
        `INSERT INTO ai_members
           (id, name, provider_id, default_model, default_effort, created_at, updated_at)
         VALUES ('member-1', 'Neon', 'prov-1', 'gpt-5-codex', 'medium', ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
         VALUES ('proj-1', 'Project One', '', 'active', 0, ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
         VALUES ('proj-2', 'Project Two', '', 'active', 1, ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO project_members (id, project_id, member_id, created_at, updated_at)
         VALUES ('pm-1', 'proj-1', 'member-1', ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
  ]);
}, hookTimeout);

afterAll(async () => {
  await harness?.dispose();
}, hookTimeout);

const internal = new Set([
  "summary_cache",
  "summary_source_sha256",
  "summary_algo_version",
  "content_sha256",
]);
function expectPublic(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    expect(internal.has(key), key).toBe(false);
    expectPublic(child);
  }
}

test(
  "create, replay, get, list and patch expose the public document only",
  async () => {
    const body = {
      operation_id: nextId(),
      title: "Fix D",
      content_md: "original text",
      project_id: "proj-1",
    };
    const created = await api<{ document: DocumentWithAuthor }>(
      "/api/v1/documents",
      201,
      "POST",
      body,
    );
    expectPublic(created);
    expect(created.document.author.type).toBe("user");
    const id = created.document.id;
    const replay = await api("/api/v1/documents", 200, "POST", body);
    expectPublic(replay);
    expect(replay).toEqual(created);
    const url = `/api/v1/documents/${id}`;
    const old = "OLD-CACHE-FIX-D-DO-NOT-EXPOSE";
    const db = harness.appDb;
    // Deliberately use a unique cached summary; don't confuse a test match with public text.
    await db.prepare("UPDATE documents SET summary_cache = ? WHERE id = ?").bind(old, id).run();
    const before = await db
      .prepare("SELECT summary_source_sha256 FROM documents WHERE id = ?")
      .bind(id)
      .first<{ summary_source_sha256: string | null }>();
    expect(before?.summary_source_sha256).toMatch(/^[0-9a-f]{64}$/);
    await db
      .prepare("UPDATE documents SET content_md = ? WHERE id = ?")
      .bind("corrected text", id)
      .run();
    const stale = await db
      .prepare("SELECT summary_source_sha256, summary_cache FROM documents WHERE id = ?")
      .bind(id)
      .first();
    expect(stale).toEqual({ summary_source_sha256: null, summary_cache: old });
    const detail = await api<{ document: DocumentDetail }>(url, 200);
    expectPublic(detail);
    expect(JSON.stringify(detail)).not.toContain(old);
    expect(detail.document.content_md).toBe("corrected text");
    const list = await api<{ documents: DocumentWithAuthor[] }>(
      "/api/v1/projects/proj-1/documents",
      200,
    );
    expectPublic(list);
    expect(list.documents.some((row) => row.id === id)).toBe(true);
    const edited = await api<{ document: DocumentWithAuthor }>(url, 200, "PATCH", {
      expected_revision: detail.document.revision,
      title: "corrected title",
    });
    expectPublic(edited);
    expect(edited.document.title).toBe("corrected title");
    expect(JSON.stringify(edited)).not.toContain(old);
  },
  testTimeout,
);

test(
  "both note lists opt in at the SQL projection, preserving default body and author",
  async () => {
    const db = harness.appDb;
    const content = "Synthetic long note body.\n".repeat(1800);
    type ListItem = DocumentWithAuthor & { summary_cache?: string | null };
    for (const { path, projectId } of [
      { path: "/api/v1/projects/proj-2/documents", projectId: "proj-2" },
      { path: "/api/v1/documents/unaffiliated", projectId: null },
    ]) {
      const { document: fresh } = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        201,
        "POST",
        {
          operation_id: nextId(),
          title: "Fresh fixture",
          content_md: content,
          project_id: projectId,
        },
      );
      const { document: stale } = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        201,
        "POST",
        {
          operation_id: nextId(),
          title: "Stale fixture",
          content_md: content,
          project_id: projectId,
        },
      );
      await db
        .prepare("UPDATE documents SET summary_cache = ? WHERE id = ?")
        .bind("Current cached summary", fresh.id)
        .run();
      await db
        .prepare("UPDATE documents SET summary_cache = ? WHERE id = ?")
        .bind("Stale summary must not be exposed", stale.id)
        .run();
      // The existing 0028 trigger invalidates the source hash; no recompute
      // or body load should happen in a metadata-only query.
      await db
        .prepare("UPDATE documents SET content_md = ?, doc_status = 'archived' WHERE id = ?")
        .bind(`${content}new`, stale.id)
        .run();
      const queries: string[] = [];
      const traced = {
        prepare(sql: string) {
          if (sql.includes("FROM documents d")) queries.push(sql);
          return db.prepare(sql);
        },
      } as D1Database;
      async function list(query: string) {
        const response = await app.request(
          PUBLIC_ORIGIN + path + query,
          { headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN } },
          { ...harness.env, APP_DB: traced },
        );
        expect(response.status).toBe(200);
        return ((await response.json()) as { documents: ListItem[] }).documents;
      }
      const full = await list("?include_archived=true");
      expectPublic(full); // Existing default still hides all storage fields.
      expect(full.find((row) => row.id === fresh.id)?.content_md).toBe(content);
      expect(full.find((row) => row.id === stale.id)?.content_md).toBe(`${content}new`);
      expect(await list("?include_archived=true&include_body=true")).toEqual(full);
      expect(await list("?include_archived=true&include_body=unexpected")).toEqual(full);
      queries.length = 0;
      const lightweight = await list("?include_archived=true&include_body=false");
      expect(queries).toHaveLength(1);
      expect(queries[0]).not.toMatch(/\bd\.(?:content_md|\*)/i);
      expect(queries[0]).toContain("'' AS content_md");
      expect(lightweight).toEqual(
        full.map((document) => ({
          ...document,
          content_md: "",
          summary_cache: document.id === fresh.id ? "Current cached summary" : null,
        })),
      );
      expect(JSON.stringify(lightweight).length).toBeLessThan(JSON.stringify(full).length / 10);
      expect(JSON.stringify(lightweight)).not.toContain("Stale summary must not be exposed");
      expect(await list("?include_body=false")).toEqual(
        lightweight.filter((document) => document.doc_status !== "archived"),
      );
      // Detail is not a light projection, even with the query string.
      const detail = await api<{ document: DocumentDetail }>(
        `/api/v1/documents/${fresh.id}?include_body=false`,
        200,
      );
      expectPublic(detail);
      expect(detail.document.content_md).toBe(content);
    }
  },
  testTimeout,
);

test(
  "both comparison records and the approval response keep author but omit storage columns",
  async () => {
    const { document: base } = await api<{ document: DocumentWithAuthor }>(
      "/api/v1/documents",
      201,
      "POST",
      {
        operation_id: nextId(),
        title: "base",
        content_md: "initial",
        project_id: "proj-1",
        doc_kind: "project_primary",
        doc_status: "canonical",
      },
    );
    const id = nextId();
    await harness.appDb
      .prepare(`
    INSERT INTO documents (id, project_id, doc_kind, title, content_md, author_type, author_member_id,
      doc_status, base_document_id, base_document_revision, is_pinned_context, revision, created_at, updated_at)
    VALUES (?, 'proj-1', 'ai_artifact', 'updated', 'replacement', 'ai_member', 'member-1',
      'proposal', ?, ?, 0, 1, ?, ?)
  `)
      .bind(id, base.id, base.revision, seedTimestamp, seedTimestamp)
      .run();
    const url = `/api/v1/documents/${id}`;
    const compared = await api<{ base: DocumentWithAuthor; proposal: DocumentWithAuthor }>(
      url + "/revision-comparison",
      200,
    );
    expectPublic(compared);
    expect(compared.base.id).toBe(base.id);
    expect(compared.proposal.author.display_name).toBe("Neon");
    const approved = await api<{ document: DocumentWithAuthor; base_document: { id: string } }>(
      url + "/approve-revision",
      200,
      "POST",
      {
        expected_proposal_revision: 1,
        expected_base_revision: base.revision,
        approval_message_id: nextId(),
      },
    );
    expectPublic(approved);
    expect(approved.document.doc_status).toBe("canonical");
    expect(approved.document.author.display_name).toBe("Neon");
    expect(approved.base_document.id).toBe(base.id);
  },
  testTimeout,
);
