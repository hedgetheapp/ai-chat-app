import { describe, expect, it, vi } from "vitest";
import { defaults, layout, loadPanes, PANE_KEY, savePanes } from "./panes";

function memory() {
  const rows = new Map<string, string>();
  return {
    rows,
    getItem: vi.fn((k: string) => rows.get(k) ?? null),
    setItem: vi.fn((k: string, v: string) => {
      rows.set(k, v);
    }),
  };
}
describe("C1 pane preferences", () => {
  it("adapts unsaved values at both breakpoints", () => {
    expect(layout(959, defaults()).desktop).toBe(false);
    expect(layout(960, defaults())).toMatchObject({ left: 232, right: 0 });
    expect(layout(1199, defaults()).right).toBe(0);
    expect(layout(1200, defaults())).toMatchObject({ left: 232, right: 392 });
  });
  it("round trips only the dedicated key, including explicit false", () => {
    const s = memory(),
      p = defaults();
    p.right = { width: 423, open: true };
    p.left.open = false;
    savePanes(p, s);
    expect(loadPanes(s)).toEqual(p);
    expect(s.getItem.mock.calls.map(([k]) => k)).toEqual([PANE_KEY]);
    expect(s.setItem.mock.calls.map(([k]) => k)).toEqual([PANE_KEY]);
    expect(layout(980, p)).toMatchObject({ left: 56, leftRail: true, right: 423, center: 491 });
  });
  it("collapses desktop left pane to a 56px mini rail including a compressed desktop host", () => {
    const p = defaults();
    expect(layout(1440, p)).toMatchObject({ desktop: true, left: 232, leftRail: false });
    p.left.open = false;
    p.right.open = false;
    expect(layout(1440, p)).toMatchObject({
      desktop: true,
      left: 56,
      leftRail: true,
      right: 0,
      center: 1384,
    });
    expect(layout(960, p, 416)).toMatchObject({
      desktop: true,
      left: 56,
      leftRail: true,
      right: 0,
      center: 360,
    });
    expect(layout(960, p, 415)).toMatchObject({
      desktop: true,
      left: 56,
      leftRail: true,
      right: 0,
      center: 359,
    });
    expect(layout(959, p)).toMatchObject({
      desktop: false,
      left: 0,
      leftRail: false,
      right: 0,
      center: 959,
    });
  });
  it("keeps the rail for a compressed expanded preference and restores it when space returns", () => {
    const p = defaults();
    p.left.open = true;
    p.right.open = true;
    for (const available of [549, 416, 415, 56, 40]) {
      expect(layout(1440, p, available)).toMatchObject({
        left: 56,
        leftRail: true,
        right: 0,
        center: Math.max(0, available - 56),
      });
    }
    expect(layout(1440, p, 550)).toMatchObject({
      left: 180,
      leftRail: false,
      right: 0,
      center: 360,
    });
    expect(layout(1440, p)).toMatchObject({ left: 232, leftRail: false, right: 392 });
  });
  it("rejects broken shape as a whole, clamps finite widths", () => {
    const s = memory();
    for (const raw of [
      "}",
      JSON.stringify({ v: 2 }),
      JSON.stringify({ v: 1, left: { width: 290, open: true }, right: { width: "400", open: 0 } }),
    ]) {
      s.rows.set(PANE_KEY, raw);
      expect(loadPanes(s)).toEqual(defaults());
    }
    s.rows.set(
      PANE_KEY,
      JSON.stringify({ v: 1, left: { width: 0, open: true }, right: { width: 900, open: false } }),
    );
    expect(loadPanes(s)).toEqual({
      left: { width: 180, open: true },
      right: { width: 560, open: false },
    });
  });
  it("shrinks right first, then left, then hides right without touching storage", () => {
    const s = memory(),
      p = defaults();
    p.left.width = 360;
    p.right = { width: 560, open: true };
    savePanes(p, s);
    const loaded = loadPanes(s);
    expect(layout(1200, loaded, 1080)).toMatchObject({ left: 360, right: 340, center: 360 });
    expect(layout(1200, loaded, 960)).toMatchObject({ left: 280, right: 300, center: 360 });
    expect(layout(1200, loaded, 800)).toMatchObject({ left: 180, right: 0 });
    expect(layout(1440, loaded)).toMatchObject({ left: 360, right: 560 });
    expect(loaded).toEqual(p);
    expect(s.setItem).toHaveBeenCalledTimes(1);
  });
  it("keeps working when storage throws", () => {
    const fail = () => {
      throw new Error("unavailable");
    };
    expect(loadPanes({ getItem: fail, setItem: fail })).toEqual(defaults());
    expect(() => savePanes(defaults(), { getItem: fail, setItem: fail })).not.toThrow();
  });
});
