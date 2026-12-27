import { describe, expect, it } from "vitest";
import type { OpenAiHttpErrorKind } from "./openai-http-errors";
import {
  type OpenAiHttpStateEvent as Event,
  initialOpenAiHttpState as initial,
  transitionOpenAiHttpState as next,
  type OpenAiHttpProviderState as State,
  openAiHttpHealthSnapshot as snapshot,
} from "./openai-http-state";

const before = "2026-01-01T00:00:00Z";
const at = "2026-01-02T00:00:00Z";
const connected: State = { name: "connected_unverified", observedAt: before };
const active: State = { name: "active", observedAt: before };
const quota: State = {
  name: "suspended_quota",
  observedAt: before,
  window: "weekly",
  retryAfterSec: 5,
};
const stopped: State = {
  name: "stopped_intervention",
  observedAt: before,
  reason: "key_unavailable",
};
const nonStopped = [initial(), connected, active, quota];
const models: Event = { type: "models_observed", modelPresent: true, pricingFree: null, at };
const manual: Event = { type: "manual_revalidate_succeeded", at };
const success: Event = { type: "inference_succeeded", at };
const failed = (kind: OpenAiHttpErrorKind): Event => ({ type: "inference_failed", kind, at });
const ok = { name: "active", observedAt: at };
const stop = (reason: string) => ({ name: "stopped_intervention", observedAt: at, reason });

describe("fixed transition table", () => {
  it("01 only manual revalidation can leave a stop, to active", () => {
    const automatic: Event[] = [
      models,
      { ...models, modelPresent: false },
      success,
      failed("auth_invalid"),
      { type: "key_load_failed", at },
      { type: "observation_unavailable", at },
      { type: "usage_observed", quotaExhausted: false, at },
      { type: "usage_observed", quotaExhausted: true, at },
    ];
    for (const event of automatic) expect(next(stopped, event)).toBe(stopped);
    expect(next(stopped, manual)).toEqual(ok);
    for (const state of nonStopped) expect(next(state, manual)).toBe(state);
  });
  it("02 missing model wins over conflicting price", () => {
    for (const state of nonStopped)
      expect(next(state, { ...models, modelPresent: false, pricingFree: false })).toEqual(
        stop("model_missing"),
      );
  });
  it("03 explicitly paid model", () => {
    for (const state of nonStopped)
      expect(next(state, { ...models, pricingFree: false })).toEqual(stop("free_tier_changed"));
  });
  it("04 key load failure is not auth_invalid", () => {
    for (const state of nonStopped)
      expect(next(state, { type: "key_load_failed", at })).toEqual(stop("key_unavailable"));
  });
  it.each([
    ["auth_invalid", "auth_invalid"],
    ["client_restricted", "client_restricted"],
    ["model_not_found", "model_missing"],
    ["free_tier_changed", "free_tier_changed"],
  ] as const)("05 intervention: %s", (kind, reason) => {
    for (const state of nonStopped) expect(next(state, failed(kind))).toEqual(stop(reason));
  });
  it("05 rate limit retains optional delay, including zero", () => {
    for (const state of nonStopped) {
      expect(next(state, failed("rate_limited"))).toEqual({
        name: "suspended_quota",
        window: "unknown",
        observedAt: at,
      });
      expect(
        next(state, { type: "inference_failed", kind: "rate_limited", retryAfterSec: 0, at }),
      ).toEqual({ name: "suspended_quota", window: "unknown", observedAt: at, retryAfterSec: 0 });
    }
  });
  it.each(["server_error", "network", "timeout", "bad_request", "unknown"] as const)(
    "05 transient/other %s leaves prior state",
    (kind) => {
      for (const state of nonStopped) expect(next(state, failed(kind))).toBe(state);
    },
  );
  it("06 inference success activates or refreshes observation time", () => {
    for (const state of nonStopped) expect(next(state, success)).toEqual(ok);
  });
  it("07 known model without price anomaly connects, does not prove inference", () => {
    for (const pricingFree of [null, true]) {
      expect(next(initial(), { ...models, pricingFree })).toEqual({
        name: "connected_unverified",
        observedAt: at,
      });
      for (const state of [active, connected, quota])
        expect(next(state, { ...models, pricingFree })).toBe(state);
    }
  });
  it("08 usage exhausts non-stopped states; recovery needs later inference", () => {
    for (const state of nonStopped)
      expect(
        next(state, { type: "usage_observed", quotaExhausted: true, window: "rolling_5h", at }),
      ).toEqual({ name: "suspended_quota", observedAt: at, window: "rolling_5h" });
    expect(next(initial(), { type: "usage_observed", quotaExhausted: true, at })).toEqual({
      name: "suspended_quota",
      observedAt: at,
      window: "unknown",
    });
    const recover: Event = { type: "usage_observed", quotaExhausted: false, at };
    expect(next(quota, recover)).toEqual({ name: "connected_unverified", observedAt: at });
    for (const state of [active, connected, initial()]) expect(next(state, recover)).toBe(state);
  });
  it("09 unavailable leaves state including its observation time intact", () => {
    for (const state of [...nonStopped, stopped])
      expect(next(state, { type: "observation_unavailable", at })).toBe(state);
  });
  it("10 pure transition, never modifies eligibility or input", () => {
    const state = Object.freeze({ ...connected, eligible: false });
    expect(next(state, success)).toEqual(ok);
    expect(state).toEqual({ ...connected, eligible: false });
  });
  it("snapshot projects only applicable fields; unobserved is not active", () => {
    expect(snapshot(initial())).toEqual({ state: "unobserved", observed_at: null });
    expect(snapshot(connected)).toEqual({ state: "connected_unverified", observed_at: before });
    expect(snapshot(active)).toEqual({ state: "active", observed_at: before });
    expect(snapshot(quota)).toEqual({
      state: "suspended_quota",
      observed_at: before,
      window: "weekly",
      retry_after_sec: 5,
    });
    expect(snapshot({ ...quota, retryAfterSec: 0 })).toHaveProperty("retry_after_sec", 0);
    expect(
      snapshot({ name: "suspended_quota", observedAt: before, window: "unknown" }),
    ).not.toHaveProperty("retry_after_sec");
    expect(snapshot(stopped)).toEqual({
      state: "stopped_intervention",
      observed_at: before,
      reason: "key_unavailable",
    });
  });
});

