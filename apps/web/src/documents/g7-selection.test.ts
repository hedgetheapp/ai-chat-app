import { describe, expect, it } from "vitest";
import { computeDisplayLayout, type GridUnit } from "./g7-layout";
import {
  beginSourceSelection,
  continueSourceClick,
  displayedHit,
  extendSourceSelection,
  type SourceHit,
  sourceHitFromRects,
} from "./g7-selection";

const first = "alpha beta",
  second = "gamma delta";
const h1 = "# H",
  h2 = "## HEADING";
const source = h1 + "\n\n" + h2 + "\n\n" + first + "\n" + second;
const a = source.indexOf(first),
  b = source.indexOf(second),
  h = source.indexOf(h2);
function unit(
  start: number,
  gridTop: number,
  gridHeight: number,
  naturalHeight: number,
  rendered = true,
): GridUnit {
  return { start, gridTop, gridHeight, gridWidth: 300, naturalHeight, naturalWidth: 300, rendered };
}
const layout = computeDisplayLayout(
  [
    unit(0, 0, 20, 27),
    unit(h1.length, 20, 20, 20, false),
    unit(h, 40, 20, 42),
    unit(h + h2.length, 60, 20, 20, false),
    unit(a, 80, 20, 20, false),
    unit(a + first.length, 100, 0, 0, false),
    unit(b, 100, 20, 20, false),
  ],
  120,
);
function chars(text: string, start: number, top: number) {
  return Array.from(text, (c, i) => ({
    top,
    left: i * 8,
    width: 8,
    height: 20,
    start: start + i,
    end: start + i + c.length,
  }));
}
function hit(x: number, y: number): SourceHit {
  const resolved = displayedHit(layout, y);
  if (!resolved) throw Error("missing display hit");
  const boxes = resolved.unit.start === a ? chars(first, a, 109) : chars(second, b, 129);
  const value = sourceHitFromRects(boxes, x, resolved.rawY);
  if (!value) throw Error("missing source hit");
  return value;
}
const native = { start: b, end: b, direction: "none" };

describe("R1-b: +29 display pixels do not change source selection offsets", () => {
  it("a displayed hit at y=119 is the first body row, not the following native row", () => {
    const resolved = displayedHit(layout, 119);
    expect(resolved?.unit.start).toBe(a);
    expect(resolved?.unit.deltaBefore).toBe(29);
    expect(resolved?.rawY).toBe(119);
    expect(
      layout.units.find((u) => 119 >= u.gridTop && 119 < u.gridTop + u.gridHeight)?.start,
    ).toBe(b);
  });
  it("right half of final beta character retains the word probe, not the next row", () => {
    const point = hit(79, 119);
    expect(point).toEqual({ offset: a + 10, characterStart: a + 9 });
    expect(beginSourceSelection(source, point, 1, false, native).selection).toEqual({
      start: a + 10,
      end: a + 10,
      direction: "forward",
    });
    expect(beginSourceSelection(source, point, 2, false, native).selection).toEqual({
      start: a + 6,
      end: a + 10,
      direction: "forward",
    });
  });
  it("word drag extends backward and forward with correct native selection direction", () => {
    const start = beginSourceSelection(source, hit(79, 119), 2, false, native);
    expect(extendSourceSelection(source, start.drag, hit(12, 119))).toEqual({
      start: a,
      end: a + 10,
      direction: "backward",
    });
    expect(extendSourceSelection(source, start.drag, hit(12, 139))).toEqual({
      start: a + 6,
      end: b + 5,
      direction: "forward",
    });
  });
  it("triple click selects exactly this physical source line and the separator", () => {
    const start = beginSourceSelection(source, hit(60, 119), 3, false, native);
    expect(start.selection).toEqual({ start: a, end: b, direction: "forward" });
    expect(extendSourceSelection(source, start.drag, hit(12, 139))).toEqual({
      start: a,
      end: source.length,
      direction: "forward",
    });
  });
  it("Shift uses the native fixed anchor in both directions; single drag remains point-based", () => {
    const backward = beginSourceSelection(source, hit(12, 119), 1, true, {
      start: a + 6,
      end: a + 10,
      direction: "backward",
    });
    expect(backward.selection).toEqual({ start: a + 2, end: a + 10, direction: "backward" });
    const forward = beginSourceSelection(source, hit(60, 119), 1, true, {
      start: a + 1,
      end: a + 3,
      direction: "forward",
    });
    expect(forward.selection).toEqual({ start: a + 1, end: a + 8, direction: "forward" });
    const point = beginSourceSelection(source, hit(2, 119), 1, false, native);
    expect(extendSourceSelection(source, point.drag, hit(60, 119))).toEqual({
      start: a,
      end: a + 8,
      direction: "forward",
    });
  });
  it("Shift-word inside an anchor extends toward the pointer, not the opposite end", () => {
    expect(
      beginSourceSelection(source, hit(79, 119), 2, true, {
        start: a + 8,
        end: a + 8,
        direction: null,
      }).selection,
    ).toEqual({ start: a + 8, end: a + 10, direction: "forward" });
  });
  it("successive stationary clicks preserve source across reflow; changed text/movement reject the stale click", () => {
    const prior = continueSourceClick(null, hit(79, 119), source, 79, 119, 1);
    const next = continueSourceClick(prior, hit(12, 139), source, 79, 119, 2);
    expect(next?.hit).toEqual(hit(79, 119));
    const third = continueSourceClick(next, null, source, 79, 119, 3);
    expect(third?.hit).toEqual(hit(79, 119));
    expect(continueSourceClick(prior, hit(12, 139), source + "x", 79, 119, 2)?.hit).toEqual(
      hit(12, 139),
    );
    expect(continueSourceClick(prior, hit(12, 139), source, 70, 139, 2)?.hit).toEqual(hit(12, 139));
    expect(continueSourceClick(null, null, source, 79, 119, 2)).toBeNull();
  });
  it("missing rects cannot become an invented offset", () => {
    expect(sourceHitFromRects([], 79, 119)).toBeNull();
    expect(displayedHit(layout, 999)).toBeNull();
  });
  it("clicking a surrogate pair keeps its complete UTF-16 range", () => {
    expect(
      beginSourceSelection("a 🍇 b", { offset: 4, characterStart: 2 }, 2, false, native).selection,
    ).toEqual({ start: 2, end: 4, direction: "forward" });
  });
});

