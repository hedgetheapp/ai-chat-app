import { describe, expect, it } from "vitest";
import { SlotManager } from "./slots";

describe("SlotManager", () => {
  it("enforces total and per-provider limits and makes released slots available", () => {
    const slots = new SlotManager({ maxTotal: 2, maxPerProvider: 1 });

    expect(slots.tryAcquire("a")).toBe(true);
    expect(slots.tryAcquire("a")).toBe(false);
    expect(slots.hasCapacity()).toBe(true);
    expect(slots.tryAcquire("b")).toBe(true);
    expect(slots.tryAcquire("c")).toBe(false);
    expect(slots.hasCapacity()).toBe(false);
    expect(slots.activeCount()).toBe(2);
    expect(slots.activeFor("a")).toBe(1);

    slots.release("c");
    expect(slots.activeCount()).toBe(2);
    slots.release("a");
    expect(slots.activeFor("a")).toBe(0);
    expect(slots.activeCount()).toBe(1);
    expect(slots.tryAcquire("a")).toBe(true);
  });

  it("blocks only the cooling provider until the cooldown expires", () => {
    let now = 1_000;
    const slots = new SlotManager({ maxTotal: 2, maxPerProvider: 1, now: () => now });

    slots.setCooldown("a", 500);
    expect(slots.tryAcquire("a")).toBe(false);
    expect(slots.tryAcquire("b")).toBe(true);

    now = 1_499;
    expect(slots.tryAcquire("a")).toBe(false);
    now = 1_500;
    expect(slots.tryAcquire("a")).toBe(true);
  });

  it("reports remaining total and per-provider capacity", () => {
    const slots = new SlotManager({ maxTotal: 3, maxPerProvider: 2, now: () => 1_000 });

    expect(slots.remainingTotal()).toBe(3);
    expect(slots.remainingFor("a")).toBe(2);

    expect(slots.tryAcquire("a")).toBe(true);
    expect(slots.remainingTotal()).toBe(2);
    expect(slots.remainingFor("a")).toBe(1);
    expect(slots.remainingFor("b")).toBe(2);

    expect(slots.tryAcquire("a")).toBe(true);
    expect(slots.remainingFor("a")).toBe(0);
    expect(slots.remainingTotal()).toBe(1);

    expect(slots.tryAcquire("b")).toBe(true);
    expect(slots.remainingTotal()).toBe(0);

    slots.release("a");
    expect(slots.remainingTotal()).toBe(1);
    expect(slots.remainingFor("a")).toBe(1);
  });

  it("filters available providers by cooldown, provider slots, and total slots", () => {
    const slots = new SlotManager({ maxTotal: 2, maxPerProvider: 1, now: () => 1_000 });
    const providerIds = ["a", "b", "c", "d"];

    expect(slots.tryAcquire("a")).toBe(true);
    slots.setCooldown("b", 500);
    expect(slots.availableProviders(providerIds)).toEqual(["c", "d"]);
    expect(slots.activeCount()).toBe(1);

    expect(slots.tryAcquire("c")).toBe(true);
    expect(slots.availableProviders(providerIds)).toEqual([]);

    slots.release("a");
    expect(slots.availableProviders(providerIds)).toEqual(["a", "d"]);
  });
});
