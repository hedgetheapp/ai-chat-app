import { describe, expect, it } from "vitest";
import { QuotaSummaryResponseSchema, QuotaTotalSchema } from "./index.js";

const total = { resource: "example", unit: "requests", used: 3, limit: null };
const period = { period_start: "2027-01-01T00:00:00Z", period_end: "2027-01-02T00:00:00Z" };

describe("quota summary", () => {
  it("represents unknown limits, zero allowances and already exceeded limits", () => {
    for (const limit of [null, 0, 2]) {
      const totals = [{ ...total, limit }];
      expect(QuotaSummaryResponseSchema.parse({ ...period, totals }).totals).toEqual(totals);
    }
  });

  it("rejects negative counters or a window of zero or negative duration", () => {
    expect(QuotaTotalSchema.safeParse({ ...total, used: -1 }).success).toBe(false);
    expect(QuotaTotalSchema.safeParse({ ...total, limit: -1 }).success).toBe(false);
    for (const end of [period.period_start, "2026-12-31T23:00:00Z"]) {
      expect(
        QuotaSummaryResponseSchema.safeParse({ ...period, period_end: end, totals: [] }).success,
      ).toBe(false);
    }
  });
});