describe("R1-b: a measured empty source row ends BEFORE its separator", () => {
  const source = "# H\n\n本文";
  const layout = computeDisplayLayout(
    [unit(0, 0, 20, 27), unit(3, 20, 20, 20, false), unit(5, 40, 20, 20, false)],
    60,
  );
  const boxes = [
    { top: 7, left: 24, width: 0, height: 20, start: 3, end: 4, lineBreak: true },
    { top: 27, left: 0, width: 0, height: 20, start: 4, end: 5, lineBreak: true },
  ];
  function emptyHit(x: number, y = 37) {
    const resolved = displayedHit(layout, y);
    expect(resolved?.unit.start).toBe(3);
    expect(resolved?.unit.deltaBefore).toBe(7);
    if (!resolved) throw Error("missing empty display unit");
    const hit = sourceHitFromRects(boxes, x, resolved.rawY);
    if (!hit) throw Error("missing empty geometry");
    return hit;
  }
  it("ordinary click on either side of a zero-width separator stays on offset 4, not body offset 5", () => {
    for (const x of [-4, 0, 20, 290]) {
      const hit = emptyHit(x);
      expect(hit).toEqual({ offset: 4, characterStart: 4 });
      expect(
        beginSourceSelection(source, hit, 1, false, { start: 6, end: 6, direction: "none" })
          .selection,
      ).toEqual({ start: 4, end: 4, direction: "forward" });
    }
    // A Y boundary belongs to the new row, not the prior rectangle's end.
    expect(emptyHit(20, 27)).toEqual({ offset: 4, characterStart: 4 });
  });
  it("Shift and point drag both end at the same empty source boundary, in both directions", () => {
    const hit = emptyHit(20);
    for (const anchor of [2, 6]) {
      const direction = anchor > 4 ? "backward" : "forward";
      const expected = { start: Math.min(anchor, 4), end: Math.max(anchor, 4), direction };
      expect(
        beginSourceSelection(source, hit, 1, true, {
          start: anchor,
          end: anchor,
          direction: "none",
        }).selection,
      ).toEqual(expected);
      const start = beginSourceSelection(
        source,
        { offset: anchor, characterStart: anchor },
        1,
        false,
        native,
      );
      expect(extendSourceSelection(source, start.drag, hit)).toEqual(expected);
    }
  });
  it("next body row and ordinary zero-width non-separator glyph keep their original offsets", () => {
    const resolved = displayedHit(layout, 57);
    expect(resolved?.unit.start).toBe(5);
    if (!resolved) throw Error("missing body display unit");
    expect(sourceHitFromRects(chars("本文", 5, 47), 2, resolved.rawY)).toEqual({
      offset: 5,
      characterStart: 5,
    });
    expect(sourceHitFromRects(chars("本文", 5, 47), 19, resolved.rawY)).toEqual({
      offset: 7,
      characterStart: 6,
    });
    expect(
      sourceHitFromRects([{ top: 47, left: 0, width: 0, height: 20, start: 5, end: 6 }], 20, 57),
    ).toEqual({ offset: 6, characterStart: 5 });
  });
  it("multiple intervening empty rows choose their own separator before the next line", () => {
    const extra = [
      ...boxes,
      { top: 47, left: 0, width: 0, height: 20, start: 5, end: 6, lineBreak: true },
    ];
    expect(sourceHitFromRects(extra, 20, 37)).toEqual({ offset: 4, characterStart: 4 });
    expect(sourceHitFromRects(extra, 20, 47)).toEqual({ offset: 5, characterStart: 5 });
    expect(sourceHitFromRects(extra, 20, 57)).toEqual({ offset: 5, characterStart: 5 });
  });
});
