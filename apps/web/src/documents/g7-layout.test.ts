import { describe, expect, it } from "vitest";
import {
  computeDisplayLayout,
  displayScroll,
  type GridUnit,
  gridSlots,
  lineRects,
  mapDisplayToGrid,
  mapGridToDisplay,
  nearestIndex,
  recoverGridTop,
  scrollReserve,
} from "./g7-layout";

function unit(
  start: number,
  gridTop: number,
  gridHeight: number,
  naturalHeight: number,
  rendered = true,
): GridUnit {
  return { start, gridTop, gridHeight, gridWidth: 300, naturalHeight, naturalWidth: 300, rendered };
}
const expanded = () =>
  computeDisplayLayout(
    [
      unit(0, 0, 20, 27),
      unit(10, 20, 20, 20, false),
      unit(12, 40, 20, 42),
      unit(24, 60, 20, 20, false),
      unit(26, 80, 20, 20, false),
    ],
    100,
  );

describe("E14: document order and display space", () => {
  it("27 and 42px headings consume their natural height; later rows shift +7 and +29", () => {
    const layout = expanded();
    expect(
      layout.units.map((u) => [u.gridTop, u.displayTop, u.displayHeight, u.deltaBefore]),
    ).toEqual([
      [0, 0, 27, 0],
      [20, 27, 20, 7],
      [40, 47, 42, 7],
      [60, 89, 20, 29],
      [80, 109, 20, 29],
    ]);
    expect(layout.gridTotal).toBe(100);
    expect(layout.displayTotal).toBe(129);
    expect(
      layout.units.every(
        (u, i) =>
          i === 0 ||
          u.displayTop >=
            (layout.units[i - 1]?.displayTop ?? 0) + (layout.units[i - 1]?.displayHeight ?? 0),
      ),
    ).toBe(true);
  });
  it("same-height, short and selected blocks do not add expansion", () => {
    const layout = computeDisplayLayout(
      [unit(0, 0, 20, 20), unit(3, 20, 20, 15), unit(6, 40, 20, 42, false)],
      60,
    );
    expect(layout.units.map((u) => [u.displayHeight, u.deltaBefore])).toEqual([
      [20, 0],
      [15, 0],
      [20, -5],
    ]);
  });
  it("a raw newline separator does not claim a second copy of the preceding source row", () => {
    const rows = [
      {
        start: 0,
        blank: false,
        top: 3,
        height: 16,
        naturalHeight: 27,
        naturalWidth: 300,
        rendered: true,
      },
      {
        start: 10,
        blank: true,
        top: 3,
        height: 36,
        naturalHeight: 0,
        naturalWidth: 0,
        rendered: false,
      },
      {
        start: 12,
        blank: false,
        top: 43,
        height: 16,
        naturalHeight: 42,
        naturalWidth: 300,
        rendered: true,
      },
      {
        start: 24,
        blank: true,
        top: 43,
        height: 36,
        naturalHeight: 0,
        naturalWidth: 0,
        rendered: false,
      },
      {
        start: 26,
        blank: false,
        top: 83,
        height: 16,
        naturalHeight: 0,
        naturalWidth: 0,
        rendered: false,
      },
    ];
    const grid = gridSlots(rows, 100, 300);
    if (!grid) throw Error("grid not measured");
    expect(grid.units.map((u) => [u.gridTop, u.gridHeight])).toEqual([
      [0, 20],
      [20, 20],
      [40, 20],
      [60, 20],
      [80, 20],
    ]);
    expect(
      computeDisplayLayout(grid.units, grid.gridTotal).units.map((u) => [
        u.displayTop,
        u.displayHeight,
        u.deltaBefore,
      ]),
    ).toEqual(expanded().units.map((u) => [u.displayTop, u.displayHeight, u.deltaBefore]));
  });
  it("separator with no physical empty row has zero slot height", () => {
    const grid = gridSlots(
      [
        {
          start: 0,
          blank: false,
          top: 0,
          height: 16,
          naturalHeight: 27,
          naturalWidth: 300,
          rendered: true,
        },
        {
          start: 2,
          blank: true,
          top: 0,
          height: 16,
          naturalHeight: 0,
          naturalWidth: 0,
          rendered: false,
        },
        {
          start: 3,
          blank: false,
          top: 20,
          height: 16,
          naturalHeight: 0,
          naturalWidth: 0,
          rendered: false,
        },
      ],
      40,
      300,
    );
    expect(grid?.units.map((u) => u.gridHeight)).toEqual([20, 0, 20]);
  });
  it("recovers native positions from the applied delta instead of accumulating it twice", () => {
    expect(recoverGridTop(209, 100, 29)).toBe(80);
    expect(recoverGridTop(115, 100, -5)).toBe(20);
    expect(gridSlots([], 0, 300)).toBeNull();
  });
});
describe("E14: scroll, gaps, finite coordinates", () => {
  it.each([0, 10, 20, 25, 40, 50, 60, 70, 80, 100, 117])("maps and inverses %s", (gridY) => {
    const layout = expanded();
    expect(mapDisplayToGrid(layout, mapGridToDisplay(layout, gridY))).toBeCloseTo(gridY, 7);
  });
  it("uses proportional mapping at a wrapped heading and no scaling outside", () => {
    const layout = expanded();
    expect(mapGridToDisplay(layout, 50)).toBe(68);
    expect(mapDisplayToGrid(layout, 68)).toBe(50);
    expect(mapGridToDisplay(layout, 117)).toBe(146);
    expect(mapGridToDisplay(layout, -4)).toBe(-4);
  });
  it("retains gaps and zero-height slots without division by zero", () => {
    const layout = computeDisplayLayout([unit(0, 20, 0, 0, false), unit(2, 40, 20, 27)], 80);
    expect(mapGridToDisplay(layout, 10)).toBe(10);
    expect(mapGridToDisplay(layout, 40)).toBe(40);
    expect(mapGridToDisplay(layout, 80)).toBe(87);
    expect(Number.isFinite(mapDisplayToGrid(layout, Number.NaN))).toBe(true);
  });
  it.each([105, 80])(
    "reaches display end using the effective padded native maximum at viewport %s",
    (viewport) => {
      const layout = expanded();
      const maxDisplay = layout.displayTotal - viewport;
      const wanted = mapDisplayToGrid(layout, maxDisplay);
      const reserve = scrollReserve(layout, viewport);
      const effectiveNativeMax = Math.max(0, layout.gridTotal + reserve - viewport);
      expect(reserve).toBeGreaterThanOrEqual(Math.max(0, wanted + viewport - layout.gridTotal));
      expect(effectiveNativeMax).toBeGreaterThanOrEqual(wanted);
      expect(displayScroll(layout, effectiveNativeMax, viewport)).toBeCloseTo(maxDisplay);
      expect(displayScroll(layout, 500, viewport)).toBe(maxDisplay);
    },
  );
  it("non-scrollable display and remeasurement to smaller height remove added padding", () => {
    expect(scrollReserve(expanded(), 129)).toBe(0);
    expect(scrollReserve(expanded(), 200)).toBe(0);
    expect(scrollReserve(expanded(), 105)).toBeGreaterThan(0);
    const shrunk = computeDisplayLayout([unit(0, 0, 100, 100, false)], 100);
    expect(scrollReserve(shrunk, 105)).toBe(0);
    const smaller = computeDisplayLayout([unit(0, 0, 100, 112)], 100);
    expect(scrollReserve(smaller, 105)).toBeLessThan(scrollReserve(expanded(), 105));
    expect(
      displayScroll(
        smaller,
        Math.max(0, smaller.gridTotal + scrollReserve(smaller, 105) - 105),
        105,
      ),
    ).toBeCloseTo(7);
  });
});
describe("E14: visual caret and inverse hit testing primitives", () => {
  it("normalizes measured rects, retains a collapsed width, rejects invalid geometry and duplicates", () => {
    expect(
      lineRects(100, 10, [
        { top: 120, left: 30, width: 0, height: 20 },
        { top: 120, left: 30, width: 0, height: 20 },
        { top: 140, left: 40, width: 12, height: 20 },
        { top: 100, left: 10, width: 20, height: 0 },
        { top: Infinity, left: 0, width: 1, height: 20 },
      ]),
    ).toEqual([
      { top: 20, left: 20, width: 0, height: 20 },
      { top: 40, left: 30, width: 12, height: 20 },
    ]);
  });
  it.each([
    [9, 0],
    [14, 0],
    [15, 1],
    [24, 1],
    [25, 2],
    [50, 2],
  ])("x=%s chooses insertion %s", (x, index) => {
    expect(
      nearestIndex(
        [
          { left: 10, width: 10 },
          { left: 20, width: 10 },
        ],
        x,
      ),
    ).toBe(index);
  });
});
