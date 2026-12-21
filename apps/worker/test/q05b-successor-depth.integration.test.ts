import { generateUuidV7 } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import type { DocumentDetail } from "../src/documents/types";
import { createApp } from "../src/index";
import { createHarness, type Harness, PUBLIC_ORIGIN } from "./harness";

const seedTimestamp = "2026-12-13T00:00:00.000Z";
const hops = 64;
let harness: Harness;
let app: ReturnType<typeof createApp>;
let cookie: string;
const ids: string[] = [];
let time = Date.parse(seedTimestamp);

function nextId(): string {
  return generateUuidV7({
    timestampMs: ++time,
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
}

function at(i: number): string {
  const id = ids[i];
  if (id === undefined) throw new Error(`Missing fixture node #${i}`);
  return id;
}

// A new counter per measured HTTP request. Never count fixture construction, prepare or bind.
// Fail closed on unknown execution methods; batch executes its input statements, not one query.
function measuredEnv(source: Harness["env"]) {
  const sqlLog: string[] = [];
  const statements = new WeakMap<object, { raw: D1PreparedStatement; sql: string }>();
  const databases = new WeakMap<object, D1Database>();

  function statement(raw: D1PreparedStatement, sql: string): D1PreparedStatement {
    const wrapped = new Proxy(raw, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (key === "bind") {
          return (...args: unknown[]) =>
            statement(Reflect.apply(value, target, args) as D1PreparedStatement, sql);
        }
        if (key === "first" || key === "all" || key === "raw" || key === "run") {
          return (...args: unknown[]) => {
            sqlLog.push(sql);
            return Reflect.apply(value, target, args);
          };
        }
        throw new Error(`Unmetered D1 statement method: ${String(key)}`);
      },
    });
    statements.set(wrapped, { raw, sql });
    return wrapped;
  }

  // Also wrap sessions, since middleware may use them instead of the binding directly.
  function database<T extends object>(raw: T): T {
    return new Proxy(raw, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (key === "prepare") {
          return (sql: string) =>
            statement(Reflect.apply(value, target, [sql]) as D1PreparedStatement, sql);
        }
        if (key === "withSession") {
          return (...args: unknown[]) => database(Reflect.apply(value, target, args) as object);
        }
        if (key === "getBookmark") return value.bind(target);
        if (key === "batch") {
          return (items: D1PreparedStatement[]) => {
            const entries = items.map((item) => {
              const entry = statements.get(item);
              if (!entry) throw new Error("Unmetered statement in D1 batch");
              return entry;
            });
            sqlLog.push(...entries.map(({ sql }) => sql));
            return Reflect.apply(value, target, [entries.map(({ raw: original }) => original)]);
          };
        }
        // In particular, do not incorrectly count an exec() script as one SQL statement.
        throw new Error(`Unmetered D1 binding/session method: ${String(key)}`);
      },
    });
  }

  const env = new Proxy(source, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (
        value === null ||
        typeof value !== "object" ||
        typeof value.prepare !== "function" ||
        typeof value.batch !== "function"
      ) {
        return value;
      }
      const existing = databases.get(value);
      if (existing) return existing;
      const wrapped = database<D1Database>(value);
      databases.set(value, wrapped);
      return wrapped;
    },
  });
  return { env, sqlLog };
}

async function post(path: string, body: Record<string, unknown>, expected: number) {
  const response = await app.request(
    `${PUBLIC_ORIGIN}${path}`,
    {
      method: "POST",
      headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    harness.env,
  );
  const json = (await response.json()) as {
    document: Pick<DocumentDetail, "id" | "doc_status" | "revision">;
  };
  expect(response.status, JSON.stringify(json)).toBe(expected);
  return json.document;
}

beforeAll(async () => {
  harness = await createHarness();
  app = createApp({ now: () => time });
  const email = "q05b-depth@example.com";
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
  ]);

  const root = await post(
    "/api/v1/documents",
    {
      operation_id: "q05b-root",
      project_id: "proj-1",
      title: "Q05B root",
      content_md: "root",
      doc_kind: "project_primary",
      doc_status: "canonical",
    },
    201,
  );
  ids.push(root.id);
  let base = root;
  for (let i = 1; i <= hops; i += 1) {
    const id = nextId();
    const ts = new Date(time).toISOString();
    await db
      .prepare(
        `INSERT INTO documents (
           id, project_id, doc_kind, title, content_md,
           author_type, author_member_id, doc_status, base_document_id, base_document_revision,
           is_pinned_context, revision, created_at, updated_at
         ) VALUES (?, 'proj-1', 'ai_artifact', ?, 'body',
                   'ai_member', 'member-1', 'proposal', ?, ?, 0, 1, ?, ?)`,
      )
      .bind(id, `revision ${i}`, base.id, base.revision, ts, ts)
      .run();
    // Real approval archives the old canonical and inserts the audit row used by fallback.
    base = await post(
      `/api/v1/documents/${id}/approve-revision`,
      {
        expected_proposal_revision: 1,
        expected_base_revision: base.revision,
        approval_message_id: nextId(),
      },
      200,
    );
    expect(base.id).toBe(id);
    expect(base.doc_status).toBe("canonical");
    ids.push(id);
  }
}, 240_000);

afterAll(async () => {
  await harness?.dispose();
}, 120_000);

async function detail(i: number) {
  const { env, sqlLog } = measuredEnv(harness.env);
  const response = await createApp({ now: () => time }).request(
    `${PUBLIC_ORIGIN}/api/v1/documents/${at(i)}`,
    { headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN } },
    env,
  );
  const json = (await response.json()) as { document: DocumentDetail };
  expect(response.status, JSON.stringify(json)).toBe(200);
  expect(json.document.id).toBe(at(i));
  return { doc: json.document, sqlLog };
}

describe("Q-05-B: document detail successor lookup", () => {
  test("one authenticated GET on a 64-hop fallback chain uses at most 50 SQL statements", async () => {
    const { doc, sqlLog } = await detail(0);
    expect(doc.successor_document_id).toBe(at(1));
    // Positive controls: the route used this meter and reached an archived approved successor.
    expect(sqlLog.some((sql) => /\b(?:FROM|JOIN)\s+audit_logs\b/i.test(sql))).toBe(true);
    expect(sqlLog.length, `SQL statements for this GET: ${sqlLog.length}`).toBeLessThanOrEqual(50);
  }, 60_000);

  test("canonical at exactly hop 16 is returned", async () => {
    const start = hops - 16;
    const { doc } = await detail(start);
    expect(doc.successor_document_id).toBe(at(start + 1));
    expect(doc.latest_canonical_document_id).toBe(at(hops));
  }, 60_000);

  test("canonical at hop 17 is outside the limit; direct successor is preserved", async () => {
    const start = hops - 17;
    const { doc } = await detail(start);
    expect(doc.successor_document_id).toBe(at(start + 1));
    expect(doc.latest_canonical_document_id).toBeNull();
  }, 60_000);
});
