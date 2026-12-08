import { describe, expect, it } from "vitest";
import { createFixedWindowCounter } from "./rate-limit";

describe("createFixedWindowCounter", () => {
  it("allows requests up to the limit and resets at the window boundary", () => {
    const counter = createFixedWindowCounter();

    expect(counter.allow("first", 10_000, 2, 60_000)).toBe(true);
    expect(counter.allow("first", 20_000, 2, 60_000)).toBe(true);
    expect(counter.allow("first", 59_999, 2, 60_000)).toBe(false);
    expect(counter.allow("first", 60_000, 2, 60_000)).toBe(true);
  });

  it("keeps separate counts for different keys", () => {
    const counter = createFixedWindowCounter();

    expect(counter.allow("first", 10_000, 1, 60_000)).toBe(true);
    expect(counter.allow("first", 10_000, 1, 60_000)).toBe(false);
    expect(counter.allow("second", 10_000, 1, 60_000)).toBe(true);
    expect(counter.allow("second", 10_000, 1, 60_000)).toBe(false);
  });
});
