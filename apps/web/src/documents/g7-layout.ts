/** Pure display coordinates. Source offsets and the input's native grid stay separate. */
export type GridUnit = {
  start: number;
  gridTop: number;
  gridHeight: number;
  gridWidth: number;
  naturalHeight: number;
  naturalWidth: number;
  rendered: boolean;
};
export type DisplayUnit = GridUnit & {
  displayTop: number;
  displayHeight: number;
  deltaBefore: number;
};
export type DisplayLayout = { units: DisplayUnit[]; gridTotal: number; displayTotal: number };
const nonnegative = (n: number) =>
  Number.isFinite(n) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, n)) : 0;
const plus = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);

export const DEFAULT_EDITOR_ROW = 20;
export function editorRowHeight(cssValue: string | null | undefined) {
  const match = /^([0-9]+(?:\.[0-9]+)?)px$/.exec(cssValue?.trim() ?? "");
  const n = match ? Number(match[1]) : 0;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_EDITOR_ROW;
}

export function recoverGridTop(rectTop: number, baseTop: number, appliedDelta: number) {
  const n = rectTop - baseTop - appliedDelta;
  return Number.isFinite(n) ? n : 0;
}

/** Input slots are ordered, disjoint native grid intervals; whitespace gaps
 *  (including a terminal empty row) retain their native height. */
export function computeDisplayLayout(
  input: readonly GridUnit[],
  measuredGridTotal = 0,
): DisplayLayout {
  let gridEnd = 0;
  let displayEnd = 0;
  const units = input.map((unit) => {
    const gridTop = Math.max(gridEnd, nonnegative(unit.gridTop));
    const gridHeight = nonnegative(unit.gridHeight);
    const naturalHeight = nonnegative(unit.naturalHeight);
    const displayHeight = unit.rendered ? naturalHeight : gridHeight;
    const displayTop = plus(displayEnd, gridTop - gridEnd);
    const deltaBefore = displayTop - gridTop;
    gridEnd = plus(gridTop, gridHeight);
    displayEnd = plus(displayTop, displayHeight);
    return {
      ...unit,
      gridTop,
      gridHeight,
      naturalHeight,
      gridWidth: nonnegative(unit.gridWidth),
      naturalWidth: nonnegative(unit.naturalWidth),
      displayTop,
      displayHeight,
      deltaBefore,
    };
  });
  const gridTotal = Math.max(gridEnd, nonnegative(measuredGridTotal));
  return { units, gridTotal, displayTotal: plus(displayEnd, gridTotal - gridEnd) };
}

function mapAxis(layout: DisplayLayout, y: number, toDisplay: boolean): number {
  const value = Number.isFinite(y) ? y : 0;
  let fromEnd = 0;
  let toEnd = 0;
  for (const u of layout.units) {
    const fromTop = toDisplay ? u.gridTop : u.displayTop;
    const fromSize = toDisplay ? u.gridHeight : u.displayHeight;
    const toTop = toDisplay ? u.displayTop : u.gridTop;
    const toSize = toDisplay ? u.displayHeight : u.gridHeight;
    // Identity in any gap between slots, and outside the complete document.
    if (value < fromTop) return toEnd + (value - fromEnd);
    if (fromSize === 0 && value === fromTop) return toTop;
    if (fromSize > 0 && value < fromTop + fromSize)
      return toTop + ((value - fromTop) / fromSize) * toSize;
    // At a collapsed interval the corresponding endpoint is the next
    // interval, rather than a division by zero.
    fromEnd = fromTop + fromSize;
    toEnd = toTop + toSize;
  }
  return toEnd + (value - fromEnd);
}
export function mapGridToDisplay(layout: DisplayLayout, y: number) {
  return mapAxis(layout, y, true);
}
export function mapDisplayToGrid(layout: DisplayLayout, y: number) {
  return mapAxis(layout, y, false);
}

/** A native textarea exposes inline glyph boxes; separators may occupy the
 * same native row as the previous unit. Assign physical line boxes once,
 * reserving only intervening empty rows for the blank units. */
