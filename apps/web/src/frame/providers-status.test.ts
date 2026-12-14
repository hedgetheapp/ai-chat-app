import { describe, expect, it } from "vitest";
import { parseEnabledProvidersCount } from "./providers-status";

describe("parseEnabledProvidersCount (I-3a)", () => {
  it("returns null when any provider row has missing or non-0/1 is_enabled", () => {
    expect(parseEnabledProvidersCount({ providers: [{}] })).toBeNull();
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: true }] })).toBeNull();
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: 2 }] })).toBeNull();
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: "1" }] })).toBeNull();
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: 1 }, {}] })).toBeNull();
  });

  it("counts enabled providers when all rows have numeric 0 or 1", () => {
    expect(parseEnabledProvidersCount({ providers: [] })).toBe(0);
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: 0 }, { is_enabled: 0 }] })).toBe(
      0,
    );
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: 1 }, { is_enabled: 0 }] })).toBe(
      1,
    );
  });
});
