import { defaultWebCryptoSha256Hex, type HistoryMessage } from "@ai-chat-app/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import type { JobRow } from "../src/jobs/shared";
import { newId } from "../src/settings/members";
import { createHarness, type Harness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const initial = Date.parse("2026-01-01T00:00:00.000Z");
const hookTimeout = 120_000;
const testTimeout = 60_000;

type Fixture = {
  provider: string;
  providerKey: string;
  conversation: string;
  members: [string, string];
};

type Claim = {
  job: JobRow & { provider_key: string };
  lease_token: string;
  attempt_generation: number;
  lease_expires_at: string;
  session_plan: {
    mode: string;
    provider_session_id: string | null;
    execution_session_id: string | null;
  };
  auxiliary_context?: {
    project_documents?: Array<{
      id: string;
      title: string;
      content_md: string;
      updated_at: string;
    }>;
  };
  confirmed_history: Omit<HistoryMessage, "delivery_status">[];
};

function ownership(claim: Claim) {
  return { lease_token: claim.lease_token, attempt_generation: claim.attempt_generation };
}

describe("Unit S1: runner context (local fixture, Unit M schema)", () => {
  let harness: Harness;
  let app: ReturnType<typeof createApp>;
  let cookie: string;
  let clock = initial;

  const iso = () => new Date(clock).toISOString();
  const id = () => newId(clock);

  beforeAll(async () => {
    harness = await createHarness();
    app = createApp({ now: () => clock });
    const email = "b1-runner-owner@example.com";
    const password = "runner-test-password-1234";
    const auth = createAuth(harness.env, { allowSignUp: true });
    const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
    await harness.appDb
      .prepare(
        `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, 'Owner', ?, ?)`,
      )
      .bind(id(), user.id, iso(), iso())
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

  function post(path: string, body: object, runner: boolean) {
    return app.request(
      `${PUBLIC_ORIGIN}${path}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(runner
            ? { Authorization: `Bearer ${RUNNER_AUTH_TOKEN}` }
            : { Cookie: cookie, Origin: PUBLIC_ORIGIN }),
        },
        body: JSON.stringify(body),
      },
      harness.env,
    );
  }

  async function seed(
    providerForm: "uuid" | "legacy" = "uuid",
    providerUuid = id(),
  ): Promise<Fixture> {
    const providerKey = `runner-${providerUuid}`;
    const provider = providerForm === "legacy" ? providerKey : providerUuid;
    const conversation = id();
    const members: Fixture["members"] = [id(), id()];
    const db = harness.appDb;
    await db.batch([
      db
        .prepare(
          `INSERT INTO ai_providers (
           id, provider_key, display_name, adapter_type, supports_server_session, created_at, updated_at
         ) VALUES (?, ?, 'Codex', 'codex_exec', 1, ?, ?)`,
        )
        .bind(provider, providerKey, iso(), iso()),
      ...members.map((member) =>
        db
          .prepare(
            `INSERT INTO ai_members (id, name, provider_id, created_at, updated_at)
         VALUES (?, 'Member', ?, ?, ?)`,
          )
          .bind(member, provider, iso(), iso()),
      ),
      db
        .prepare(
          `INSERT INTO conversations (id, scope_type, created_at, updated_at) VALUES (?, 'main', ?, ?)`,
        )
        .bind(conversation, iso(), iso()),
    ]);
    return { provider, providerKey, conversation, members };
  }

  async function accept(fixture: Fixture, member = fixture.members[0]) {
    const messageId = id();
    const response = await post(
      `/api/v1/conversations/${fixture.conversation}/messages`,
      {
        message_id: messageId,
        content_md: `投稿 ${messageId}`,
        recipients: [{ member_id: member }],
      },
      false,
    );
    expect(response.status).toBe(200);
    const ack = (await response.json()) as { job_ids: string[] };
    const jobId = ack.job_ids[0];
    if (!jobId) throw new Error("Missing job ID");
    return { jobId, messageId };
  }

  function claim(fixture: Fixture, capabilities: unknown = { context_fetch_v1: true }) {
    return post(
      "/api/v1/runner/jobs/claim",
      {
        runner_id: "runner-test",
        runtime_env_id: "vm-a",
        eligible_provider_ids: [fixture.providerKey],
        capabilities,
      },
      true,
    );
  }

  async function take(
    fixture: Fixture,
    expectedJob: string,
    capabilities?: unknown,
  ): Promise<Claim> {
    const response = await claim(fixture, capabilities);
    expect(response.status).toBe(200);
    const result = (await response.json()) as Claim;
    expect(result.job.id).toBe(expectedJob);
    return result;
  }

  function report(claim: Claim, endpoint: string, body: object = {}) {
    return post(
      `/api/v1/runner/jobs/${claim.job.id}/${endpoint}`,
      {
        ...ownership(claim),
        ...body,
      },
      true,
    );
  }

  async function completion(
    claim: Claim,
    {
      runtimeEnvId = "vm-a",
      reportSessionId = true,
      providerSessionId = claim.session_plan.provider_session_id ?? "provider-session",
      discardSessionId,
    }: {
      runtimeEnvId?: string;
      reportSessionId?: boolean;
      providerSessionId?: string;
      discardSessionId?: string;
    } = {},
  ) {
    const content_md = "確定応答";
    const session_outcome = {
      mode: claim.session_plan.mode,
      provider_session_id: reportSessionId ? providerSessionId : undefined,
      discard_session_id: discardSessionId,
      actual_model: null,
      actual_effort: undefined,
      observed_model: undefined,
      usage: { input_tokens: 3, output_tokens: 2, thinking_tokens: undefined, total_tokens: 5 },
    };
    const payload_hash = await defaultWebCryptoSha256Hex(
      JSON.stringify({ content_md, runtime_env_id: runtimeEnvId, session_outcome }),
    );
    return {
      result_id: `${claim.job.id}:${claim.attempt_generation}`,
      payload_hash,
      session_outcome,
      payload: { content_md },
      runtime_env_id: runtimeEnvId,
    };
  }

  async function projectFixture() {
    const f = await seed(),
      p = id(),
      db = harness.appDb;
    await db.batch([
      db
        .prepare(
          "INSERT INTO projects (id,name,description,status,sort_order,created_at,updated_at) VALUES (?,?,'','active',0,?,?)",
        )
        .bind(p, p, iso(), iso()),
      db
        .prepare(
          "INSERT INTO project_members (id,project_id,member_id,is_active,created_at,updated_at) VALUES (?,?,?,1,?,?)",
        )
        .bind(id(), p, f.members[0], iso(), iso()),
      db
        .prepare("UPDATE conversations SET scope_type='project_stream',project_id=? WHERE id=?")
        .bind(p, f.conversation),
    ]);
    return { ...f, p };
  }
  async function doc(p: string, pinned = 1) {
    const key = id();
    await harness.appDb
      .prepare(
        "INSERT INTO documents (id,project_id,doc_kind,title,content_md,author_type,doc_status,is_pinned_context,revision,created_at,updated_at) VALUES (?,?,'project_note','文書','最初','user','canonical',?,4,?,?)",
      )
      .bind(key, p, pinned, iso(), iso())
      .run();
    return key;
  }
  async function active(f: Fixture, caps?: unknown) {
    return take(f, (await accept(f)).jobId, caps);
  }
  const document = (running: Claim, key: string) =>
    report(running, "context", { kind: "document", document_id: key });
  async function snapshot(job: string) {
    return harness.appDb
      .prepare("SELECT auxiliary_document_snapshot AS s FROM ai_jobs WHERE id=?")
      .bind(job)
      .first<{ s: string | null }>();
  }
  test(
    "1. claim stores exactly the delivered document revisions; empty re-claim clears its old snapshot",
    async () => {
      const f = await projectFixture(),
        a = await doc(f.p),
        b = await doc(f.p, 0);
      const r = await active(f);
      expect(JSON.parse((await snapshot(r.job.id))?.s ?? "null")).toEqual([{ id: a, revision: 4 }]);
      const docs = r.auxiliary_context?.project_documents;
      expect(docs).toEqual([{ id: a, title: "文書", content_md: "最初", updated_at: iso() }]);
      expect(JSON.stringify(r)).not.toContain("pinned_snapshot");
      expect(r.job).not.toHaveProperty("auxiliary_document_snapshot");
      await harness.appDb
        .prepare("UPDATE documents SET is_pinned_context=0 WHERE id IN (?,?)")
        .bind(a, b)
        .run();
      clock = Date.parse(r.lease_expires_at) + 1000;
      const again = await take(f, r.job.id, { context_fetch_v1: true, pinned_caps_v1: "bad" });
      expect((await snapshot(again.job.id))?.s).toBeNull();
      expect((await document(again, a)).status).toBe(409); // malformed capabilities: no features
      const noDocs = await active(await seed());
      expect((await snapshot(noDocs.job.id))?.s).toBeNull();
    },
    testTimeout,
  );
  test(
    "2. current document body, byte length and claim/current revision",
    async () => {
      const f = await projectFixture(),
        key = await doc(f.p),
        r = await active(f);
      const read = async () => {
        const response = await document(r, key);
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await read()).toMatchObject({
        kind: "document",
        job_id: r.job.id,
        attempt_generation: r.attempt_generation,
        document: {
          id: key,
          title: "文書",
          revision: 4,
          claim_revision: 4,
          revision_changed: false,
          content_md: "最初",
          content_bytes: 6,
        },
      });
      await harness.appDb
        .prepare("UPDATE documents SET revision=5,content_md=? WHERE id=?")
        .bind("更新🌱", key)
        .run();
      expect(await read()).toMatchObject({
        document: {
          revision: 5,
          claim_revision: 4,
          revision_changed: true,
          content_md: "更新🌱",
          content_bytes: 10,
        },
      });
    },
    testTimeout,
  );
  test(
    "3. revoked pin/member, stale status and newly pinned documents never expose text",
    async () => {
      const f = await projectFixture(),
        old = await doc(f.p),
        next = await doc(f.p, 0),
        r = await active(f),
        db = harness.appDb;
      const lose = async (k: string) => {
        const response = await document(r, k);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          error: "qualification_lost",
          job_id: r.job.id,
          attempt_generation: r.attempt_generation,
        });
      };
      await db
        .prepare("UPDATE documents SET is_pinned_context=1-is_pinned_context WHERE id IN (?,?)")
        .bind(old, next)
        .run();
      await lose(old);
      await lose(next);
      await db
        .prepare("UPDATE documents SET is_pinned_context=1, doc_status='draft' WHERE id=?")
        .bind(old)
        .run();
      await lose(old);
      await db.prepare("UPDATE documents SET doc_status='canonical' WHERE id=?").bind(old).run();
      await db
        .prepare("UPDATE project_members SET is_active=0 WHERE project_id=? AND member_id=?")
        .bind(f.p, f.members[0])
        .run();
      await lose(old);
    },
    testTimeout,
  );
  test(
    "4. stale token, generation, expiry, cancel, missing or disposed job: same non-disclosing conflict",
    async () => {
      const f = await projectFixture(),
        key = await doc(f.p),
        r = await active(f),
        db = harness.appDb;
      const ctx = { kind: "document", document_id: key };
      const attempts: Response[] = [
        await report(r, "context", { ...ctx, lease_token: r.lease_token + "x" }),
        await report(r, "context", {
          kind: "history_full",
          attempt_generation: r.attempt_generation + 1,
        }),
        await post("/api/v1/runner/jobs/" + id() + "/context", { ...ownership(r), ...ctx }, true),
      ];
      clock = Date.parse(r.lease_expires_at);
      attempts.push(await document(r, key));
      clock = initial;
      await db.prepare("UPDATE ai_jobs SET cancel_requested=1 WHERE id=?").bind(r.job.id).run();
      attempts.push(await document(r, key), await report(r, "context", { kind: "history_full" }));
      await db
        .prepare("UPDATE ai_jobs SET status='cancelled',cancel_requested=0 WHERE id=?")
        .bind(r.job.id)
        .run();
      attempts.push(await document(r, id()));
      expect(attempts.map((x) => x.status)).toEqual(attempts.map(() => 409));
      const bodies = await Promise.all(attempts.map((x) => x.text()));
      expect(new Set(bodies).size).toBe(1);
      expect(bodies[0]).not.toContain("最初");
      expect(bodies[0]).not.toContain(key);
    },
    testTimeout,
  );
  test(
    "5. exact 1MiB allowed; one additional UTF-8 byte returns metadata only",
    async () => {
      const f = await projectFixture(),
        key = await doc(f.p),
        r = await active(f);
      const max = "🌱".repeat(262144);
      await harness.appDb
        .prepare("UPDATE documents SET content_md=? WHERE id=?")
        .bind(max, key)
        .run();
      const ok = await document(r, key);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({
        document: { content_bytes: 1048576, content_md: max },
      });
      await harness.appDb
        .prepare("UPDATE documents SET content_md=content_md || 'x' WHERE id=?")
        .bind(key)
        .run();
      const large = await document(r, key);
      expect(large.status).toBe(200);
      expect(await large.json()).toEqual({
        error: "document_too_large",
        job_id: r.job.id,
        attempt_generation: r.attempt_generation,
        document: {
          id: key,
          title: "文書",
          revision: 4,
          claim_revision: 4,
          revision_changed: false,
          content_bytes: 1048577,
        },
      });
    },
    testTimeout,
  );
  test(
    "6. history concatenates to claim with 50-count / 64KiB caps, singleton, cursor and baton display",
    async () => {
      const f = await seed(),
        db = harness.appDb,
        docs = Array.from({ length: 60 }, (_, i) =>
          i < 51 ? "短文" : i === 55 ? "超".repeat(24000) : "境界".repeat(3400),
        );
      await db.batch(
        docs.map((body, i) =>
          db
            .prepare(
              "INSERT INTO messages (id,conversation_id,server_seq,turn_seq,sender_type,content_md,created_at,updated_at) VALUES (?,?,?,?,'user',?,?,?)",
            )
            .bind(id(), f.conversation, i + 1, i + 1, body, iso(), iso()),
        ),
      );
      await db
        .prepare("UPDATE conversations SET last_server_seq=?,last_turn_seq=? WHERE id=?")
        .bind(docs.length, docs.length, f.conversation)
        .run();
      const a = await accept(f);
      await db
        .prepare("UPDATE ai_jobs SET baton_source_type='ai_handoff' WHERE id=?")
        .bind(a.jobId)
        .run();
      await db
        .prepare("UPDATE messages SET structured_actions_json=? WHERE id=?")
        .bind(
          JSON.stringify({ successor_prompt: "後継", approval_payload: { ok: true } }),
          a.messageId,
        )
        .run();
      const r = await take(f, a.jobId);
      expect(r.confirmed_history.at(-1)?.content_md).toBe(
        '後継\n\n[approval_payload]\n{"ok":true}',
      );
      expect(r.confirmed_history.length).toBe(61);
      await db
        .prepare(
          "INSERT INTO messages (id,conversation_id,server_seq,turn_seq,sender_type,content_md,created_at,updated_at) VALUES (?,?,999,999,'user','AFTER',?,?)",
        )
        .bind(id(), f.conversation, iso(), iso())
        .run();
      const seen: Claim["confirmed_history"] = [],
        cursors = new Set<string>();
      let cursor: string | null = null;
      let oversized = false;
      do {
        const response = await report(r, "context", {
          kind: "history_full",
          ...(cursor ? { cursor } : {}),
        });
        expect(response.status).toBe(200);
        const text = await response.text();
        const p = JSON.parse(text) as {
          entries: Claim["confirmed_history"];
          next_cursor: string | null;
        };
        if (!seen.length) expect(p.entries.length).toBe(50);
        expect(p.entries.length).toBeLessThanOrEqual(50);
        expect(p.entries.length).toBeGreaterThan(0);
        if (new TextEncoder().encode(text).length > 65536) {
          expect(p.entries.length).toBe(1);
          expect(new TextEncoder().encode(p.entries[0]?.content_md).length).toBeGreaterThan(65536);
          oversized = true;
        }
        seen.push(...p.entries);
        cursor = p.next_cursor;
        if (cursor) {
          expect(cursors.has(cursor)).toBe(false);
          cursors.add(cursor);
        }
      } while (cursor);
      expect(oversized).toBe(true);
      expect(seen).toEqual(r.confirmed_history);
    },
    testTimeout,
  );
  test(
    "7. completed message and session head agree; replay matches, old session fallback remains compatible",
    async () => {
      const r = await active(await seed()),
        body = await completion(r),
        response = await report(r, "complete", body);
      expect(response.status).toBe(200);
      const ack = await response.json();
      const row = await harness.appDb
        .prepare(
          "SELECT j.result_message_id AS result_message_id,s.synced_history_fingerprint,s.synced_through_turn_seq,s.synced_through_server_seq FROM ai_execution_sessions s JOIN ai_jobs j ON j.id=s.last_committed_job_id WHERE j.id=?",
        )
        .bind(r.job.id)
        .first();
      expect(row).not.toBeNull();
      expect(ack).toMatchObject({ ...row, committed: true, result_id: body.result_id });
      const replay = await report(r, "complete", body);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(ack);
      await harness.appDb
        .prepare(
          "UPDATE ai_execution_sessions SET last_committed_job_id=NULL WHERE last_committed_job_id=?",
        )
        .bind(r.job.id)
        .run();
      const fallback = await report(r, "complete", body);
      expect(fallback.status).toBe(200);
      expect(await fallback.json()).toEqual({
        result_id: body.result_id,
        server_seq: row?.synced_through_server_seq,
        committed: true,
      });
    },
    testTimeout,
  );
});