describe("usage observations preserve the 429 deadline", () => {
  const start = Date.parse("2026-01-01T00:00:00.000Z");
  const stamp = (ms: number) => new Date(start + ms).toISOString();
  const limited = () =>
    next(active, {
      type: "inference_failed",
      kind: "rate_limited",
      retryAfterSec: 120,
      at: stamp(0),
    });
  const exhausted = (ms: number): Event => ({
    type: "usage_observed",
    quotaExhausted: true,
    at: stamp(ms),
  });

  it("keeps 00:02:00 as the deadline after an observation at +5s", () => {
    expect(next(limited(), exhausted(5000))).toEqual({
      name: "suspended_quota",
      observedAt: stamp(5000),
      window: "unknown",
      retryAfterSec: 115,
    });
  });

  it("does not move the absolute deadline across repeated subsecond observations", () => {
    let state = limited();
    for (const ms of [1, 5000, 5125, 5125, 119999]) {
      state = next(state, exhausted(ms));
      if (state.name !== "suspended_quota" || state.retryAfterSec === undefined)
        throw new Error("waiting deadline lost");
      expect(state.observedAt).toBe(stamp(ms));
      expect(Date.parse(state.observedAt) + state.retryAfterSec * 1000).toBe(start + 120000);
    }
  });

  it("omits the expired delay both at the boundary and afterwards", () => {
    for (const ms of [120000, 120001]) {
      const state = next(next(limited(), exhausted(5125)), exhausted(ms));
      expect(state).toEqual({ name: "suspended_quota", window: "unknown", observedAt: stamp(ms) });
      expect(state).not.toHaveProperty("retryAfterSec");
    }
  });

  it("retains the last known window when omitted, and takes an explicit replacement", () => {
    const seen = next(limited(), {
      type: "usage_observed",
      quotaExhausted: true,
      window: "weekly",
      at: stamp(5000),
    });
    expect(next(seen, exhausted(6000))).toEqual({
      name: "suspended_quota",
      observedAt: stamp(6000),
      window: "weekly",
      retryAfterSec: 114,
    });
    const changed = next(seen, {
      type: "usage_observed",
      quotaExhausted: true,
      at: stamp(7000),
      window: "rolling_5h",
    });
    expect(changed).toEqual({
      name: "suspended_quota",
      observedAt: stamp(7000),
      window: "rolling_5h",
      retryAfterSec: 113,
    });
    expect(next(changed, exhausted(120001))).toEqual({
      name: "suspended_quota",
      observedAt: stamp(120001),
      window: "rolling_5h",
    });
  });

  it("still replaces the delay on a new 429 and clears it on observed recovery", () => {
    const seen = next(limited(), exhausted(5000));
    const fresh = next(seen, {
      type: "inference_failed",
      kind: "rate_limited",
      retryAfterSec: 10,
      at: stamp(6000),
    });
    expect(fresh).toEqual({
      name: "suspended_quota",
      observedAt: stamp(6000),
      window: "unknown",
      retryAfterSec: 10,
    });
    expect(next(fresh, exhausted(16000))).not.toHaveProperty("retryAfterSec");
    expect(next(seen, { type: "usage_observed", quotaExhausted: false, at: stamp(6000) })).toEqual({
      name: "connected_unverified",
      observedAt: stamp(6000),
    });
  });

  it("does not discard a known deadline on an undated exhausted observation", () => {
    expect(
      next(limited(), {
        type: "usage_observed",
        quotaExhausted: true,
        window: "weekly",
        at: "not-a-date",
      }),
    ).toEqual({
      name: "suspended_quota",
      observedAt: stamp(0),
      window: "weekly",
      retryAfterSec: 120,
    });
  });
});
