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

describe("worker /health", () => {
  it("returns 200 with ok json payload", async () => {
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      service: "ai-chat-app-worker",
    });
  });

  it("sets X-Content-Type-Options: nosniff on API responses", async () => {
    const health = await app.request("/health");
    expect(health.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const missing = await app.request("/api/v1/no-such-route");
    expect(missing.headers.get("X-Content-Type-Options")).toBe("nosniff");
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
