import { type Box, type DisplayLayout, lineRects } from "./g7-layout";
import { type CharBox, displayedHit, type SourceHit, sourceHitFromRects } from "./g7-selection";

type SourcePoint = { node: Text; offset: number };
function sourceLeaves(span: HTMLElement): Text[] {
  const out: Text[] = [];
  const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text && !node.parentElement?.closest("[data-empty-offset]")) out.push(node);
  }
  return out;
}
function emptyMarkers(raw: HTMLElement) {
  return Array.from(raw.querySelectorAll<HTMLElement>("[data-empty-offset]"));
}
function validOffset(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}
function pointAt(raw: HTMLElement, offset: number): SourcePoint | null {
  if (!validOffset(offset)) return null;
  const marker = emptyMarkers(raw).find((n) => Number(n.dataset.emptyOffset) === offset);
  if (marker?.firstChild instanceof Text) return { node: marker.firstChild, offset: 0 };
  const span = Array.from(raw.querySelectorAll<HTMLElement>("[data-start]"))
    .reverse()
    .find((n) => {
      const start = Number(n.dataset.start);
      const end = Number(n.dataset.end);
      return validOffset(start) && validOffset(end) && offset >= start && offset <= end;
    });
  if (!span) return null;
  let remaining = offset - Number(span.dataset.start);
  for (const node of sourceLeaves(span)) {
    if (remaining <= node.length) return { node, offset: remaining };
    remaining -= node.length;
  }
  return null;
}
function textRange(a: SourcePoint, z: SourcePoint) {
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(z.node, z.offset);
  return range;
}
function rangeBoxes(range: Range): Box[] {
  if (typeof range.getClientRects !== "function") return [];
  return Array.from(range.getClientRects()).filter((r) => r.height > 0);
}
function finiteBox(r: Box | undefined): r is Box {
  return !!r && [r.top, r.left, r.width, r.height].every(Number.isFinite) && r.height > 0;
}

/** Screen coordinates: visualViewport and the overlay must use the same
 * transformed source, not the textarea's untransformed native caret. */
export function caretBox(raw: HTMLElement, offset: number): Box | null {
  try {
    const point = pointAt(raw, offset);
    if (!point) return null;
    const marker = point.node.parentElement?.closest<HTMLElement>("[data-empty-offset]");
    if (marker) {
      const rect = marker.getBoundingClientRect();
      if (finiteBox(rect)) return { top: rect.top, left: rect.left, height: rect.height, width: 0 };
    }
    const range = textRange(point, point);
    const box =
      rangeBoxes(range).find(finiteBox) ??
      (typeof range.getBoundingClientRect === "function"
        ? range.getBoundingClientRect()
        : undefined);
    if (finiteBox(box)) return { top: box.top, left: box.left, width: 0, height: box.height };
    // Some engines return no collapsed rect at a line edge. Derive the
    // caret from an adjacent measured character, without editing the source.
    const text = point.node.data;
    const nextLen = Array.from(text.slice(point.offset))[0]?.length ?? 0;
    const previousLen = Array.from(text.slice(0, point.offset)).at(-1)?.length ?? 0;
    const before = nextLen === 0;
    if (!nextLen && !previousLen) return null;
    const a = before ? point.offset - previousLen : point.offset;
    const z = before ? point.offset : point.offset + nextLen;
    const next = rangeBoxes(
      textRange({ node: point.node, offset: a }, { node: point.node, offset: z }),
    ).find(finiteBox);
    return next
      ? {
          top: next.top,
          left: next.left + (before ? next.width : 0),
          width: 0,
          height: next.height,
        }
      : null;
  } catch {
    return null;
  }
}
export function selectionBoxes(raw: HTMLElement, a: number, z: number): Box[] {
  if (a === z) return [];
  try {
    const start = pointAt(raw, Math.min(a, z));
    const end = pointAt(raw, Math.max(a, z));
    if (!start || !end) return [];
    const base = raw.getBoundingClientRect();
    return lineRects(base.top, base.left, rangeBoxes(textRange(start, end))).filter(
      (r) => r.width > 0,
    );
  } catch {
    return [];
  }
}
function charBoxes(span: HTMLElement): CharBox[] {
  let offset = Number(span.dataset.start);
  const out: CharBox[] = [];
  for (const node of sourceLeaves(span)) {
    let local = 0;
    // Use Unicode code points, not arbitrary halves of a surrogate pair.
    for (const ch of node.data) {
      const next = local + ch.length;
      const range = textRange({ node, offset: local }, { node, offset: next });
      for (const rect of rangeBoxes(range)) {
        if (finiteBox(rect))
          out.push({
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
            start: offset + local,
            end: offset + next,
            lineBreak: ch === "\n",
          });
      }
      local = next;
    }
    offset += node.length;
  }
  return out;
}
/** Maps a visible point back to the original source. Rendered blocks can
 * have more/fewer rows than the hidden mirror, so first invert the block's
 * Y interval, then do text-range hit testing on the corresponding raw row.
 * Missing geometry is not treated as a valid location. */