export type GridObservation = {
  start: number;
  blank: boolean;
  top: number;
  height: number;
  naturalHeight: number;
  naturalWidth: number;
  rendered: boolean;
};
export function gridSlots(
  observations: readonly GridObservation[],
  rawHeight: number,
  rawWidth: number,
  lineHeight = DEFAULT_EDITOR_ROW,
): { units: GridUnit[]; gridTotal: number } | null {
  if (
    !Number.isFinite(rawHeight) ||
    rawHeight <= 0 ||
    !Number.isFinite(rawWidth) ||
    rawWidth <= 0 ||
    !Number.isFinite(lineHeight) ||
    lineHeight <= 0
  )
    return null;
  const rows = observations.map((u) => ({
    ...u,
    top: Math.max(0, Math.round(u.top / lineHeight) * lineHeight),
    height: Math.max(lineHeight, Math.ceil(u.height / lineHeight) * lineHeight),
  }));
  if (
    observations.some(
      (u) =>
        !Number.isFinite(u.top) ||
        !Number.isFinite(u.height) ||
        (!u.blank && u.height <= 0) ||
        (u.rendered && (!Number.isFinite(u.naturalHeight) || !Number.isFinite(u.naturalWidth))),
    )
  )
    return null;
  let end = 0;
  const gridTotal = Math.max(
    lineHeight,
    Math.round(rawHeight / lineHeight) * lineHeight,
    ...rows.filter((r) => !r.blank).map((r) => r.top + r.height),
  );
  const nextContentTop: (number | undefined)[] = [];
  let nextTop: number | undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    nextContentTop[i] = nextTop;
    if (row && !row.blank) nextTop = row.top;
  }
  const units = rows.map((u, i): GridUnit => {
    // The first newline after a text block is that block's row ending,
    // not another source row. The visible empty rows are the gap to the
    // next content block (or the measured end of the document).
    const gridTop = u.blank ? end : Math.max(end, u.top);
    const gridHeight = u.blank ? Math.max(0, (nextContentTop[i] ?? gridTotal) - gridTop) : u.height;
    end = gridTop + gridHeight;
    return {
      start: u.start,
      gridTop,
      gridHeight,
      gridWidth: rawWidth,
      naturalHeight: u.naturalHeight,
      naturalWidth: u.naturalWidth,
      rendered: u.rendered,
    };
  });
  return { units, gridTotal: Math.max(gridTotal, end) };
}

export type Box = { top: number; left: number; width: number; height: number };
export function lineRects(baseTop: number, baseLeft: number, rects: readonly Box[]): Box[] {
  if (!Number.isFinite(baseTop) || !Number.isFinite(baseLeft)) return [];
  const out: Box[] = [];
  for (const r of rects) {
    if (![r.top, r.left, r.width, r.height].every(Number.isFinite) || r.height <= 0 || r.width < 0)
      continue;
    const box = { top: r.top - baseTop, left: r.left - baseLeft, width: r.width, height: r.height };
    if (
      !out.some(
        (v) =>
          v.top === box.top &&
          v.left === box.left &&
          v.width === box.width &&
          v.height === box.height,
      )
    )
      out.push(box);
  }
  return out;
}

/** In source order on one physical line. Midpoint ties choose the trailing
 * insertion position; the caller maps the returned index to UTF-16 offsets. */
export function nearestIndex(rects: readonly { left: number; width: number }[], x: number) {
  if (!Number.isFinite(x)) return 0;
  for (const [i, r] of rects.entries()) {
    if (
      Number.isFinite(r.left) &&
      Number.isFinite(r.width) &&
      r.width >= 0 &&
      x < r.left + r.width / 2
    )
      return i;
  }
  return rects.length;
}

/** The displayed document may need native scroll headroom near its end,
 * even when the raw source alone fits in the viewport. */
export function displayScroll(layout: DisplayLayout, gridY: number, viewportHeight: number) {
  const max = Math.max(0, layout.displayTotal - nonnegative(viewportHeight));
  return Math.max(0, Math.min(max, mapGridToDisplay(layout, gridY)));
}
export function scrollReserve(layout: DisplayLayout, viewportHeight: number) {
  const viewport = nonnegative(viewportHeight);
  const target = Math.max(0, layout.displayTotal - viewport);
  if (target === 0) return 0;
  const wanted = mapDisplayToGrid(layout, target);
  // Extra padding must first fill any unused native viewport (V-G).
  // Only max(0,G+R-V) is scrollable. Round upward to avoid losing
  // the final fractional pixel to the native scroll extent.
  return Math.ceil(Math.max(0, wanted + viewport - layout.gridTotal));
}
