import { describe, expect, it } from "vitest";
import type { Auth } from "./auth";
import type { WorkerEnv } from "./env";
import { app, createApp } from "./index";
import { createUnauthFailureCounter } from "./observability/unauth-failures";

const env = {
  PUBLIC_ORIGIN: "https://app.example.com",
  RUNNER_AUTH_TOKEN: "dummy-runner-token",
  RUNNER_AUTH_TOKEN_NEXT: "dummy-next-runner-token",
} satisfies Partial<WorkerEnv>;

function expectSecurityHeaders(response: Response) {
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
}

describe("worker /health", () => {
  it("returns 200 with ok json payload", async () => {
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      service: "ai-chat-app-worker",
    });
  });

  it("sets all common security headers on normal and error responses", async () => {
    const health = await app.request("/health");
    expectSecurityHeaders(health);
    const missing = await app.request("/api/v1/no-such-route");
    expectSecurityHeaders(missing);
  });
});

describe("worker request guards", () => {
  it("rejects the wrong host before checking Origin", async () => {
    const failures = createUnauthFailureCounter(() => 0);
    const worker = createApp({ failures });

    const response = await worker.request(
      "https://wrong.example.com/api/auth/sign-in/email",
      {
        method: "POST",
        headers: { "X-Forwarded-Host": "app.example.com" },
      },
      env,
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("Location")).toBeNull();
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(failures.snapshot()).toEqual([{ windowStart: 0, counts: { host_mismatch: 1 } }]);
  });

  it("rejects sign-in without Origin before consuming the rate limit", async () => {
    let calls = 0;
    const response = await app.request(
      `${env.PUBLIC_ORIGIN}/api/auth/sign-in/email`,
      { method: "POST" },
      {
        ...env,
        SIGNIN_RATE_LIMITER: {
          async limit() {
            calls += 1;
            return { success: true };
          },
        },
      },
    );

    expect(response.status).toBe(403);
    expect(calls).toBe(0);
  });

  it("rate limits sign-in by CF-Connecting-IP before calling the auth handler", async () => {
    const keys: string[] = [];
    let handlerCalls = 0;
    const authFor = (() => ({
      api: { getSession: async () => ({ response: null, headers: new Headers() }) },
      handler: async () => {
        handlerCalls += 1;
        return new Response();
      },
    })) as unknown as (env: WorkerEnv) => Auth;
    const worker = createApp({ authFor });

    const response = await worker.request(
      `${env.PUBLIC_ORIGIN}/api/auth/sign-in/email`,
      {
        method: "POST",
        headers: { "CF-Connecting-IP": "203.0.113.7", Origin: env.PUBLIC_ORIGIN },
      },
      {
        ...env,
        SIGNIN_RATE_LIMITER: {
          async limit({ key }: { key: string }) {
            keys.push(key);
            return { success: false };
          },
        },
      },
    );

    expect(response.status).toBe(429);
    expect(keys).toEqual(["203.0.113.7"]);
    expect(handlerCalls).toBe(0);
  });

  it("limits social sign-in with the existing binding, after Origin and before auth", async () => {
    const keys: string[] = [];
    const failures = createUnauthFailureCounter(() => 0);
    let handlerCalls = 0;
    const authFor = (() => ({
      handler: async () => {
        handlerCalls += 1;
        return Response.json({ ok: true });
      },
    })) as unknown as (env: WorkerEnv) => Auth;
    const worker = createApp({ failures, authFor, now: () => 0 });
    const bindings = {
      ...env,
      GOOGLE_CLIENT_ID: "dummy-google-id",
      GOOGLE_CLIENT_SECRET: "dummy-google-secret",
      SIGNIN_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          keys.push(key);
          return { success: false };
        },
      },
    };
    const send = (origin?: string) =>
      worker.request(
        `${env.PUBLIC_ORIGIN}/api/auth/sign-in/social`,
        {
          method: "POST",
          headers: {
            ...(origin ? { Origin: origin } : {}),
            "CF-Connecting-IP": "203.0.113.8",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ provider: "google" }),
        },
        bindings,
      );
    expect((await send()).status).toBe(403);
    expect(keys).toEqual([]);
    const response = await send(env.PUBLIC_ORIGIN);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "too_many_requests" });
    expectSecurityHeaders(response);
    expect(keys).toEqual(["203.0.113.8"]);
    expect(handlerCalls).toBe(0);
    expect(failures.snapshot()).toEqual([
      { windowStart: 0, counts: { origin_rejected: 1, sign_in_rate_limited: 1 } },
    ]);
  });

  it("shares the email/social sign-in allowance per IP, not across IPs", async () => {
    let now = 0;
    const received: unknown[] = [];
    const authFor = (() => ({
      handler: async (request: Request) => {
        received.push(await request.json());
        return Response.json({ ok: true });
      },
    })) as unknown as (env: WorkerEnv) => Auth;
    const worker = createApp({ now: () => now, authFor });
    const bindings = {
      ...env,
      GOOGLE_CLIENT_ID: "dummy-google-id",
      GOOGLE_CLIENT_SECRET: "dummy-google-secret",
      SIGNIN_RATE_LIMIT_MAX: 1,
      SIGNIN_RATE_LIMIT_WINDOW_SEC: 60,
    };
    const send = (route: string, ip: string, body: object) =>
      worker.request(
        `${env.PUBLIC_ORIGIN}/api/auth/sign-in/${route}`,
        {
          method: "POST",
          headers: { "CF-Connecting-IP": ip, Origin: env.PUBLIC_ORIGIN },
          body: JSON.stringify(body),
        },
        bindings,
      );
    const input = { provider: "google" };
    expect((await send("email", "203.0.113.8", { email: "dummy@example.invalid" })).status).toBe(
      200,
    );
    expect((await send("social", "203.0.113.8", input)).status).toBe(429);
    expect((await send("social", "203.0.113.9", input)).status).toBe(200);
    now += 60_000;
    expect((await send("social", "203.0.113.8", input)).status).toBe(200);
    expect(received).toEqual([
      { email: "dummy@example.invalid" },
      {
        provider: "google",
        callbackURL: `${env.PUBLIC_ORIGIN}/login?g=ok`,
        errorCallbackURL: `${env.PUBLIC_ORIGIN}/login?g=failed`,
        disableRedirect: true,
      },
      {
        provider: "google",
        callbackURL: `${env.PUBLIC_ORIGIN}/login?g=ok`,
        errorCallbackURL: `${env.PUBLIC_ORIGIN}/login?g=failed`,
        disableRedirect: true,
      },
    ]);
  });

  it("does not expose sign-up or dispatch HEAD to Better Auth get-session", async () => {
    const signUp = await app.request(
      `${env.PUBLIC_ORIGIN}/api/auth/sign-up/email`,
      { method: "POST", headers: { Origin: env.PUBLIC_ORIGIN } },
      env,
    );
    const headSession = await app.request(
      `${env.PUBLIC_ORIGIN}/api/auth/get-session`,
      { method: "HEAD" },
      env,
    );

    expect(signUp.status).toBe(404);
    expect(headSession.status).toBe(404);
  });

  it("rejects a Runner request with only a session cookie", async () => {
    const response = await app.request(
      `${env.PUBLIC_ORIGIN}/api/v1/runner/pending`,
      { headers: { Cookie: "__Secure-better-auth.session_token=dummy-session" } },
      env,
    );

    expect(response.status).toBe(401);
  });

  it("rejects a Runner request without Bearer before checking any Origin", async () => {
    const response = await app.request(
      `${env.PUBLIC_ORIGIN}/api/v1/runner/pending`,
      { method: "POST" },
      env,
    );

    expect(response.status).toBe(401);
  });

  it.each([env.RUNNER_AUTH_TOKEN, env.RUNNER_AUTH_TOKEN_NEXT])(
    "returns 404 for the unimplemented Runner route with a valid Bearer",
    async (token) => {
      const response = await app.request(
        `${env.PUBLIC_ORIGIN}/api/v1/runner/pending`,
        { method: "POST", headers: { Authorization: `Bearer ${token}` } },
        env,
      );

      expect(response.status).toBe(404);
    },
  );
});

