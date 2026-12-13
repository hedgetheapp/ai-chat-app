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

  it("drains only closed windows and keeps aggregating across flushes within a window", () => {
    let nowMs = 0;
    const aggregator = createDenialAggregator(() => nowMs, { windowMs: 1_000, maxKeys: 2 });
    aggregator.record(denial);
    aggregator.record(denial);

    // 進行中の窓は drainClosed で取り出されない。
    expect(aggregator.drainClosed()).toEqual([]);
    expect(aggregator.pendingCount()).toBe(2);

    // 同じ窓の後半でさらに記録し、窓が閉じてから取り出すと1件に集約される。
    nowMs = 500;
    aggregator.record(denial);
    nowMs = 1_000;
    const drained = aggregator.drainClosed();
    expect(drained).toHaveLength(1);
    expect(drained[0]).toMatchObject({
      actorId: "user-1",
      count: 3,
      windowStart: "1970-01-01T00:00:00.000Z",
      windowEnd: "1970-01-01T00:00:01.000Z",
    });
    expect(aggregator.pendingCount()).toBe(0);
  });

  it("restores entries that failed to persist, including the overflow bucket", () => {
    let nowMs = 0;
    const aggregator = createDenialAggregator(() => nowMs, { windowMs: 1_000, maxKeys: 1 });
    aggregator.record(denial);
    aggregator.record({ ...denial, targetId: "job-2" });
    aggregator.record({ ...denial, targetId: "job-3" });

    nowMs = 1_000;
    const drained = aggregator.drainClosed();
    expect(drained).toHaveLength(2);
    expect(aggregator.pendingCount()).toBe(0);

    aggregator.restore(drained);
    expect(aggregator.pendingCount()).toBe(3);

    const redrained = aggregator.drainClosed();
    expect(redrained).toEqual(drained);
    expect(aggregator.pendingCount()).toBe(0);
  });
});
