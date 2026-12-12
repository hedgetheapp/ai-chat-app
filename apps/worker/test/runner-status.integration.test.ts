import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { createApp } from "../src/index";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const heartbeatUrl = `${PUBLIC_ORIGIN}/api/v1/runner/heartbeat`;
const statusUrl = `${PUBLIC_ORIGIN}/api/v1/runner/status`;

const heartbeat = {
  runner_id: "runner-1",
  host_label: "host-1",
  boot_id: "boot-1",
  ws_connected: true,
  active_jobs_count: 2,
  provider_health_json: { codex: { available: true } },
};

function postHeartbeat(harness: Harness, body: unknown, token?: string) {
  return harness.dispatchFetch(heartbeatUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

function getStatus(harness: Harness, cookie: string) {
  return harness.dispatchFetch(statusUrl, {
    headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN },
  });
}

async function signIn(harness: Harness): Promise<string> {
  const email = "runner-status-owner@example.com";
  const password = "runner-test-password-1234";
  const auth = createAuth(harness.env, { allowSignUp: true });
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: "Owner" } });
  const iso = new Date().toISOString();

  await harness.appDb
    .prepare(
      `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
       VALUES (?, ?, 'Owner', ?, ?)`,
    )
    .bind("01ARZ3NDEKTSV4RRFFQ69G5FAV", user.id, iso, iso)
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
  return session.split(";", 1).join("");
}

