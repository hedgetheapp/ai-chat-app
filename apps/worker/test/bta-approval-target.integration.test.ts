import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import { getJob, type JobRow } from "../src/jobs/shared";
import { newId } from "../src/settings/members";
import { createHarness, type Harness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const initial = Date.parse("2026-06-01T00:00:00.000Z");
const hookTimeout = 120_000;
const testTimeout = 60_000;

type ClaimResponse = {
  job: JobRow;
  lease_token: string;
  attempt_generation: number;
};

type Fixture = {
  projectId: string;
  providerId: string;
  providerKey: string;
  conversationId: string;
  members: [string, string];
};

describe("BT-A2: approval target through the real runner and board routes", () => {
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
    const email = "bta2-board-owner@example.com";
    const password = "bta2-local-test-password-1234";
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

  function runnerPost(path: string, body: object, db = harness.appDb) {
    return app.request(
      `${PUBLIC_ORIGIN}${path}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${RUNNER_AUTH_TOKEN}`,
        },
        body: JSON.stringify(body),
      },
      { ...harness.env, APP_DB: db },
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

  async function claimJob(fixture: Fixture, runtimeEnvId = "vm-bta2"): Promise<ClaimResponse> {
    const res = await runnerPost("/api/v1/runner/jobs/claim", {
      runner_id: "runner-bta2",
      runtime_env_id: runtimeEnvId,
      eligible_provider_ids: [fixture.providerKey],
    });
    expect(res.status).toBe(200);
    return (await res.json()) as ClaimResponse;
  }

  type Target = { kind: "document_revision"; document_id: string; revision: number };
  type DetailResponse = {
    job: {
      status: string;
      result_message_id: string | null;
      approval_payload: unknown;
      verified_approval_target: Target | null;
    };
  };

  // Same schema as B8's real base document seed, plus the proposal's
  // explicit base_document_id/base_document_revision columns.
  async function seedDocuments(projectId: string) {
    const db = harness.appDb;
    const baseId = id();
    const proposalId = id();
    await db.batch([
      db
        .prepare(
          `INSERT INTO documents (
          id, project_id, doc_kind, title, content_md, author_type, doc_status,
          revision, is_pinned_context, created_at, updated_at
        ) VALUES (?, ?, 'note', 'Base', '# Before', 'user', 'canonical', 2, 0, ?, ?)`,
        )
        .bind(baseId, projectId, iso(), iso()),
      db
        .prepare(
          `INSERT INTO documents (
          id, project_id, doc_kind, title, content_md, author_type, doc_status,
          base_document_id, base_document_revision, revision, is_pinned_context, created_at, updated_at
        ) VALUES (?, ?, 'note', 'Proposal', '# After', 'user', 'proposal', ?, 2, 3, 0, ?, ?)`,
        )
        .bind(proposalId, projectId, baseId, iso(), iso()),
    ]);
    const target: Target = { kind: "document_revision", document_id: proposalId, revision: 3 };
    return { baseId, proposalId, target };
  }

  async function setup(docProject?: string) {
    const fixture = await seedFixture();
    const documents = await seedDocuments(docProject ?? fixture.projectId);
    const { jobId } = await acceptJob(fixture, fixture.members[0], "確認依頼");
    const claim = await claimJob(fixture);
    expect(claim.job.id).toBe(jobId);
    expect(
      (
        await runnerPost(`/api/v1/runner/jobs/${jobId}/started`, {
          lease_token: claim.lease_token,
          attempt_generation: claim.attempt_generation,
        })
      ).status,
    ).toBe(200);
    // A rejected request must not account for an elapsed interval either.
    clock += 5_000;
    return { fixture, jobId, claim, ...documents };
  }

  type Setup = Awaited<ReturnType<typeof setup>>;
  function requestApproval(setup: Setup, payload: unknown, db = harness.appDb) {
    return runnerPost(
      `/api/v1/runner/jobs/${setup.jobId}/request-approval`,
      {
        lease_token: setup.claim.lease_token,
        attempt_generation: setup.claim.attempt_generation,
        content_md: "この内容を確認してください",
        approval_payload: payload,
      },
      db,
    );
  }

  async function readDetail(jobId: string): Promise<DetailResponse> {
    const response = await userReq(`/api/v1/jobs/${jobId}`, "GET");
    expect(response.status).toBe(200);
    return (await response.json()) as DetailResponse;
  }

  async function assertSaved(setup: Setup, payload: unknown, expected: Target | null) {
    const db = harness.appDb;
    const row = await getJob(db, setup.jobId);
    expect(row?.status).toBe("waiting_approval");
    expect(row?.lease_token).toBeNull();
    expect(row?.result_message_id).toEqual(expect.any(String));

    const message = await db
      .prepare(
        "SELECT structured_actions_json, delivery_status FROM messages WHERE id = ? AND conversation_id = ?",
      )
      .bind(row!.result_message_id, setup.fixture.conversationId)
      .first<{ structured_actions_json: string; delivery_status: string }>();
    expect(message?.delivery_status).toBe("completed");
    expect(message?.structured_actions_json).toEqual(expect.any(String));
    const actions = JSON.parse(message!.structured_actions_json);
    expect(actions.kind).toBe("approval_request");
    expect(actions.approval_payload).toEqual(payload);
    if (expected) {
      expect(actions.verified_approval_target_v1).toEqual(expected);
    } else {
      expect(actions).not.toHaveProperty("verified_approval_target_v1");
    }

    const detail = await readDetail(setup.jobId);
    expect(detail.job.status).toBe("waiting_approval");
    expect(detail.job.result_message_id).toBe(row!.result_message_id);
    // Preserve the previously public payload exactly, without trusting it.
    expect(detail.job.approval_payload).toEqual(payload);
    expect(detail.job.verified_approval_target).toEqual(expected);
  }

  // Check the shared effects of the approval batch, not merely the status or
  // validation error: no reply/arrival, no sequence advance or lease release,
  // and no accounting change on rejection.
  async function snapshot(setup: Setup) {
    const db = harness.appDb;
    const conversationId = setup.fixture.conversationId;
    return {
      job: await getJob(db, setup.jobId),
      messages: (
        await db
          .prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY server_seq, id")
          .bind(conversationId)
          .all()
      ).results,
      conversation: await db
        .prepare("SELECT * FROM conversations WHERE id = ?")
        .bind(conversationId)
        .first(),
      sessions: (
        await db
          .prepare("SELECT * FROM ai_execution_sessions WHERE conversation_id = ? ORDER BY id")
          .bind(conversationId)
          .all()
      ).results,
      member: await db
        .prepare("SELECT total_active_sec FROM ai_members WHERE id = ?")
        .bind(setup.fixture.members[0])
        .first(),
    };
  }

  async function assertRejected(setup: Setup, payload: unknown, db = harness.appDb) {
    const before = await snapshot(setup);
    expect(before.job?.status).toBe("running");
    expect(before.job?.lease_token).toBe(setup.claim.lease_token);
    const response = await requestApproval(setup, payload, db);
    expect(response.status).toBe(400);
    expect(await snapshot(setup)).toEqual(before);
    const detail = await readDetail(setup.jobId);
    expect(detail.job.status).toBe("running");
    expect(detail.job.result_message_id).toBeNull();
    expect(detail.job.verified_approval_target).toBeNull();
  }

  test(
    "01: valid target is server-marked at save and publicly projected from the waiting job",
    async () => {
      const f = await setup();
      const payload = {
        approval_target: f.target,
        verified_approval_target_v1: { ...f.target, revision: 999 },
        opaque: "unchanged",
      };
      expect((await requestApproval(f, payload)).status).toBe(200);
      await assertSaved(f, payload, f.target);

      const comparison = await userReq(
        `/api/v1/documents/${f.proposalId}/revision-comparison`,
        "GET",
      );
      expect(comparison.status).toBe(200);
      expect(await comparison.json()).toMatchObject({
        proposal: {
          id: f.proposalId,
          revision: 3,
          project_id: f.fixture.projectId,
          base_document_id: f.baseId,
          base_document_revision: 2,
          doc_status: "proposal",
          content_md: "# After",
        },
        base: {
          id: f.baseId,
          revision: 2,
          project_id: f.fixture.projectId,
          doc_status: "canonical",
          content_md: "# Before",
        },
      });
    },
    testTimeout,
  );

  test(
    "02: target-less opaque JSON is accepted, with a null public target",
    async () => {
      const f = await setup();
      const payload = { ordinary: 1, document_id: f.proposalId };
      expect((await requestApproval(f, payload)).status).toBe(200);
      await assertSaved(f, payload, null);
    },
    testTimeout,
  );

  test(
    "03: the same marker name in payload cannot manufacture a validated target",
    async () => {
      const f = await setup();
      const payload = {
        verified_approval_target_v1: f.target,
        verified_approval_target: f.target,
      };
      expect((await requestApproval(f, payload)).status).toBe(200);
      await assertSaved(f, payload, null);
    },
    testTimeout,
  );

  test.each([
    { label: "null", make: (_target: Target) => null },
    { label: "extra key", make: (target: Target) => ({ ...target, extra: true }) },
    { label: "wrong kind", make: (target: Target) => ({ ...target, kind: "other" }) },
    { label: "non-integer", make: (target: Target) => ({ ...target, revision: 1.5 }) },
  ])(
    "04: malformed target ($label) is rejected without side effects",
    async ({ make }) => {
      const f = await setup();
      await assertRejected(f, { approval_target: make(f.target) });
    },
    testTimeout,
  );

  test(
    "05: unknown document id is rejected",
    async () => {
      const f = await setup();
      await assertRejected(f, { approval_target: { ...f.target, document_id: id() } });
    },
    testTimeout,
  );

  test(
    "06: mismatched proposal revision is rejected",
    async () => {
      const f = await setup();
      await assertRejected(f, { approval_target: { ...f.target, revision: 2 } });
    },
    testTimeout,
  );

  test(
    "07: valid proposal/base in another real project cannot be bound",
    async () => {
      const other = await seedFixture();
      const f = await setup(other.projectId);
      expect(f.fixture.projectId).not.toBe(other.projectId);
      await assertRejected(f, { approval_target: f.target });
    },
    testTimeout,
  );

  test(
    "08: the base revision changed since the proposal was created",
    async () => {
      const f = await setup();
      await harness.appDb
        .prepare("UPDATE documents SET revision = 10 WHERE id = ?")
        .bind(f.baseId)
        .run();
      await assertRejected(f, { approval_target: f.target });
    },
    testTimeout,
  );

  test(
    "09: a real D1 revision update after successful preflight must block the entire batch",
    async () => {
      const f = await setup();
      const db = harness.appDb;
      let injected = 0;

      // Proxy ONLY the specific read result, as a deterministic scheduling hook.
      // Both the read and the competing write still execute on the real harness DB.
      // All production batch statements are passed through unmodified.
      type Stmt = ReturnType<typeof db.prepare>;
      const wrap = (statement: Stmt): Stmt =>
        new Proxy(statement, {
          get(target, prop, receiver) {
            if (prop === "bind") {
              return (...values: unknown[]) => wrap(target.bind(...values));
            }
            if (prop === "first") {
              return async (...args: unknown[]) => {
                const result: unknown = await Reflect.apply(target.first, target, args);
                if (result && typeof result === "object" && "ok" in result && result.ok === 1) {
                  injected++;
                  expect(injected).toBe(1);
                  const changed = await db
                    .prepare(
                      "UPDATE documents SET revision = revision + 1 WHERE id = ? AND revision = ? RETURNING revision",
                    )
                    .bind(f.proposalId, f.target.revision)
                    .all<{ revision: number }>();
                  // Prove the competing write itself changed exactly one document.
                  // D1 meta.changes now includes the AFTER UPDATE history row;
                  // a stale expectation here would throw inside preflight (500)
                  // before the production batch can reject the race (400).
                  expect(changed.results).toEqual([{ revision: f.target.revision + 1 }]);
                }
                return result;
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      const wrappedDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              const stmt = target.prepare(sql);
              return /^\s*SELECT 1 AS ok WHERE\s+EXISTS\s*\(/i.test(sql) &&
                sql.includes("FROM documents p")
                ? wrap(stmt)
                : stmt;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await assertRejected(f, { approval_target: f.target }, wrappedDb);
      expect(injected).toBe(1);
      expect(
        await db
          .prepare("SELECT revision FROM documents WHERE id = ?")
          .bind(f.proposalId)
          .first<{ revision: number }>(),
      ).toEqual({ revision: 4 });
      expect(
        (
          await db
            .prepare(
              "SELECT revision, title, content_md FROM document_revisions WHERE document_id = ? ORDER BY revision",
            )
            .bind(f.proposalId)
            .all()
        ).results,
      ).toEqual([
        { revision: 3, title: "Proposal", content_md: "# After" },
        { revision: 4, title: "Proposal", content_md: "# After" },
      ]);
    },
    testTimeout,
  );

  test(
    "10: saved marker remains, but a changed proposal cannot be served as verified",
    async () => {
      const f = await setup();
      const payload = { approval_target: f.target };
      expect((await requestApproval(f, payload)).status).toBe(200);
      await assertSaved(f, payload, f.target);
      const db = harness.appDb;
      const before = await snapshot(f);
      await db.prepare("UPDATE documents SET revision = 4 WHERE id = ?").bind(f.proposalId).run();
      const detail = await readDetail(f.jobId);
      expect(detail.job.status).toBe("waiting_approval");
      expect(detail.job.approval_payload).toEqual(payload);
      expect(detail.job.verified_approval_target).toBeNull();
      expect(await snapshot(f)).toEqual(before);
    },
    testTimeout,
  );
});
