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
  history_transfer_mode?: "delta_verified";
  session_plan: {
    history_transfer?: {
      mode: "delta_verified";
      synced_fingerprint: string;
      synced_through_turn_seq: number;
      synced_through_server_seq: number;
      base_fingerprint: string;
      base_entry_ids: string[];
      delta_entry_count: number;
      full_entry_count: number;
    };
    mode: string;
    provider_session_id: string | null;
    execution_session_id: string | null;
  };
  confirmed_history: Omit<HistoryMessage, "delivery_status">[];
};

// On legacy wire shapes both keys are absent, not serialized as null or "full".
function expectLegacyWire(claim: Claim) {
  expect(claim).not.toHaveProperty("history_transfer_mode");
  expect(claim.session_plan).not.toHaveProperty("history_transfer");
}

function ownership(claim: Claim) {
  return {
    lease_token: claim.lease_token,
    attempt_generation: claim.attempt_generation,
  };
}

describe("§4 Worker claim history delta (isolated D1)", () => {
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
    const { user } = await auth.api.signUpEmail({
      body: { email, password, name: "Owner" },
    });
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

  function post(path: string, body: object, runner: boolean, env = harness.env) {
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
      env,
    );
  }

  async function seed(
    providerForm: "uuid" | "legacy" = "uuid",
    providerUuid = id(),
  ): Promise<Fixture> {
    const providerKey = providerUuid === "chatgpt_plan" ? providerUuid : `runner-${providerUuid}`;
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

  function claim(
    fixture: Fixture,
    capabilities: unknown = { context_fetch_v1: true },
    env = harness.env,
  ) {
    return post(
      "/api/v1/runner/jobs/claim",
      {
        runner_id: "runner-test",
        runtime_env_id: "vm-a",
        eligible_provider_ids: [fixture.providerKey],
        capabilities,
      },
      true,
      env,
    );
  }

  async function take(
    fixture: Fixture,
    expectedJob: string,
    capabilities?: unknown,
    env = harness.env,
  ): Promise<Claim> {
    const response = await claim(fixture, capabilities, env);
    expect(response.status).toBe(200);
    const result = (await response.json()) as Claim;
    expect(result.job.id).toBe(expectedJob);
    return result;
  }

  function report(claim: Claim, endpoint: string, body: object = {}, env = harness.env) {
    return post(
      `/api/v1/runner/jobs/${claim.job.id}/${endpoint}`,
      {
        ...ownership(claim),
        ...body,
      },
      true,
      env,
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
      usage: {
        input_tokens: 3,
        output_tokens: 2,
        thinking_tokens: undefined,
        total_tokens: 5,
      },
    };
    const payload_hash = await defaultWebCryptoSha256Hex(
      JSON.stringify({
        content_md,
        runtime_env_id: runtimeEnvId,
        session_outcome,
      }),
    );
    return {
      result_id: `${claim.job.id}:${claim.attempt_generation}`,
      payload_hash,
      session_outcome,
      payload: { content_md },
      runtime_env_id: runtimeEnvId,
    };
  }

  async function committed(f: Fixture, member: string) {
    const req = await accept(f, member);
    const first = await take(f, req.jobId);
    const response = await report(
      first,
      "complete",
      await completion(first, { providerSessionId: "p-" + member }),
    );
    expect(response.status).toBe(200);
    const ack = (await response.json()) as {
      result_message_id: string;
      synced_history_fingerprint: string;
      synced_through_turn_seq: number;
      synced_through_server_seq: number;
    };
    expect(ack.result_message_id).toBeTypeOf("string");
    return { req, ack };
  }
  async function turns(gap: boolean) {
    const f = await seed();
    const own = await committed(f, f.members[0]);
    const other = gap ? await committed(f, f.members[1]) : null;
    const next = await accept(f);
    return { f, own, other, next };
  }
  const opted = (f: Fixture, level: unknown, fetch: unknown = true) => ({
    context_fetch_v1: fetch,
    history_delta_v1: { [f.providerKey]: level },
  });
  const on = () => ({ ...harness.env, CONTEXT_HISTORY_DELTA: "on" });
  async function audit(r: Claim, mode: string, delta: number, full: number) {
    expect(
      await harness.appDb
        .prepare(
          "SELECT status,history_transfer_mode,history_delta_entry_count,history_full_entry_count FROM ai_jobs WHERE id=?",
        )
        .bind(r.job.id)
        .first(),
    ).toEqual({
      status: "running",
      history_transfer_mode: mode,
      history_delta_entry_count: delta,
      history_full_entry_count: full,
    });
    for (const key of [
      "history_transfer_mode",
      "history_delta_entry_count",
      "history_full_entry_count",
    ])
      expect(r.job).not.toHaveProperty(key);
  }

  test(
    "append: two intervening confirmed entries, ordered base IDs, current-only display override, matching audit",
    async () => {
      const { f, own, other, next } = await turns(true);
      if (!other) throw new Error("missing gap");
      await harness.appDb.batch([
        harness.appDb
          .prepare("UPDATE ai_jobs SET baton_source_type='ai_handoff' WHERE id=?")
          .bind(next.jobId),
        harness.appDb
          .prepare("UPDATE messages SET structured_actions_json=? WHERE id=?")
          .bind(JSON.stringify({ successor_prompt: "表示のみ" }), next.messageId),
      ]);
      const r = await take(f, next.jobId, opted(f, "append"), on());
      expect(r.history_transfer_mode).toBe("delta_verified");
      expect(r.session_plan.mode).toBe("reuse_provider_session");
      expect(r.session_plan.history_transfer).toEqual({
        mode: "delta_verified",
        synced_fingerprint: own.ack.synced_history_fingerprint,
        synced_through_turn_seq: own.ack.synced_through_turn_seq,
        synced_through_server_seq: own.ack.synced_through_server_seq,
        base_fingerprint: r.job.base_history_fingerprint,
        base_entry_ids: [
          own.req.messageId,
          own.ack.result_message_id,
          other.req.messageId,
          other.ack.result_message_id,
        ],
        delta_entry_count: 2,
        full_entry_count: 4,
      });
      expect(r.confirmed_history.map((m) => [m.id, m.content_md])).toEqual([
        [other.req.messageId, `投稿 ${other.req.messageId}`],
        [other.ack.result_message_id, "確定応答"],
        [next.messageId, "表示のみ"],
      ]);
      await audit(r, "delta_verified", 2, 4);
    },
    testTimeout,
  );

  test.each([
    ["empty_only", true, "full"],
    ["empty_only", false, "delta_verified"],
  ] as const)(
    "%s with gap=%s -> %s",
    async (level, gap, expected) => {
      const { f, next } = await turns(gap);
      const r = await take(f, next.jobId, opted(f, level), on());
      if (expected === "full") expectLegacyWire(r);
      else expect(r.history_transfer_mode).toBe(expected);
      expect(r.confirmed_history).toHaveLength(gap ? 5 : 1);
      if (gap) expect(r.session_plan.mode).toBe("fresh_with_history");
      else expect(r.session_plan.history_transfer?.base_entry_ids).toHaveLength(2);
      await audit(r, expected, 0, gap ? 4 : 2);
    },
    testTimeout,
  );

  test.each(["0".repeat(64), "malformed"])(
    "corrupt session hash falls back without failing job: %s",
    async (hash) => {
      const { f, next } = await turns(true);
      await harness.appDb
        .prepare("UPDATE ai_execution_sessions SET synced_history_fingerprint=? WHERE member_id=?")
        .bind(hash, f.members[0])
        .run();
      const r = await take(f, next.jobId, opted(f, "append"), on());
      expectLegacyWire(r);
      expect(r.session_plan.mode).toBe("fresh_with_history");
      expect(r.confirmed_history).toHaveLength(5);
      await audit(r, "full", 0, 4);
    },
    testTimeout,
  );

  test.each(["off", "unset", "no-fetch", "wrong-level", "other-provider", "non-chat"] as const)(
    "%s: no delta even with an exactly synced session",
    async (reason) => {
      const { f, next } = await turns(false);
      const env: typeof harness.env = on();
      if (reason === "off") env.CONTEXT_HISTORY_DELTA = "off";
      if (reason === "unset") delete env.CONTEXT_HISTORY_DELTA;
      if (reason === "non-chat")
        await harness.appDb.batch([
          harness.appDb
            .prepare("UPDATE ai_jobs SET job_type='task_organize' WHERE id=?")
            .bind(next.jobId),
          harness.appDb.prepare("UPDATE messages SET structured_actions_json=? WHERE id=?").bind(
            JSON.stringify({
              kind: "task_organize_request",
              target_date: "2026-01-01",
            }),
            next.messageId,
          ),
        ]);
      const caps =
        reason === "other-provider"
          ? { context_fetch_v1: true, history_delta_v1: { other: "append" } }
          : opted(
              f,
              reason === "wrong-level" ? true : "append",
              reason === "no-fetch" ? "true" : true,
            );
      const r = await take(f, next.jobId, caps, env);
      expectLegacyWire(r);
      expect(r.confirmed_history).toHaveLength(3);
      // Disabled negotiation does not disable legacy exact-fingerprint reuse.
      expect(r.session_plan.mode).toBe("reuse_provider_session");
      await audit(r, "full", 0, 2);
    },
    testTimeout,
  );

  test(
    "client_history_replay: negotiated capabilities do not change the full wire shape or audit",
    async () => {
      const f = await seed("legacy", "chatgpt_plan");
      const first = await committed(f, f.members[0]);
      const next = await accept(f);
      const r = await take(f, next.jobId, opted(f, "append"), on());
      expect(r.session_plan.mode).toBe("client_history_replay");
      expectLegacyWire(r);
      expect(r.confirmed_history.map((x) => x.id)).toEqual([
        first.req.messageId,
        first.ack.result_message_id,
        next.messageId,
      ]);
      await audit(r, "full", 0, 2);
    },
    testTimeout,
  );

  test(
    "ON → OFF: the live delta lease pages to EOF, equal to a real full claim at the same cutoff",
    async () => {
      const { f, own, other, next } = await turns(true);
      if (!other) throw new Error("missing intervening turn");
      // Force multiple pages and cover current-turn presentation, without changing the base.
      const shown = "x".repeat(70_000);
      await harness.appDb.batch([
        harness.appDb
          .prepare("UPDATE ai_jobs SET baton_source_type='ai_handoff' WHERE id=?")
          .bind(next.jobId),
        harness.appDb
          .prepare("UPDATE messages SET structured_actions_json=? WHERE id=?")
          .bind(JSON.stringify({ successor_prompt: shown }), next.messageId),
      ]);
      const caps = opted(f, "append");
      const r = await take(f, next.jobId, caps, on());
      expect(r.history_transfer_mode).toBe("delta_verified");
      expect(r.session_plan.history_transfer?.delta_entry_count).toBe(2);
      expect(r.confirmed_history.map((x) => x.id)).toEqual([
        other.req.messageId,
        other.ack.result_message_id,
        next.messageId,
      ]);
      await audit(r, "delta_verified", 2, 4);
      const off = { ...harness.env, CONTEXT_HISTORY_DELTA: "off" };
      const assembled: Claim["confirmed_history"] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      let pages = 0;
      do {
        expect(clock).toBeLessThan(Date.parse(r.lease_expires_at));
        const page = await report(
          r,
          "context",
          {
            kind: "history_full",
            ...(cursor === null ? {} : { cursor }),
          },
          off,
        );
        expect(page.status).toBe(200);
        const body = (await page.json()) as {
          kind: string;
          job_id: string;
          attempt_generation: number;
          entries: Claim["confirmed_history"];
          next_cursor: string | null;
        };
        expect(body).toMatchObject({
          kind: "history_full",
          job_id: r.job.id,
          attempt_generation: r.attempt_generation,
        });
        expect(body.entries.length).toBeGreaterThan(0);
        assembled.push(...body.entries);
        cursor = body.next_cursor;
        if (cursor !== null) {
          expect(typeof cursor).toBe("string");
          expect(seen.has(cursor)).toBe(false);
          seen.add(cursor);
        }
        expect(++pages).toBeLessThanOrEqual(5);
      } while (cursor !== null);
      expect(pages).toBeGreaterThan(1);
      expect(assembled.map((x) => x.id)).toEqual([
        own.req.messageId,
        own.ack.result_message_id,
        other.req.messageId,
        other.ack.result_message_id,
        next.messageId,
      ]);
      expect(assembled.at(-1)?.content_md).toBe(shown);

      // Only AFTER the final page, expire the mock clock. A real full re-claim of the
      // same job preserves its cutoff/identity, so the oracle includes every wire field.
      clock = Date.parse(r.lease_expires_at) + 1;
      const full = await take(f, next.jobId, caps, off);
      expect(full.attempt_generation).toBe(r.attempt_generation + 1);
      expect(full.job).toMatchObject({
        history_cutoff_turn_seq: r.job.history_cutoff_turn_seq,
        history_cutoff_server_seq: r.job.history_cutoff_server_seq,
        base_history_fingerprint: r.job.base_history_fingerprint,
      });
      expect(full.confirmed_history).toEqual(assembled);
      expectLegacyWire(full);
      await audit(full, "full", 0, 4);

      const completed = await report(full, "complete", await completion(full), off);
      expect(completed.status).toBe(200);
      const ack = (await completed.json()) as { result_message_id: string };
      const later = await accept(f);
      const freshAttempt = await take(f, later.jobId, caps, off);
      expect(freshAttempt.attempt_generation).toBe(1);
      expectLegacyWire(freshAttempt);
      expect(freshAttempt.confirmed_history.map((x) => x.id)).toEqual([
        ...assembled.map((x) => x.id),
        ack.result_message_id,
        later.messageId,
      ]);
      await audit(freshAttempt, "full", 0, 6);
    },
    testTimeout,
  );

  test(
    "nonempty delta → complete → immediately following claim uses the committed fingerprint and position",
    async () => {
      const { f, own, other, next } = await turns(true);
      if (!other) throw new Error("missing intervening turn");
      const caps = opted(f, "append"),
        env = on();
      const r = await take(f, next.jobId, caps, env);
      expect(r.history_transfer_mode).toBe("delta_verified");
      expect(r.session_plan.history_transfer).toMatchObject({
        synced_fingerprint: own.ack.synced_history_fingerprint,
        delta_entry_count: 2,
        full_entry_count: 4,
      });
      expect(r.confirmed_history.map((x) => x.id)).toEqual([
        other.req.messageId,
        other.ack.result_message_id,
        next.messageId,
      ]);
      const completed = await report(r, "complete", await completion(r), env);
      expect(completed.status).toBe(200);
      const ack = (await completed.json()) as typeof own.ack;
      expect(ack.result_message_id).toEqual(expect.any(String));
      expect(ack.synced_history_fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(ack.synced_history_fingerprint).not.toBe(own.ack.synced_history_fingerprint);
      expect(ack.synced_through_turn_seq).toBe(r.job.turn_seq);
      expect(ack.synced_through_server_seq).toBeGreaterThan(own.ack.synced_through_server_seq);
      const later = await accept(f);
      const again = await take(f, later.jobId, caps, env);
      expect(again.history_transfer_mode).toBe("delta_verified");
      expect(again.session_plan.mode).toBe("reuse_provider_session");
      expect(again.session_plan.provider_session_id).toBe(r.session_plan.provider_session_id);
      expect(again.session_plan.history_transfer).toEqual({
        mode: "delta_verified",
        synced_fingerprint: ack.synced_history_fingerprint,
        synced_through_turn_seq: ack.synced_through_turn_seq,
        synced_through_server_seq: ack.synced_through_server_seq,
        base_fingerprint: ack.synced_history_fingerprint,
        base_entry_ids: [
          own.req.messageId,
          own.ack.result_message_id,
          other.req.messageId,
          other.ack.result_message_id,
          next.messageId,
          ack.result_message_id,
        ],
        delta_entry_count: 0,
        full_entry_count: 6,
      });
      expect(again.confirmed_history.map((x) => x.id)).toEqual([later.messageId]);
      await audit(again, "delta_verified", 0, 6);
    },
    testTimeout,
  );

  test.each([65_537, 1_048_576, 1_048_577])(
    "whole display entry JSON: %i bytes",
    async (size) => {
      const { f, other, next } = await turns(true);
      if (!other) throw new Error("missing gap");
      const empty = await harness.appDb
        .prepare(
          "SELECT id,turn_seq,server_seq,sender_type,sender_member_id,'' AS content_md FROM messages WHERE id=?",
        )
        .bind(other.req.messageId)
        .first<Omit<HistoryMessage, "delivery_status">>();
      if (!empty) throw new Error("missing display row");
      const overhead = new TextEncoder().encode(JSON.stringify(empty)).length;
      // SQL constructs the payload locally. Escaping and Unicode count as UTF-8 wire JSON, not JS .length.
      const prefix = '文"';
      const prefixBytes = new TextEncoder().encode(JSON.stringify(prefix)).length - 2;
      await harness.appDb
        .prepare(
          "UPDATE messages SET content_md=? || substr(hex(zeroblob((? + 1) / 2)), 1, ?) WHERE id=?",
        )
        .bind(
          prefix,
          size - overhead - prefixBytes,
          size - overhead - prefixBytes,
          other.req.messageId,
        )
        .run();
      const r = await take(f, next.jobId, opted(f, "append"), on());
      const measured = r.confirmed_history.find((x) => x.id === other.req.messageId);
      expect(new TextEncoder().encode(JSON.stringify(measured)).length).toBe(size);
      const oversized = size > 1_048_576;
      if (oversized) expectLegacyWire(r);
      else expect(r.history_transfer_mode).toBe("delta_verified");
      expect(r.confirmed_history).toHaveLength(oversized ? 5 : 3);
      await audit(r, oversized ? "full" : "delta_verified", oversized ? 0 : 2, 4);
    },
    testTimeout,
  );

  test(
    "reservation no-op cannot publish a delta or a running audit",
    async () => {
      const { f, next } = await turns(true);
      // Only in this local DB, and only this row. Mimic a lost row-level reservation.
      await harness.appDb
        .prepare(`CREATE TRIGGER s4_skip_reservation BEFORE UPDATE OF in_flight_job_id
      ON ai_execution_sessions WHEN NEW.in_flight_job_id IS NOT NULL BEGIN SELECT RAISE(IGNORE); END`)
        .run();
      try {
        const res = await claim(f, opted(f, "append"), on());
        expect(res.status).toBe(409);
        expect(
          await harness.appDb
            .prepare("SELECT status,history_transfer_mode FROM ai_jobs WHERE id=?")
            .bind(next.jobId)
            .first(),
        ).toEqual({ status: "queued", history_transfer_mode: null });
      } finally {
        await harness.appDb.prepare("DROP TRIGGER s4_skip_reservation").run();
      }
    },
    testTimeout,
  );

  test(
    "late confirmed sibling in the synced turn is after (turn, server)",
    async () => {
      const f = await seed(),
        own = await committed(f, f.members[0]),
        late = id();
      const db = harness.appDb;
      await db.batch([
        db
          .prepare("UPDATE conversations SET last_server_seq=last_server_seq+1 WHERE id=?")
          .bind(f.conversation),
        db
          .prepare(`INSERT INTO messages(id,conversation_id,server_seq,turn_seq,sender_type,sender_member_id,content_md,
        delivery_status,created_at,updated_at) SELECT ?,id,last_server_seq,?,'ai_member',?,'late sibling',
        'completed',?,? FROM conversations WHERE id=?`)
          .bind(late, own.ack.synced_through_turn_seq, f.members[1], iso(), iso(), f.conversation),
      ]);
      const next = await accept(f),
        r = await take(f, next.jobId, opted(f, "append"), on());
      expect(r.confirmed_history.map((m) => m.id)).toEqual([late, next.messageId]);
      expect(r.session_plan.history_transfer?.base_entry_ids).toEqual([
        own.req.messageId,
        own.ack.result_message_id,
        late,
      ]);
      await audit(r, "delta_verified", 1, 3);
    },
    testTimeout,
  );

  test(
    "changed fingerprint between selection and atomic reservation cannot claim",
    async () => {
      const { f, next } = await turns(true);
      let observed = false,
        changed = false;
      const db = new Proxy(harness.appDb, {
        get(real, key) {
          if (key === "prepare")
            return (sql: string) => {
              if (/SELECT id, provider_session_id, synced_history_fingerprint/.test(sql))
                observed = true;
              return real.prepare(sql);
            };
          if (key === "batch")
            return async (statements: D1PreparedStatement[]) => {
              if (observed && !changed) {
                changed = true;
                await real
                  .prepare(
                    "UPDATE ai_execution_sessions SET synced_history_fingerprint=? WHERE member_id=?",
                  )
                  .bind("d".repeat(64), f.members[0])
                  .run();
              }
              return real.batch(statements);
            };
          const value = Reflect.get(real, key);
          return typeof value === "function" ? value.bind(real) : value;
        },
      });
      const res = await claim(f, opted(f, "append"), { ...on(), APP_DB: db });
      expect(changed).toBe(true);
      expect(res.status).toBe(409);
      expect(
        await harness.appDb
          .prepare("SELECT status,history_transfer_mode FROM ai_jobs WHERE id=?")
          .bind(next.jobId)
          .first(),
      ).toEqual({ status: "queued", history_transfer_mode: null });
      expect(
        await harness.appDb
          .prepare("SELECT in_flight_job_id FROM ai_execution_sessions WHERE member_id=?")
          .bind(f.members[0])
          .first(),
      ).toEqual({ in_flight_job_id: null });
    },
    testTimeout,
  );

  test(
    "100 base entries / 200 KiB raw text: negotiated wire size <=20% of legacy claim",
    async () => {
      const wire = new TextEncoder();
      async function measure(delta: boolean) {
        const f = await seed();
        // 96 immutable earlier messages + two complete (request,reply) turns = 100 base entries.
        // IDs always have UUID length. The final origin is not part of the 200 KiB base.
        const pairBytes = wire.encode("投稿 " + id()).length + wire.encode("確定応答").length;
        const padding = 200 * 1024 - 2 * pairBytes;
        const statements: D1PreparedStatement[] = [];
        const db = harness.appDb;
        for (let i = 0; i < 96; i++) {
          const bytes = Math.floor(padding / 96) + (i < padding % 96 ? 1 : 0);
          statements.push(
            db
              .prepare(`INSERT INTO messages(id,conversation_id,server_seq,turn_seq,sender_type,
          content_md,delivery_status,created_at,updated_at) VALUES(?,?,?,?,'user',?,'accepted',?,?)`)
              .bind(id(), f.conversation, i + 1, i + 1, "x".repeat(bytes), iso(), iso()),
          );
        }
        statements.push(
          db
            .prepare("UPDATE conversations SET last_server_seq=96,last_turn_seq=96 WHERE id=?")
            .bind(f.conversation),
        );
        await db.batch(statements);
        await committed(f, f.members[0]);
        await committed(f, f.members[1]);
        const next = await accept(f);
        const res = await claim(f, opted(f, "append"), {
          ...harness.env,
          CONTEXT_HISTORY_DELTA: delta ? "on" : "off",
        });
        expect(res.status).toBe(200);
        const text = await res.text(),
          r = JSON.parse(text) as Claim;
        expect(r.job.id).toBe(next.jobId);
        if (delta) {
          expect(r.session_plan.mode).toBe("reuse_provider_session");
          expect(r.session_plan.history_transfer?.base_entry_ids).toHaveLength(100);
          expect(r.confirmed_history).toHaveLength(3);
          await audit(r, "delta_verified", 2, 100);
        } else {
          expectLegacyWire(r);
          // The old exact-fingerprint selection does not reuse a session across the 2 intervening entries.
          expect(r.session_plan.mode).toBe("fresh_with_history");
          expect(r.confirmed_history).toHaveLength(101);
          expect(
            r.confirmed_history
              .filter((m) => m.id !== next.messageId)
              .reduce((n, m) => n + wire.encode(m.content_md).length, 0),
          ).toBe(200 * 1024);
          await audit(r, "full", 0, 100);
        }
        return wire.encode(text).length;
      }
      const full = await measure(false),
        delta = await measure(true);
      expect(delta / full).toBeLessThanOrEqual(0.2);
      console.log("s4_fixture_wire_bytes", JSON.stringify({ full, delta }));
    },
    testTimeout,
  );
});
