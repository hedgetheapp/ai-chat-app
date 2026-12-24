import { type Box, type DisplayLayout, mapDisplayToGrid, nearestIndex } from "./g7-layout";

export type SourceHit = { offset: number; characterStart: number | null };
export type CharBox = Box & { start: number; end: number; lineBreak?: boolean };
export type SourceSelection = { start: number; end: number; direction: "forward" | "backward" };
type Granularity = "point" | "word" | "line";
export type DragSelection = { anchorStart: number; anchorEnd: number; granularity: Granularity };
function finite(n: number) {
  return Number.isFinite(n);
}
function bound(value: string, n: number) {
  return Number.isFinite(n) ? Math.max(0, Math.min(value.length, Math.trunc(n))) : 0;
}
function verticalDistance(rect: Box, y: number) {
  return Math.max(rect.top - y, y - (rect.top + rect.height), 0);
}
function containsRow(rect: Box, y: number) {
  return y >= rect.top && y < rect.top + rect.height;
}

/** Resolve a displayed Y through the SAME coordinate transform used by
 * rendering; return its source unit and the shifted raw rectangle Y. */
export function displayedHit(layout: DisplayLayout, displayY: number) {
  if (!finite(displayY)) return null;
  const unit = layout.units.find(
    (u) =>
      u.displayHeight > 0 && displayY >= u.displayTop && displayY < u.displayTop + u.displayHeight,
  );
  if (!unit) return null;
  return { unit, rawY: mapDisplayToGrid(layout, displayY) + unit.deltaBefore };
}

/** The insertion boundary and actual clicked character are different when
 * the pointer is on a character's right half (especially at a word end).
 * Keep both; double-click must not choose the next word by mistake. */
export function sourceHitFromRects(
  chars: readonly CharBox[],
  x: number,
  y: number,
): SourceHit | null {
  if (!finite(x) || !finite(y)) return null;
  const valid = chars.filter(
    (r) =>
      [r.top, r.left, r.width, r.height, r.start, r.end].every(finite) &&
      r.height > 0 &&
      r.width >= 0 &&
      Number.isSafeInteger(r.start) &&
      Number.isSafeInteger(r.end) &&
      r.start >= 0 &&
      r.end > r.start,
  );
  let closest = valid[0];
  if (!closest) return null;
  for (const c of valid) {
    // At the exact boundary, the preceding row has distance zero too.
    // Prefer the row that actually contains Y (half-open interval).
    if (
      verticalDistance(c, y) < verticalDistance(closest, y) ||
      (containsRow(c, y) && !containsRow(closest, y))
    )
      closest = c;
  }
  const top = closest.top,
    rowHeight = closest.height;
  const line = valid.filter((c) => Math.abs(c.top - top) < Math.min(c.height, rowHeight) / 2);
  const last = line.at(-1);
  if (!last) return null;
  // A measured physical row consisting solely of its line separator
  // represents the insertion point BEFORE that separator. Its width is
  // normally zero; x at/right of its midpoint must not enter the next
  // physical line. Keep zero-width ordinary glyphs and nonempty rows on
  // the preexisting character hit path, and do not claim a row for which
  // the available separator rectangle does not actually contain Y.
  if (containsRow(closest, y) && line.every((c) => c.lineBreak === true))
    return { offset: closest.start, characterStart: closest.start };
  const index = nearestIndex(line, x);
  const offset = index === line.length ? last.end : line[index]?.start;
  if (offset === undefined) return null;
  const actual = line.find((c) => x >= c.left && x < c.left + c.width);
  let nearest: CharBox | undefined = actual;
  if (!nearest) {
    for (const c of line) {
      if (
        !nearest ||
        Math.abs(c.left + c.width / 2 - x) < Math.abs(nearest.left + nearest.width / 2 - x)
      )
        nearest = c;
    }
  }
  return { offset, characterStart: nearest?.start ?? null };
}

function granularity(detail: number): Granularity {
  return detail >= 3 ? "line" : detail === 2 ? "word" : "point";
}
type WordSegment = { index: number; segment: string };
type WordSegmenter = { segment(source: string): Iterable<WordSegment> };
type WordSegmenterConstructor = new (
  locales?: string | string[],
  options?: { granularity: "word" },
) => WordSegmenter;

/** Source-based native-style word selection: use the browser's locale word
 * breaker, not display text, Markdown tokens or whitespace-only splitting.
 * If Intl.Segmenter is unavailable, use Unicode word/whitespace runs and
 * individual punctuation code points, limited to the physical source line. */