describe("Runner heartbeat and status", () => {
  let harness: Harness;
  let cookie: string;

  beforeAll(async () => {
    harness = await createHarness();
    cookie = await signIn(harness);
  }, 120_000);

  beforeEach(async () => {
    await harness.appDb.prepare("DELETE FROM runner_heartbeats").run();
  });

  function currentHarness(): Harness {
    return harness;
  }

  it("rejects missing and incorrect Runner credentials", async () => {
    const harness = currentHarness();
    const missing = await postHeartbeat(harness, heartbeat);
    const incorrect = await postHeartbeat(harness, heartbeat, "wrong-runner-token");

    expect(missing.status).toBe(401);
    expect(incorrect.status).toBe(401);
  });

  it("stores an authenticated heartbeat and returns it through the UI route", async () => {
    const harness = currentHarness();
    const clientTimestamp = "2000-01-01T00:00:00.000Z";
    const before = Date.now();
    const posted = await postHeartbeat(
      harness,
      { ...heartbeat, last_heartbeat_at: clientTimestamp },
      RUNNER_AUTH_TOKEN,
    );
    const after = Date.now();

    expect(posted.status).toBe(200);
    const accepted = await posted.json<{ accepted: boolean; last_heartbeat_at: string }>();
    const storedAt = Date.parse(accepted.last_heartbeat_at);
    expect(accepted).toEqual({
      accepted: true,
      last_heartbeat_at: new Date(storedAt).toISOString(),
    });
    expect(storedAt).toBeGreaterThanOrEqual(before);
    expect(storedAt).toBeLessThanOrEqual(after);

    const response = await getStatus(harness, cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      judged_at: expect.any(String),
      online_window_sec: 150,
      runners: [
        {
          runner_id: "runner-1",
          host_label: "host-1",
          boot_id: "boot-1",
          ws_connected: true,
          active_jobs_count: 2,
          provider_health: { codex: { available: true } },
          last_heartbeat_at: accepted.last_heartbeat_at,
          age_sec: expect.any(Number),
          status: "online",
        },
      ],
    });
  });

  it("updates one row and preserves a JSON string as supplied", async () => {
    const harness = currentHarness();
    const first = await postHeartbeat(harness, heartbeat, RUNNER_AUTH_TOKEN);
    expect(first.status).toBe(200);

    const providerHealthJson = ' { "codex": { "available": false } } ';
    const second = await postHeartbeat(
      harness,
      {
        ...heartbeat,
        host_label: "host-2",
        boot_id: "boot-2",
        ws_connected: false,
        active_jobs_count: 0,
        provider_health_json: providerHealthJson,
      },
      RUNNER_AUTH_TOKEN,
    );
    expect(second.status).toBe(200);
    const accepted = await second.json<{ accepted: boolean; last_heartbeat_at: string }>();

    const { results } = await harness.appDb.prepare("SELECT * FROM runner_heartbeats").all();
    expect(results).toEqual([
      {
        runner_id: "runner-1",
        host_label: "host-2",
        boot_id: "boot-2",
        ws_connected: 0,
        active_jobs_count: 0,
        provider_health_json: providerHealthJson,
        last_heartbeat_at: accepted.last_heartbeat_at,
      },
    ]);
  });

  it("rejects invalid fields and enforces the provider health limit in bytes", async () => {
    const harness = currentHarness();

    for (const fields of [
      { runner_id: "" },
      { host_label: "x".repeat(201) },
      { active_jobs_count: -1 },
      { active_jobs_count: 1.5 },
      { ws_connected: 1 },
      { provider_health_json: "invalid JSON" },
      { provider_health_json: JSON.stringify("あ".repeat(1365)) },
    ]) {
      const response = await postHeartbeat(harness, { ...heartbeat, ...fields }, RUNNER_AUTH_TOKEN);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_input" });
    }

    const atLimit = await postHeartbeat(
      harness,
      { ...heartbeat, provider_health_json: JSON.stringify("あ".repeat(1364) + "xx") },
      RUNNER_AUTH_TOKEN,
    );
    expect(atLimit.status).toBe(200);
  });

  it("requires a UI session even when Runner credentials are supplied", async () => {
    const harness = currentHarness();
    const anonymous = await harness.dispatchFetch(statusUrl, {
      headers: { Origin: PUBLIC_ORIGIN },
    });
    const bearerOnly = await harness.dispatchFetch(statusUrl, {
      headers: { Origin: PUBLIC_ORIGIN, Authorization: `Bearer ${RUNNER_AUTH_TOKEN}` },
    });

    expect(anonymous.status).toBe(401);
    expect(bearerOnly.status).toBe(401);
  });

  it("classifies runners from their elapsed age and clamps future timestamps to zero", async () => {
    const harness = currentHarness();
    const base = Date.now();
    const rows = [
      { id: "a-online", timestamp: new Date(base - 120_500).toISOString(), health: null },
      { id: "b-offline", timestamp: new Date(base - 151_500).toISOString(), health: "{" },
      { id: "c-future", timestamp: new Date(base + 60_000).toISOString(), health: null },
    ];

    await harness.appDb.batch(
      rows.map(({ id, timestamp, health }) =>
        harness.appDb
          .prepare(
            `INSERT INTO runner_heartbeats (
               runner_id, host_label, boot_id, provider_health_json, last_heartbeat_at
             ) VALUES (?, 'host', 'boot', ?, ?)`,
          )
          .bind(id, health, timestamp),
      ),
    );

    const response = await getStatus(harness, cookie);
    expect(response.status).toBe(200);
    const body = await response.json<{
      judged_at: string;
      online_window_sec: number;
      runners: unknown[];
    }>();
    const judgedAtMs = Date.parse(body.judged_at);
    const age = (timestamp: string) =>
      Math.max(0, Math.floor((judgedAtMs - Date.parse(timestamp)) / 1000));

    expect(body.online_window_sec).toBe(150);
    expect(body.runners).toEqual(
      rows.map(({ id, timestamp }, index) => ({
        runner_id: id,
        host_label: "host",
        boot_id: "boot",
        ws_connected: false,
        active_jobs_count: 0,
        provider_health: null,
        last_heartbeat_at: timestamp,
        age_sec: index === 2 ? 0 : age(timestamp),
        status: index === 1 ? "offline" : "online",
      })),
    );
  });

  it("returns an empty list before the first heartbeat", async () => {
    const harness = currentHarness();
    const response = await getStatus(harness, cookie);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      judged_at: expect.any(String),
      online_window_sec: 150,
      runners: [],
    });
  });

  it("enforces the 150-second online boundary in milliseconds (L-01)", async () => {
    const harness = currentHarness();
    const judgedAtMs = Date.parse("2026-12-13T00:05:00.000Z");
    const exactOnlineAt = new Date(judgedAtMs - 150_000).toISOString();
    const oneMsPastAt = new Date(judgedAtMs - 150_001).toISOString();

    await harness.appDb.batch([
      harness.appDb
        .prepare(
          `INSERT INTO runner_heartbeats (
             runner_id, host_label, boot_id, provider_health_json, last_heartbeat_at
           ) VALUES ('a-exact-150s', 'host', 'boot', NULL, ?)`,
        )
        .bind(exactOnlineAt),
      harness.appDb
        .prepare(
          `INSERT INTO runner_heartbeats (
             runner_id, host_label, boot_id, provider_health_json, last_heartbeat_at
           ) VALUES ('b-past-150s', 'host', 'boot', NULL, ?)`,
        )
        .bind(oneMsPastAt),
    ]);

    const app = createApp({ now: () => judgedAtMs });
    const response = await app.fetch(
      new Request(statusUrl, {
        headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN },
      }),
      harness.env,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      judged_at: new Date(judgedAtMs).toISOString(),
      online_window_sec: 150,
      runners: [
        {
          runner_id: "a-exact-150s",
          host_label: "host",
          boot_id: "boot",
          ws_connected: false,
          active_jobs_count: 0,
          provider_health: null,
          last_heartbeat_at: exactOnlineAt,
          age_sec: 150,
          status: "online",
        },
        {
          runner_id: "b-past-150s",
          host_label: "host",
          boot_id: "boot",
          ws_connected: false,
          active_jobs_count: 0,
          provider_health: null,
          last_heartbeat_at: oneMsPastAt,
          age_sec: 150,
          status: "offline",
        },
      ],
    });
  });

  it("ignores older heartbeats so the stored row never rewinds (Q-02)", async () => {
    const harness = currentHarness();
    let clockMs = Date.parse("2026-12-13T00:10:00.000Z");
    const app = createApp({ now: () => clockMs });

    const newer = await app.fetch(
      new Request(heartbeatUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${RUNNER_AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          ...heartbeat,
          host_label: "host-newer",
          boot_id: "boot-newer",
          ws_connected: true,
          active_jobs_count: 3,
          provider_health_json: { codex: { available: true } },
        }),
      }),
      harness.env,
    );
    expect(newer.status).toBe(200);

    clockMs = Date.parse("2026-12-13T00:09:59.999Z");
    const older = await app.fetch(
      new Request(heartbeatUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${RUNNER_AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          ...heartbeat,
          host_label: "host-older",
          boot_id: "boot-older",
          ws_connected: false,
          active_jobs_count: 0,
          provider_health_json: { codex: { available: false } },
        }),
      }),
      harness.env,
    );
    expect(older.status).toBe(200);

    const { results } = await harness.appDb.prepare("SELECT * FROM runner_heartbeats").all();
    expect(results).toEqual([
      {
        runner_id: "runner-1",
        host_label: "host-newer",
        boot_id: "boot-newer",
        ws_connected: 1,
        active_jobs_count: 3,
        provider_health_json: JSON.stringify({ codex: { available: true } }),
        last_heartbeat_at: "2026-12-13T00:10:00.000Z",
      },
    ]);
  });
});
