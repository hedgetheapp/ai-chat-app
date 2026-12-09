import { describe, expect, it } from "vitest";
import { createDenialAggregator } from "./denial-aggregation";

const denial = {
  actorId: "user-1",
  operation: "job.cancel",
  targetType: "job",
  targetId: "job-1",
  reason: "missing_permission",
};

describe("createDenialAggregator", () => {
  it("counts repeated keys and distinguishes every key component", () => {
    const aggregator = createDenialAggregator(() => 0);
    const variants = [
      { ...denial, actorId: "user-2" },
      { ...denial, operation: "job.retry" },
      { ...denial, targetType: "message" },
      { ...denial, targetId: "job-2" },
      { ...denial, reason: "wrong_owner" },
    ];

    aggregator.record(denial);
    aggregator.record(denial);
    for (const variant of variants) {
      aggregator.record(variant);
    }

    const bounds = {
      windowStart: "1970-01-01T00:00:00.000Z",
      windowEnd: "1970-01-01T00:05:00.000Z",
    };
    expect(aggregator.pendingCount()).toBe(7);
    expect(aggregator.drain()).toEqual([
      { ...denial, ...bounds, count: 2 },
      ...variants.map((variant) => ({ ...variant, ...bounds, count: 1 })),
    ]);
    expect(aggregator.pendingCount()).toBe(0);
    expect(aggregator.drain()).toEqual([]);
  });

  it("counts excess keys in one overflow bucket and keeps counting known keys", () => {
    const aggregator = createDenialAggregator(() => 500, { windowMs: 1_000, maxKeys: 2 });
    const second = { ...denial, actorId: "user-2" };
    const bounds = {
      windowStart: "1970-01-01T00:00:00.000Z",
      windowEnd: "1970-01-01T00:00:01.000Z",
    };

    aggregator.record(denial);
    aggregator.record(second);
    aggregator.record({ ...denial, actorId: "user-3" });
    aggregator.record({ ...denial, actorId: "user-4" });
    aggregator.record(denial);

    expect(aggregator.pendingCount()).toBe(5);
    expect(aggregator.drain()).toEqual([
      { ...denial, ...bounds, count: 2 },
      { ...second, ...bounds, count: 1 },
      {
        actorId: "__overflow__",
        operation: "__overflow__",
        targetType: "__overflow__",
        targetId: "__overflow__",
        reason: "__overflow__",
        ...bounds,
        count: 2,
      },
    ]);
    expect(aggregator.pendingCount()).toBe(0);
  });

  it("retains earlier windows until drain and applies the key limit per window", () => {
    let now = 999;
    const aggregator = createDenialAggregator(() => now, { windowMs: 1_000, maxKeys: 1 });
    const second = { ...denial, targetId: "job-2" };

    aggregator.record(denial);
    now = 1_000;
    aggregator.record(second);
    aggregator.record(second);

    expect(aggregator.pendingCount()).toBe(3);
    expect(aggregator.drain()).toEqual([
      {
        ...denial,
        count: 1,
        windowStart: "1970-01-01T00:00:00.000Z",
        windowEnd: "1970-01-01T00:00:01.000Z",
      },
      {
        ...second,
        count: 2,
        windowStart: "1970-01-01T00:00:01.000Z",
        windowEnd: "1970-01-01T00:00:02.000Z",
      },
    ]);
    expect(aggregator.pendingCount()).toBe(0);
  });
});
