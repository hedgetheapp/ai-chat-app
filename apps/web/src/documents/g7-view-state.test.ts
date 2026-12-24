import { describe, expect, it } from "vitest";
import { countView, cursorBand, fitsSlot, matchingPeek } from "./g7-view-state";

describe("G7/R1: preserve full rendering without exceeding source slot", () => {
  it.each([
    [20, 27, 300, 300, false],
    [20, 42, 100, 100, false],
    [20, 20, 100, 101, false],
    [20, 20, 100, 100, true],
    [0, 20, 100, 100, false],
  ] as const)(
    "source %i, natural %i, width %i / %i -> inline %s",
    (height, natural, width, contentWidth, fit) =>
      expect(fitsSlot({ top: 0, height, width }, { height: natural, width: contentWidth })).toBe(
        fit,
      ),
  );
  it("does not hide source when geometry is unknown", () => {
    expect(fitsSlot(undefined, { height: 27, width: 100 })).toBe(false);
  });
});
describe("G7/R4: cursor band width is not the existence of a line", () => {
  it.each([
    [0, 0],
    [20, 0],
    [60, 0],
    [0, 40],
  ])("top %i, width %i", (top, width) => {
    expect(cursorBand(100, [{ top: 100 + top, bottom: 120 + top, height: 20, width }])).toEqual({
      top,
      height: 20,
    });
  });
  it("never presents absent geometry as a band", () => {
    expect(cursorBand(100, [{ top: 100, bottom: 100, height: 0, width: 0 }])).toBeNull();
  });
});
describe("G7/R2: fetched pair must match the current confirmed revision", () => {
  const expected = { baseId: "b", baseRevision: 2, projectId: "p", proposalId: "q" };
  const pair = {
    base: { id: "b", project_id: "p", revision: 2, doc_status: "canonical" },
    proposal: {
      id: "q",
      project_id: "p",
      revision: 3,
      doc_status: "proposal",
      base_document_id: "b",
    },
  };
  it("accepts matching pair", () => expect(matchingPeek(expected, pair)).toBe(true));
  it.each([1, 3])("rejects revision %i even with same id", (revision) => {
    expect(matchingPeek(expected, { ...pair, base: { ...pair.base, revision } })).toBe(false);
  });
  it("rejects other base, scope, processed pair", () => {
    expect(
      matchingPeek(expected, {
        ...pair,
        proposal: { ...pair.proposal, base_document_id: "other" },
      }),
    ).toBe(false);
    expect(
      matchingPeek(expected, { ...pair, proposal: { ...pair.proposal, project_id: "other" } }),
    ).toBe(false);
    expect(
      matchingPeek(expected, { ...pair, base: { ...pair.base, doc_status: "archived" } }),
    ).toBe(false);
  });
});
describe("G7/R3: ambiguous state retains rows, not a definitive count", () => {
  const good = { stale: false, loading: false, error: false, busy: false, online: true };
  it("distinguishes zero, none, and last observed zero", () => {
    expect(countView([], good)).toEqual({ current: true, count: 0, retained: false });
    expect(countView(undefined, good)).toEqual({ current: false, count: null, retained: false });
    expect(countView([], { ...good, stale: true })).toEqual({
      current: false,
      count: null,
      retained: true,
    });
  });
  it.each([{ stale: true }, { loading: true }, { error: true }, { busy: true }, { online: false }])(
    "retains last observation while %j",
    (state) => {
      expect(countView([{}], { ...good, ...state })).toEqual({
        current: false,
        count: null,
        retained: true,
      });
    },
  );
});