export function hitSourcePoint(
  raw: HTMLElement,
  layout: DisplayLayout,
  x: number,
  y: number,
): SourceHit | null {
  try {
    const base = raw.getBoundingClientRect();
    const displayY = y - base.top;
    if (![x, y, base.top, base.left].every(Number.isFinite)) return null;
    // The terminal/empty-document marker is outside every source span.
    // Its real display rectangle takes precedence even when the final
    // blank unit owns this grid slot. It represents the actual terminal
    // insertion point, not the preceding line separator's start.
    const standalone = emptyMarkers(raw).find((n) => {
      const r = n.getBoundingClientRect();
      return !n.closest("[data-start]") && finiteBox(r) && y >= r.top && y < r.top + r.height;
    });
    const standaloneOffset = Number(standalone?.dataset.emptyOffset);
    if (validOffset(standaloneOffset)) return { offset: standaloneOffset, characterStart: null };
    const transformed = displayedHit(layout, displayY);
    if (!transformed) {
      // Empty body or a trailing physical line can be a grid gap rather
      // than a Markdown block.
      const marker = emptyMarkers(raw).find((n) => {
        const r = n.getBoundingClientRect();
        return finiteBox(r) && y >= r.top && y < r.top + r.height;
      });
      const offset = Number(marker?.dataset.emptyOffset);
      return validOffset(offset) ? { offset, characterStart: null } : null;
    }
    const span = Array.from(raw.querySelectorAll<HTMLElement>("[data-start]")).find(
      (n) => Number(n.dataset.start) === transformed.unit.start,
    );
    if (!span) return null;
    const rawY = base.top + transformed.rawY;
    const marker = emptyMarkers(span).find((n) => {
      const r = n.getBoundingClientRect();
      return finiteBox(r) && rawY >= r.top && rawY < r.top + r.height;
    });
    const emptyOffset = Number(marker?.dataset.emptyOffset);
    if (validOffset(emptyOffset)) return { offset: emptyOffset, characterStart: null };
    return sourceHitFromRects(charBoxes(span), x, rawY);
  } catch {
    return null;
  }
}

// Preserve the existing insertion-only contract for any callers that do
// not need the word/line selection probe.
export function hitSourceOffset(
  raw: HTMLElement,
  layout: DisplayLayout,
  x: number,
  y: number,
): number | null {
  return hitSourcePoint(raw, layout, x, y)?.offset ?? null;
}

// Measure only the first UTF-16 offset on each logical line, never wrap fragments.
// Use the existing display-slot intervals (rather than offset * rowHeight).
// If a browser or a collapsed preview cannot resolve distinct rows, omit the gutter.
export function logicalGutter(raw: HTMLElement, value: string, layout: DisplayLayout, row: number) {
  try {
    const base = raw.getBoundingClientRect().top;
    const slots = new Map(layout.units.map((u) => [u.start, u]));
    const rows: { start: number; top: number }[] = [];
    let next = 0;
    const accept = (top: number) => {
      if (
        !Number.isFinite(top) ||
        top < 0 ||
        (rows.length > 0 && top <= rows[rows.length - 1]!.top)
      )
        return false;
      rows.push({ start: next, top });
      const lf = value.indexOf("\n", next);
      next = lf < 0 ? value.length + 1 : lf + 1;
      return true;
    };
    for (const span of Array.from(raw.querySelectorAll<HTMLElement>("[data-start]"))) {
      const start = Number(span.dataset.start),
        end = Number(span.dataset.end);
      if (next >= end) continue;
      const slot = slots.get(start);
      if (!slot || next < start) return null;
      let at = start;
      for (const node of sourceLeaves(span)) {
        const z = at + node.length;
        while (next >= at && next < z) {
          const offset = next - at;
          const cp = node.data.codePointAt(offset);
          const range = textRange(
            { node, offset },
            { node, offset: offset + ((cp ?? 0) > 0xffff ? 2 : 1) },
          );
          const box = rangeBoxes(range).find(finiteBox);
          if (!box) return null;
          const delta = Number(span.dataset.delta ?? 0);
          const gridY = Math.round((box.top - base - delta) / row) * row;
          const ratio =
            slot.gridHeight > 0
              ? Math.max(0, Math.min(1, (gridY - slot.gridTop) / slot.gridHeight))
              : 0;
          if (!accept(slot.displayTop + ratio * slot.displayHeight)) return null;
        }
        at = z;
      }
      if (next < end) return null;
    }
    // Empty document or terminal LF: its standalone marker already has tailDelta.
    if (next === value.length) {
      const marker = emptyMarkers(raw).find(
        (n) => !n.closest("[data-start]") && Number(n.dataset.emptyOffset) === next,
      );
      const box = marker?.getBoundingClientRect();
      if (!finiteBox(box) || !accept(box.top - base)) return null;
    }
    return next > value.length ? rows : null;
  } catch {
    return null;
  }
}
