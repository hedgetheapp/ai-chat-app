import { describe, expect, it } from "vitest";
import { BUDGET_LIMITS, createBudgetTracker } from "./budget";

describe("createBudgetTracker", () => {
  it("records usage and resets every consumer at UTC midnight", () => {
    const midnight = Date.parse("2026-12-10T00:00:00.000Z");
    let now = midnight - 1;
    const tracker = createBudgetTracker(() => now);

    tracker.recordRequest("sweep");
    tracker.recordD1("sweep", 12, 3);
    tracker.recordD1("audit", 0, 1);

    expect(tracker.usage("sweep")).toEqual({ requests: 1, rowsRead: 12, rowsWritten: 3 });
    expect(tracker.msUntilReset()).toBe(1);

    now = midnight;

    expect(tracker.usage("sweep")).toEqual({ requests: 0, rowsRead: 0, rowsWritten: 0 });
    expect(tracker.usage("audit")).toEqual({ requests: 0, rowsRead: 0, rowsWritten: 0 });
    expect(tracker.msUntilReset()).toBe(86_400_000);
  });

  it("changes levels at exactly 80% and 100% of the request limit", () => {
    const tracker = createBudgetTracker(() => 0);

    for (let request = 0; request < 1_151; request += 1) {
      tracker.recordRequest("sweep");
    }
    expect(tracker.level("sweep")).toBe("ok");

    tracker.recordRequest("sweep");
    expect(tracker.level("sweep")).toBe("tight");

    for (let request = 1_152; request < 1_439; request += 1) {
      tracker.recordRequest("sweep");
    }
    expect(tracker.level("sweep")).toBe("tight");

    tracker.recordRequest("sweep");
    expect(tracker.level("sweep")).toBe("exhausted");
  });

  it("exhausts the combined request budget at 8,000 requests", () => {
    const tracker = createBudgetTracker(() => 0);

    for (let request = 0; request < 4_000; request += 1) {
      tracker.recordRequest("polling");
    }
    for (let request = 0; request < 3_999; request += 1) {
      tracker.recordRequest("outbox");
    }
    expect(tracker.combinedLevel()).toBe("tight");

    tracker.recordRequest("outbox");
    expect(tracker.level("polling")).toBe("tight");
    expect(tracker.level("outbox")).toBe("exhausted");
    expect(tracker.combinedLevel()).toBe("exhausted");
    expect(tracker.globalLevel()).toBe("ok");
  });

  it("can exhaust the combined write budget while both consumers are below their limits", () => {
    const tracker = createBudgetTracker(() => 0);
    tracker.recordRequest("polling");
    tracker.recordRequest("outbox");

    tracker.recordD1("polling", 0, 1);
    tracker.recordD1("outbox", 0, 1_999);

    expect(tracker.level("polling")).toBe("ok");
    expect(tracker.level("outbox")).toBe("tight");
    expect(tracker.combinedLevel()).toBe("exhausted");
  });

  it("counts usage toward global limits even when a consumer has no limit for that resource", () => {
    const tracker = createBudgetTracker(() => 0);

    tracker.recordD1("audit", BUDGET_LIMITS.global.rowsRead, 0);

    expect(tracker.level("audit")).toBe("ok");
    expect(tracker.globalLevel()).toBe("exhausted");
  });

  it("subtracts writes from the consumer allocation and clamps the remainder to zero", () => {
    const tracker = createBudgetTracker(() => 0);

    expect(tracker.remainingWrites("polling")).toBe(0);
    expect(tracker.remainingWrites("audit")).toBe(2_000);

    tracker.recordD1("audit", 0, 750);
    expect(tracker.remainingWrites("audit")).toBe(1_250);

    tracker.recordD1("audit", 0, 1_250);
    expect(tracker.remainingWrites("audit")).toBe(0);

    tracker.recordD1("audit", 0, 1);
    expect(tracker.remainingWrites("audit")).toBe(0);
  });

  it("ignores invalid row counts independently for reads and writes", () => {
    const tracker = createBudgetTracker(() => 0);

    tracker.recordD1("admin", 10, 4);
    tracker.recordD1("admin", -3, 2);
    tracker.recordD1("admin", 5, 1.5);
    tracker.recordD1("admin", Number.NaN, Number.POSITIVE_INFINITY);

    expect(tracker.usage("admin")).toEqual({ requests: 0, rowsRead: 15, rowsWritten: 6 });
  });

  it("returns independent usage and snapshot copies", () => {
    const tracker = createBudgetTracker(() => 0);
    tracker.recordRequest("polling");

    const usage = tracker.usage("polling");
    const snapshot = tracker.snapshot();
    tracker.recordRequest("polling");

    expect(snapshot.polling).toEqual({ requests: 1, rowsRead: 0, rowsWritten: 0, level: "ok" });
    expect(Object.keys(snapshot)).toEqual(Object.keys(BUDGET_LIMITS.consumers));

    usage.requests = 99;
    snapshot.polling.requests = 100;
    expect(tracker.usage("polling").requests).toBe(2);
  });

  it("counts physical totals once even when a write is re-attributed to audit", () => {
    const tracker = createBudgetTracker(() => 0);
    // スイープのバッチ（読10・書5、うち監査行の書込1）を sweep と audit に分けて帰属させる。
    tracker.recordD1("sweep", 10, 4);
    tracker.recordD1("audit", 0, 1);

    expect(tracker.usage("sweep")).toEqual({ requests: 0, rowsRead: 10, rowsWritten: 4 });
    expect(tracker.usage("audit")).toEqual({ requests: 0, rowsRead: 0, rowsWritten: 1 });
    // 全体は物理量として一度だけ数える（二重計上しない）。
    expect(tracker.globalUsage()).toEqual({ requests: 0, rowsRead: 10, rowsWritten: 5 });
  });

  it("counts unclassified requests only in the global total", () => {
    const tracker = createBudgetTracker(() => 0);
    tracker.recordUnclassifiedRequest();
    tracker.recordRequest("admin");

    expect(tracker.globalUsage().requests).toBe(2);
    expect(tracker.usage("admin").requests).toBe(1);
    expect(tracker.usage("polling").requests).toBe(0);
  });

  it("resets totals when the UTC day rolls over", () => {
    let nowMs = 0;
    const tracker = createBudgetTracker(() => nowMs);
    tracker.recordRequest("sweep");
    tracker.recordD1("sweep", 3, 2);
    nowMs = 24 * 60 * 60 * 1_000;

    expect(tracker.globalUsage()).toEqual({ requests: 0, rowsRead: 0, rowsWritten: 0 });
    expect(tracker.usage("sweep")).toEqual({ requests: 0, rowsRead: 0, rowsWritten: 0 });
  });
});
