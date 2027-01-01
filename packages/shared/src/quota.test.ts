import { describe, expect, it } from "vitest";
import { QuotaSummaryEntrySchema, QuotaSummaryResponseSchema, QuotaTotalSchema } from "./index.js";

const total = {
  resource: "example",
  unit: "requests",
  used: 3,
  limit: null,
  usage_rate: null,
};
const entry = {
  provider: "example-provider",
  seat_id: "example-seat",
  period_kind: "day" as const,
  period_start: "2027-01-01T00:00:00Z",
  period_end: "2027-01-02T00:00:00Z",
  resets_at: "2027-01-02T00:00:00Z",
  connection_status: "connected" as const,
  totals: [total],
};

describe("quota summary", () => {
  it("represents unknown limits, zero allowances and already exceeded limits", () => {
    for (const candidate of [
      { ...total, limit: null, usage_rate: null },
      { ...total, limit: 0, usage_rate: null },
      { ...total, limit: 2, usage_rate: 1.5 },
    ]) {
      const totals = [candidate];
      expect(QuotaSummaryResponseSchema.parse({ entries: [{ ...entry, totals }] }).entries).toEqual(
        [{ ...entry, totals }],
      );
    }
  });

  it("binds the usage rate to the exact quotient of used over limit", () => {
    // No rate exists while the limit is unknown or zero, and the two stay distinct.
    expect(QuotaTotalSchema.safeParse({ ...total, limit: null, usage_rate: null }).success).toBe(
      true,
    );
    expect(QuotaTotalSchema.safeParse({ ...total, limit: 0, usage_rate: null }).success).toBe(true);
    expect(QuotaTotalSchema.safeParse({ ...total, limit: null, usage_rate: 0 }).success).toBe(
      false,
    );
    expect(QuotaTotalSchema.safeParse({ ...total, limit: 0, usage_rate: 0 }).success).toBe(false);
    // A known positive limit always carries a rate.
    expect(QuotaTotalSchema.safeParse({ ...total, limit: 10, usage_rate: null }).success).toBe(
      false,
    );
    // The rate is the quotient itself: unused, partly used and exceeded all agree.
    expect(
      QuotaTotalSchema.safeParse({ ...total, used: 0, limit: 10, usage_rate: 0 }).success,
    ).toBe(true);
    expect(
      QuotaTotalSchema.safeParse({ ...total, used: 3, limit: 10, usage_rate: 0.3 }).success,
    ).toBe(true);
    expect(
      QuotaTotalSchema.safeParse({ ...total, used: 3, limit: 2, usage_rate: 1.5 }).success,
    ).toBe(true);
    // A rate that contradicts the counters is rejected, whichever way it errs.
    expect(
      QuotaTotalSchema.safeParse({ ...total, used: 3, limit: 10, usage_rate: 0 }).success,
    ).toBe(false);
    expect(QuotaTotalSchema.safeParse({ ...total, used: 3, limit: 2, usage_rate: 0 }).success).toBe(
      false,
    );
    expect(
      QuotaTotalSchema.safeParse({ ...total, used: 3, limit: 2, usage_rate: 0.5 }).success,
    ).toBe(false);
    expect(
      QuotaTotalSchema.safeParse({ ...total, used: 0, limit: 10, usage_rate: 1.5 }).success,
    ).toBe(false);
  });

  it("rejects a contradictory rate inside a summary response", () => {
    const totals = [{ ...total, limit: 10, usage_rate: 0 }];
    expect(QuotaSummaryResponseSchema.safeParse({ entries: [{ ...entry, totals }] }).success).toBe(
      false,
    );
  });

  it("rejects negative counters or a window of zero or negative duration", () => {
    expect(QuotaTotalSchema.safeParse({ ...total, used: -1 }).success).toBe(false);
    expect(QuotaTotalSchema.safeParse({ ...total, limit: -1 }).success).toBe(false);
    expect(QuotaTotalSchema.safeParse({ ...total, usage_rate: -0.1 }).success).toBe(false);
    for (const end of [entry.period_start, "2026-12-31T23:00:00Z"]) {
      expect(QuotaSummaryEntrySchema.safeParse({ ...entry, period_end: end }).success).toBe(false);
    }
  });

  it("keeps providers, seats, periods and unknowns distinguishable in one response", () => {
    const response = {
      entries: [
        entry,
        // Same provider and resource, another seat whose connection was not observed.
        {
          ...entry,
          seat_id: "other-seat",
          connection_status: "unknown" as const,
          resets_at: null,
        },
        // A provider-wide aggregate is not a seat entry.
        { ...entry, seat_id: null },
        // Another provider reporting the same resource and unit.
        { ...entry, provider: "other-provider" },
        // The same subject over the other period kinds, with its own boundaries.
        {
          ...entry,
          period_kind: "week" as const,
          period_start: "2026-12-28T00:00:00Z",
          period_end: "2027-01-04T00:00:00Z",
        },
        {
          ...entry,
          period_kind: "month" as const,
          period_start: "2027-01-01T00:00:00Z",
          period_end: "2027-02-01T00:00:00Z",
          resets_at: "2027-01-15T00:00:00Z",
        },
      ],
    };
    const parsed = QuotaSummaryResponseSchema.parse(response);
    expect(parsed.entries).toHaveLength(6);
    expect(parsed.entries[1]?.connection_status).toBe("unknown");
    expect(parsed.entries[1]?.resets_at).toBeNull();
    expect(parsed.entries[2]?.seat_id).toBeNull();
    expect(parsed.entries[3]?.provider).toBe("other-provider");
    expect(parsed.entries[5]?.resets_at).not.toBe(parsed.entries[5]?.period_end);
  });

  it("rejects blank identities and unknown period or connection values", () => {
    for (const change of [
      { provider: " " },
      { seat_id: "" },
      { period_kind: "year" },
      { connection_status: "maybe" },
      { resets_at: "not-a-time" },
    ]) {
      expect(QuotaSummaryEntrySchema.safeParse({ ...entry, ...change }).success).toBe(false);
    }
  });
});
