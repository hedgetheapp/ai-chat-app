import { describe, expect, it } from "vitest";
import { timingSafeEqual } from "./runner-auth";

describe("timingSafeEqual", () => {
  it("accepts identical values", () => {
    expect(timingSafeEqual("dummy-token-a", "dummy-token-a")).toBe(true);
  });

  it("rejects different values with the same byte length", () => {
    expect(timingSafeEqual("dummy-token-a", "dummy-token-b")).toBe(false);
  });

  it("rejects different byte lengths", () => {
    expect(timingSafeEqual("dummy-token", "dummy-token-a")).toBe(false);
    expect(timingSafeEqual("a", "あ")).toBe(false);
  });
});
