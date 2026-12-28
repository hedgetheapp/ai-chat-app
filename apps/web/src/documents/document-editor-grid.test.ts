import { describe, expect, it } from "vitest";
import { computeDisplayLayout, editorRowHeight, gridSlots, mapGridToDisplay } from "./g7-layout";
import { cursorBand } from "./g7-view-state";

describe("ordinary note editor row geometry", () => {
  it.each([
    [undefined, 20],
    ["", 20],
    ["0px", 20],
    ["1em", 20],
    ["19px", 19],
    [" 18px ", 18],
  ] as const)("CSS %s → %d", (css, row) => {
    expect(editorRowHeight(css)).toBe(row);
  });
  for (const h of [18, 19, 20]) {
    it(`keeps blank/wrapped slots, natural preview height and cursor band at ${h}px`, () => {
      const obs = [
        {
          start: 0,
          blank: false,
          top: 0,
          height: 2 * h,
          naturalHeight: 3 * h,
          naturalWidth: 40,
          rendered: true,
        },
        {
          start: 3,
          blank: true,
          top: h,
          height: 0,
          naturalHeight: 0,
          naturalWidth: 0,
          rendered: false,
        },
        {
          start: 4,
          blank: false,
          top: 3 * h,
          height: h,
          naturalHeight: h,
          naturalWidth: 40,
          rendered: false,
        },
      ];
      const grid = gridSlots(obs, 4 * h, 40, h);
      expect(grid?.units.map((u) => u.gridHeight)).toEqual([2 * h, h, h]);
      const layout = computeDisplayLayout(grid!.units, grid!.gridTotal);
      expect(mapGridToDisplay(layout, 3 * h)).toBe(4 * h);
      expect(cursorBand(4, [{ top: 5, bottom: 13, height: 8, width: 0 }], h)).toEqual({
        top: 1,
        height: h,
      });
      if (h === 20) {
        expect(gridSlots(obs, 80, 40)).toEqual(grid);
        expect(cursorBand(4, [{ top: 5, bottom: 13, height: 8, width: 0 }])).toEqual({
          top: 1,
          height: 20,
        });
      }
    });
  }
});