function wordRange(value: string, probe: number) {
  const rowStart = probe === 0 ? 0 : value.lastIndexOf("\n", probe - 1) + 1;
  const after = value.indexOf("\n", probe);
  const rowEnd = after < 0 ? value.length : after;
  const row = value.slice(rowStart, rowEnd),
    relative = probe - rowStart;
  if (relative < 0 || relative >= row.length) return { start: probe, end: probe };
  const Constructor = (Intl as unknown as { Segmenter?: WordSegmenterConstructor }).Segmenter;
  if (Constructor) {
    try {
      const segments = new Constructor(undefined, { granularity: "word" }).segment(row);
      for (const part of segments) {
        if (relative >= part.index && relative < part.index + part.segment.length)
          return { start: rowStart + part.index, end: rowStart + part.index + part.segment.length };
      }
    } catch {
      /* The deterministic source-only fallback is below. */
    }
  }
  const words = row.matchAll(/[\p{L}\p{N}\p{M}_]+|\s+|[^\s\p{L}\p{N}\p{M}_]/gu);
  for (const part of words) {
    const i = part.index;
    if (i !== undefined && relative >= i && relative < i + part[0].length)
      return { start: rowStart + i, end: rowStart + i + part[0].length };
  }
  return { start: probe, end: probe };
}
function targetRange(value: string, hit: SourceHit, mode: Granularity) {
  const at = bound(value, hit.offset);
  if (mode === "point") return { start: at, end: at };
  const probe = hit.characterStart === null ? at : bound(value, hit.characterStart);
  if (mode === "word")
    return hit.characterStart === null ? { start: at, end: at } : wordRange(value, probe);
  // Triple (and subsequent) click selects the physical source line, with
  // its own line separator when present. It cannot select an unrelated
  // native row just because earlier display units are taller.
  const start = probe === 0 ? 0 : value.lastIndexOf("\n", probe - 1) + 1;
  const after = value.indexOf("\n", probe);
  return { start, end: after < 0 ? value.length : after + 1 };
}
function directed(anchor: number, at: number): SourceSelection {
  return {
    start: Math.min(anchor, at),
    end: Math.max(anchor, at),
    direction: at < anchor ? "backward" : "forward",
  };
}

/** Extending a word/line selection includes both original and target units.
 * Shift-click instead carries the native selection's fixed anchor.
 * The output is always a UTF-16 selection for the existing textarea. */
export function extendSourceSelection(
  value: string,
  drag: DragSelection,
  hit: SourceHit,
): SourceSelection {
  const from = bound(value, drag.anchorStart),
    to = bound(value, drag.anchorEnd);
  const target = targetRange(value, hit, drag.granularity);
  if (from === to && target.start < from && target.end > to)
    return directed(from, hit.offset < from ? target.start : target.end);
  if (target.start < from) return directed(to, target.start);
  if (target.end > to) return directed(from, target.end);
  return directed(from, to);
}

export function beginSourceSelection(
  value: string,
  hit: SourceHit,
  clickDetail: number,
  shift: boolean,
  native: { start: number; end: number; direction: string | null },
): { selection: SourceSelection; drag: DragSelection } {
  const mode = granularity(clickDetail);
  const target = targetRange(value, hit, mode);
  const anchor = bound(value, native.direction === "backward" ? native.end : native.start);
  const drag: DragSelection = shift
    ? { anchorStart: anchor, anchorEnd: anchor, granularity: mode }
    : { anchorStart: target.start, anchorEnd: target.end, granularity: mode };
  return { selection: extendSourceSelection(value, drag, hit), drag };
}

/** Browser click-count continuity is source-bound. A first click can
 * collapse a previously rendered heading before the second click arrives
 * at the same screen coordinates. Do not retarget that gesture. */
export type ClickOrigin = { hit: SourceHit; value: string; x: number; y: number; detail: number };
export function continueSourceClick(
  previous: ClickOrigin | null,
  measured: SourceHit | null,
  value: string,
  x: number,
  y: number,
  detail: number,
): ClickOrigin | null {
  if (
    previous &&
    detail > 1 &&
    previous.detail === detail - 1 &&
    previous.value === value &&
    Math.abs(previous.x - x) <= 4 &&
    Math.abs(previous.y - y) <= 4
  )
    return { hit: previous.hit, value, x, y, detail };
  return measured ? { hit: measured, value, x, y, detail } : null;
}
