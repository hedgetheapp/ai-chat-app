import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyOpenAiHttpError as classify } from "./openai-http-errors";

const errorBody = (code: unknown, type?: unknown) =>
  JSON.stringify({ error: { code, type, message: "subscription required; NEVER ECHO" } });

afterEach(() => vi.useRealTimers());

describe("HTTP classification, in contract order", () => {
  it.each([
    [
      "01 abort first",
      { status: null, networkErrorName: "AbortError" },
      "timeout",
      "PROVIDER_TEMPORARILY_UNAVAILABLE",
      "TIMEOUT",
    ],
    [
      "02 no response",
      { status: null, networkErrorName: "TypeError" },
      "network",
      "PROVIDER_TEMPORARILY_UNAVAILABLE",
      "NETWORK_ERROR",
    ],
    ["03 429", { status: 429 }, "rate_limited", "PROVIDER_RATE_LIMITED", "RATE_LIMITED"],
    ["04 401", { status: 401 }, "auth_invalid", "PROVIDER_AUTH_REQUIRED", "AUTH_REQUIRED"],
    [
      "05 403 grant before price",
      { status: 403, bodyText: errorBody("PAYMENT", "x.GRANT_CLIENT_RESTRICTED") },
      "client_restricted",
      "PROVIDER_AUTH_REQUIRED",
      "CLIENT_RESTRICTED",
    ],
    [
      "06 403 price",
      { status: 403, bodyText: errorBody(null, "X.PRICING") },
      "free_tier_changed",
      "PROVIDER_AUTH_REQUIRED",
      "FREE_TIER_CHANGED",
    ],
    [
      "07 403 fallback",
      { status: 403, bodyText: errorBody("ordinary") },
      "client_restricted",
      "PROVIDER_AUTH_REQUIRED",
      "CLIENT_RESTRICTED",
    ],
    ["08 404", { status: 404 }, "model_not_found", "PROVIDER_CONFIG_INVALID", "MODEL_NOT_FOUND"],
    ["09 400", { status: 400 }, "bad_request", "PROVIDER_CONFIG_INVALID", "HTTP_400"],
    [
      "10 500",
      { status: 500 },
      "server_error",
      "PROVIDER_TEMPORARILY_UNAVAILABLE",
      "TEMPORARILY_UNAVAILABLE",
    ],
    [
      "10 599",
      { status: 599 },
      "server_error",
      "PROVIDER_TEMPORARILY_UNAVAILABLE",
      "TEMPORARILY_UNAVAILABLE",
    ],
    ["11 other", { status: 418 }, "unknown", "PROVIDER_RESPONSE_INVALID", "UNKNOWN"],
    ["11 outside 5xx", { status: 600 }, "unknown", "PROVIDER_RESPONSE_INVALID", "UNKNOWN"],
  ] as const)("%s", (_name, input, kind, errorCode, providerStatus) => {
    expect(classify(input)).toEqual({ kind, errorCode, providerStatus });
  });

  it.each(["pass_required", "payment", "SUBSCRIPTION", "x.pricing-status"])(
    "accepts structured marker %s",
    (code) => {
      expect(classify({ status: 403, bodyText: errorBody(code) }).kind).toBe("free_tier_changed");
    },
  );
  it.each([
    "payment",
    "{malformed",
    '{"code":"subscription","error":{"message":"pricing"}}',
    errorBody(["payment"]),
    errorBody("pay ment"),
    errorBody("payment!"),
    errorBody("payment".padEnd(65, "x")),
  ])("never uses messages, non-code values or non-JSON (%#)", (bodyText) => {
    expect(classify({ status: 403, bodyText })).toEqual({
      kind: "client_restricted",
      errorCode: "PROVIDER_AUTH_REQUIRED",
      providerStatus: "CLIENT_RESTRICTED",
    });
  });
  it("prefers header seconds including zero, then numeric body", () => {
    const input = { status: 429, bodyText: '{"error":{"retry_after":19}}' };
    expect(classify({ ...input, retryAfterHeader: " 4 " }).retryAfterSec).toBe(4);
    expect(classify({ ...input, retryAfterHeader: "0" }).retryAfterSec).toBe(0);
    expect(classify({ ...input, retryAfterHeader: "broken" }).retryAfterSec).toBe(19);
    expect(classify({ status: 429, bodyText: '{"retry_after":3}' }).retryAfterSec).toBe(3);
  });
  it("supports HTTP-date, rounds up, clamps past dates", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.400Z"));
    expect(
      classify({ status: 429, retryAfterHeader: "Thu, 01 Jan 2026 00:00:04 GMT" }).retryAfterSec,
    ).toBe(4);
    expect(
      classify({ status: 429, retryAfterHeader: "Wed, 31 Dec 2025 23:59:59 GMT" }).retryAfterSec,
    ).toBe(0);
  });
  it("does not treat arbitrary date-like strings or text as seconds", () => {
    for (const header of ["-5", "2.5", "2026-01-01"]) {
      expect(
        classify({ status: 429, retryAfterHeader: header, bodyText: '{"retry_after":"10"}' }),
      ).not.toHaveProperty("retryAfterSec");
    }
    expect(classify({ status: 401, retryAfterHeader: "3" })).not.toHaveProperty("retryAfterSec");
  });
});
