import { describe, expect, it } from "vitest";
import { ONLINE_WINDOW_SEC } from "./runner";

describe("ONLINE_WINDOW_SEC (W-9 unified constant)", () => {
  it("is 150 seconds (the value previously duplicated in Worker/Web)", () => {
    expect(ONLINE_WINDOW_SEC).toBe(150);
  });
});