describe("worker /api/v1/me", () => {
  it("forwards the session deletion cookie on 401", async () => {
    const cookie = "__Secure-better-auth.session_token=; Max-Age=0; Path=/";
    const headers = new Headers();
    headers.append("Set-Cookie", cookie);
    const authFor = (() => ({
      api: { getSession: async () => ({ response: null, headers }) },
      handler: async () => new Response(),
    })) as unknown as (env: WorkerEnv) => Auth;
    const worker = createApp({ authFor });

    const response = await worker.request(`${env.PUBLIC_ORIGIN}/api/v1/me`, {}, env);

    expect(response.status).toBe(401);
    expectSecurityHeaders(response);
    expect(response.headers.getSetCookie()).toContain(cookie);
  });

  it("forwards the session update cookie on 500 when APP_DB cannot be read", async () => {
    const cookie = "__Secure-better-auth.session_token=updated-session; Path=/";
    const headers = new Headers();
    headers.append("Set-Cookie", cookie);
    const authFor = (() => ({
      api: { getSession: async () => ({ response: { user: { id: "subject-1" } }, headers }) },
      handler: async () => new Response(),
    })) as unknown as (env: WorkerEnv) => Auth;
    const worker = createApp({ authFor });

    const response = await worker.request(`${env.PUBLIC_ORIGIN}/api/v1/me`, {}, env);

    expect(response.status).toBe(500);
    expectSecurityHeaders(response);
    expect(response.headers.getSetCookie()).toContain(cookie);
  });
});

describe("worker PUBLIC_ORIGIN configuration", () => {
  it.each([{}, { PUBLIC_ORIGIN: "not-a-url" }])(
    "returns 500 for /api/v1/me and 200 for /health with configuration %j",
    async (invalidEnv) => {
      const me = await app.request(`${env.PUBLIC_ORIGIN}/api/v1/me`, {}, invalidEnv);
      const health = await app.request(`${env.PUBLIC_ORIGIN}/health`, {}, invalidEnv);

      expect(me.status).toBe(500);
      expect(health.status).toBe(200);
    },
  );

  it("returns 401 with a valid PUBLIC_ORIGIN and 500 when it is missing or invalid", async () => {
    const authFor = (() => ({
      api: { getSession: async () => ({ response: null, headers: new Headers() }) },
      handler: async () => new Response(),
    })) as unknown as (env: WorkerEnv) => Auth;
    const worker = createApp({ authFor });
    const url = `${env.PUBLIC_ORIGIN}/api/v1/me`;
    const { PUBLIC_ORIGIN: _publicOrigin, ...envWithoutPublicOrigin } = env;

    const valid = await worker.request(url, { method: "GET" }, env);
    const missing = await worker.request(url, { method: "GET" }, envWithoutPublicOrigin);
    const invalid = await worker.request(
      url,
      { method: "GET" },
      {
        ...env,
        PUBLIC_ORIGIN: "not-a-url",
      },
    );

    expect(valid.status).toBe(401);
    expect(missing.status).toBe(500);
    expect(invalid.status).toBe(500);
  });
});
