import { describe, expect, it } from "vitest";
import { createUnauthFailureCounter, unauthFailureWindowMs } from "./unauth-failures";

describe("createUnauthFailureCounter", () => {
  it("counts failures by category within each five-minute window", () => {
    let now = unauthFailureWindowMs - 1;
    const counter = createUnauthFailureCounter(() => now);

    counter.record("host_mismatch");
    counter.record("host_mismatch");
    counter.record("origin_rejected");
    now = unauthFailureWindowMs;
    counter.record("host_mismatch");
    counter.record("unauthenticated");

    expect(counter.snapshot()).toEqual([
      { windowStart: 0, counts: { host_mismatch: 2, origin_rejected: 1 } },
      { windowStart: unauthFailureWindowMs, counts: { host_mismatch: 1, unauthenticated: 1 } },
    ]);
  });

  it("returns independent snapshots and supports reset", () => {
    const counter = createUnauthFailureCounter(() => 0);
    counter.record("sign_in_rate_limited");
    const snapshot = counter.snapshot();

    counter.record("sign_in_rate_limited");
    counter.reset();

    expect(snapshot).toEqual([{ windowStart: 0, counts: { sign_in_rate_limited: 1 } }]);
    expect(counter.snapshot()).toEqual([]);
  });
});
