import { describe, expect, it } from "vitest";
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
