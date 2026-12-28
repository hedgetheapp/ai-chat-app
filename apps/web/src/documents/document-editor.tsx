import { type MouseEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DocumentMarkdown as Markdown } from "./document-markdown";
import { caretBox, hitSourcePoint, logicalGutter, selectionBoxes } from "./g7-editor-geometry";
import {
  type Box,
  computeDisplayLayout,
  type DisplayLayout,
  type DisplayUnit,
  displayScroll,
  editorRowHeight,
  type GridObservation,
  gridSlots,
  lineRects,
  mapDisplayToGrid,
  recoverGridTop,
  scrollReserve,
} from "./g7-layout";
import {
  beginSourceSelection,
  type ClickOrigin,
  continueSourceClick,
  type DragSelection,
  extendSourceSelection,
  type SourceSelection,
} from "./g7-selection";
import { cursorBand } from "./g7-view-state";
import { type AccessoryPlacement, observeKeyboardAccessory } from "./keyboard-viewport";
import { editUnits, insertMark, marks, selected, sourceLine } from "./live-preview";

type HistoryItem = {
  before: string;
  after: string;
  a: number;
  z: number;
  nextA: number;
  nextZ: number;
};
export type Position = { a: number; z: number; top: number };
export function Editor({
  title,
  body,
  update,
  position,
  showTitle = true,
  disabled = false,
  readOnly = false,
}: {
  title: string;
  body: string;
  update: (title: string, body: string) => void;
  position: Position;
  showTitle?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
}) {
  const el = useRef<HTMLTextAreaElement>(null),
    layer = useRef<HTMLDivElement>(null),
    undo = useRef<HistoryItem[]>([]),
    redo = useRef<HistoryItem[]>([]);
  const [sel, setSel] = useState([position.a, position.z]),
    [composing, ime] = useState(false);
  const raw = useRef<HTMLDivElement>(null);
  const previews = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const units = useMemo(() => editUnits(body), [body]);
  const selectionKey = JSON.stringify(sel);
  const [layout, setLayout] = useState<{
    units: typeof units;
    selectionKey: string;
    display: DisplayLayout;
    viewport: number;
    rowHeight: number;
  } | null>(null);
  const measured = layout?.units === units && layout.selectionKey === selectionKey ? layout : null;
  const layoutRef = useRef<typeof measured>(null);
  layoutRef.current = measured;
  const line = sourceLine(body, sel[1] ?? 0);
  const [band, setBand] = useState<{ top: number; height: number } | null>(null);
  const [gutter, setGutter] = useState<{
    layout: NonNullable<typeof measured>;
    rows: { start: number; top: number }[];
  } | null>(null);
  const [focused, setFocused] = useState(false);
  const [overlay, setOverlay] = useState<{
    layout: NonNullable<typeof measured>;
    caret: Box | null;
    selection: Box[];
  } | null>(null);
  const dragStart = useRef<DragSelection | null>(null);
  const mappedSelection = useRef<SourceSelection | null>(null);
  const clickOrigin = useRef<ClickOrigin | null>(null);
  const inactive = (b: (typeof units)[number]) =>
    !b.blank && !selected(b, sel[0] ?? 0, sel[1] ?? 0);
  const slots = useMemo(
    () => new Map<number, DisplayUnit>(measured?.display.units.map((u) => [u.start, u] as const)),
    [measured],
  );
  const tailDelta = measured ? measured.display.displayTotal - measured.display.gridTotal : 0;

  // Visual metrics and layout are independent from textarea selection/value.
  // Grid positions measured on shifted spans must have the applied delta
  // removed, including a second ResizeObserver observation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依存はレビュー通過時の形に固定する（不足分を足すと幾何・選択の再計算タイミングが変わるため、統合では追加しない）
  useLayoutEffect(() => {
    const r = raw.current;
    const p = previews.current;
    const frame = surface.current;
    if (!r || !p || !frame) return;
    const measure = () => {
      const base = r.getBoundingClientRect();
      const rowHeight = editorRowHeight(
        getComputedStyle(r).getPropertyValue("--doc-editor-line-height"),
      );
      const rawNodes = new Map(
        Array.from(r.querySelectorAll<HTMLElement>("[data-start]")).map(
          (n) => [Number(n.dataset.start), n] as const,
        ),
      );
      const naturalNodes = new Map(
        Array.from(p.querySelectorAll<HTMLElement>("[data-preview-start]")).map(
          (n) =>
            [
              Number(n.dataset.previewStart),
              n.querySelector<HTMLElement>(".doc-render-content"),
            ] as const,
        ),
      );
      const observations: GridObservation[] = [];
      for (const unit of units) {
        const n = rawNodes.get(unit.start);
        if (!n) {
          setLayout(null);
          return;
        }
        const box = n.getBoundingClientRect();
        // Inline glyph boxes can be smaller/larger than a native grid row.
        // Measure physical row tops instead of summing overlapping separator
        // bounding boxes. The latter would double-count a newline.
        const rowTops = Array.from(n.getClientRects())
          .filter((row) => Number.isFinite(row.top) && row.height > 0)
          .map((row) => row.top);
        const firstTop = rowTops.length ? Math.min(...rowTops) : box.top;
        const physicalHeight = rowTops.length
          ? Math.max(
              rowHeight,
              rowHeight * (1 + Math.round((Math.max(...rowTops) - firstTop) / rowHeight)),
            )
          : box.height;
        const rendered = !unit.blank && !selected(unit, sel[0] ?? 0, sel[1] ?? 0);
        const natural = naturalNodes.get(unit.start);
        if (rendered && !natural) {
          setLayout(null);
          return;
        }
        const size = natural?.getBoundingClientRect();
        observations.push({
          start: unit.start,
          blank: unit.blank,
          top: recoverGridTop(firstTop, base.top, Number(n.dataset.delta ?? 0)),
          height: physicalHeight,
          rendered,
          naturalHeight: Math.max(size?.height ?? 0, natural?.scrollHeight ?? 0),
          naturalWidth: Math.max(size?.width ?? 0, natural?.scrollWidth ?? 0),
        });
      }
      const grid = gridSlots(observations, base.height, base.width, rowHeight);
      if (!grid) {
        setLayout(null);
        return;
      }
      const display = computeDisplayLayout(grid.units, grid.gridTotal);
      // The layer/overlay origin starts after the unchanged .75rem padding.
      const style = el.current ? getComputedStyle(el.current) : null;
      const basePadding = Number.parseFloat(style?.paddingTop ?? "") || 12;
      const viewport = Math.max(
        0,
        (frame.clientHeight || frame.getBoundingClientRect().height) - 2 * basePadding,
      );
      setLayout((old) => {
        if (
          old?.units === units &&
          old.selectionKey === selectionKey &&
          old.viewport === viewport &&
          old.rowHeight === rowHeight &&
          JSON.stringify(old.display) === JSON.stringify(display)
        )
          return old;
        return { units, selectionKey, display, viewport, rowHeight };
      });
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(r);
    observer?.observe(frame);
    for (const n of Array.from(p.querySelectorAll<HTMLElement>(".doc-render-content")))
      observer?.observe(n);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [units, selectionKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 依存はレビュー通過時の形に固定する（不足分を足すと幾何・選択の再計算タイミングが変わるため、統合では追加しない）
  useLayoutEffect(() => {
    const r = raw.current;
    if (!r) return;
    function measure() {
      if (!r) return;
      const base = r.getBoundingClientRect();
      const chosen = Array.from(r.querySelectorAll<HTMLElement>(".doc-current-line")).map((n) =>
        n.getBoundingClientRect(),
      );
      setBand(
        cursorBand(
          base.top,
          chosen,
          measured?.rowHeight ??
            editorRowHeight(getComputedStyle(r).getPropertyValue("--doc-editor-line-height")),
        ),
      );
    }
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(r);
    return () => ro?.disconnect();
  }, [line.start, line.end, units, measured]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 依存はレビュー通過時の形に固定する（不足分を足すと幾何・選択の再計算タイミングが変わるため、統合では追加しない）
  useLayoutEffect(() => {
    const r = raw.current;
    if (!r || !measured || !focused || composing) {
      setOverlay(null);
      return;
    }
    const measure = () => {
      const base = r.getBoundingClientRect();
      const a = sel[0] ?? 0;
      const z = sel[1] ?? a;
      const c = a === z ? caretBox(r, z) : null;
      const caret = c ? (lineRects(base.top, base.left, [c])[0] ?? null) : null;
      const selection = a !== z ? selectionBoxes(r, a, z) : [];
      setOverlay((old) =>
        old?.layout === measured &&
        JSON.stringify(old.caret) === JSON.stringify(caret) &&
        JSON.stringify(old.selection) === JSON.stringify(selection)
          ? old
          : { layout: measured, caret, selection },
      );
      // Native key navigation keeps the raw caret on screen. A taller
      // preceding display unit may move it outside the visual viewport.
      // Correct only on selection/layout change, not on every user scroll.
      const n = el.current;
      const edge = a !== z && n?.selectionDirection === "backward" ? a : z;
      const endpoint = a === z ? c : caretBox(r, edge);
      if (n && endpoint && measured.viewport > 0) {
        const y = endpoint.top - base.top;
        const scroll = displayScroll(measured.display, n.scrollTop, measured.viewport);
        const target =
          y < scroll
            ? y
            : y + endpoint.height > scroll + measured.viewport
              ? y + endpoint.height - measured.viewport
              : scroll;
        if (target !== scroll) {
          n.scrollTop = Math.max(
            0,
            mapDisplayToGrid(
              measured.display,
              Math.max(0, Math.min(target, measured.display.displayTotal - measured.viewport)),
            ),
          );
          position.top = n.scrollTop;
          paintScroll(n);
        }
      }
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(r);
    return () => ro?.disconnect();
  }, [measured, focused, composing, selectionKey]);

  // Wait for the measured layout's deltas to be painted onto raw spans.
  useLayoutEffect(() => {
    if (!measured || !raw.current) {
      setGutter(null);
      return;
    }
    const rows = logicalGutter(raw.current, body, measured.display, measured.rowHeight);
    setGutter(rows ? { layout: measured, rows } : null);
  }, [measured, body]);

  const indicators = focused && !composing && overlay?.layout === measured ? overlay : null;
  // If a browser cannot supply usable Range geometry, leave the native
  // indicator available instead of silently suppressing both indicators.
  const customIndicator = !!(
    measured &&
    (composing || indicators?.caret || indicators?.selection.length)
  );

  function paintScroll(n: HTMLTextAreaElement) {
    const current = layoutRef.current;
    const y = current ? displayScroll(current.display, n.scrollTop, current.viewport) : n.scrollTop;
    if (layer.current) layer.current.style.transform = `translateY(-${y}px)`;
  }
  function sync() {
    const n = el.current;
    if (!n) return;
    position.a = n.selectionStart;
    position.z = n.selectionEnd;
    position.top = n.scrollTop;
    paintScroll(n);
    if (!composing)
      setSel((old) =>
        old[0] === position.a && old[1] === position.z ? old : [position.a, position.z],
      );
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依存はレビュー通過時の形に固定する（不足分を足すと幾何・選択の再計算タイミングが変わるため、統合では追加しない）
  useLayoutEffect(() => {
    if (!el.current) return;
    el.current.setSelectionRange(position.a, position.z);
    el.current.scrollTop = position.top;
    const a = el.current.selectionStart,
      z = el.current.selectionEnd;
    setSel((old) => (old[0] === a && old[1] === z ? old : [a, z]));
    paintScroll(el.current);
  }, [position]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依存はレビュー通過時の形に固定する（不足分を足すと幾何・選択の再計算タイミングが変わるため、統合では追加しない）
  useLayoutEffect(() => {
    if (el.current) paintScroll(el.current);
  }, [measured]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依存はレビュー通過時の形に固定する（不足分を足すと幾何・選択の再計算タイミングが変わるため、統合では追加しない）
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const resize = () => {
      const n = el.current,
        mirror = raw.current;
      if (!n || !mirror || document.activeElement !== n) return;
      const caret = caretBox(mirror, n.selectionEnd);
      if (caret && caret.height > 0) {
        const box = n.getBoundingClientRect();
        const top = Math.max(box.top, vv?.offsetTop ?? 0);
        const bottom = Math.min(
          box.bottom,
          (vv?.offsetTop ?? 0) + (vv?.height ?? window.innerHeight),
        );
        const delta =
          caret.top + caret.height > bottom
            ? caret.top + caret.height - bottom + 8
            : caret.top < top
              ? caret.top - top - 8
              : 0;
        if (delta) {
          const current = layoutRef.current;
          n.scrollTop = current
            ? Math.max(
                0,
                mapDisplayToGrid(
                  current.display,
                  displayScroll(current.display, n.scrollTop, current.viewport) + delta,
                ),
              )
            : n.scrollTop + delta;
          position.top = n.scrollTop;
          paintScroll(n);
        }
      }
      n.scrollIntoView({ block: "nearest" });
    };
    vv?.addEventListener("resize", resize);
    return () => vv?.removeEventListener("resize", resize);
  }, [position]);

  function insideTextViewport(n: HTMLTextAreaElement, event: MouseEvent<HTMLTextAreaElement>) {
    const box = n.getBoundingClientRect();
    // Scrollbars remain native even during a multi-click sequence.
    return (
      event.clientX >= box.left &&
      event.clientX < box.left + n.clientWidth &&
      event.clientY >= box.top &&
      event.clientY < box.bottom
    );
  }
  function fromPointer(event: MouseEvent<HTMLTextAreaElement>, continueGesture = false) {
    const n = el.current,
      r = raw.current,
      current = layoutRef.current;
    if (
      !n ||
      !r ||
      !current ||
      disabled ||
      composing ||
      (!continueGesture &&
        !current.display.units.some((u) => u.deltaBefore !== 0 || u.gridHeight !== u.displayHeight))
    )
      return null;
    if (!insideTextViewport(n, event)) return null;
    const hit = hitSourcePoint(r, current.display, event.clientX, event.clientY);
    return hit !== null &&
      hit.offset <= n.value.length &&
      (hit.characterStart === null || hit.characterStart < n.value.length)
      ? hit
      : null;
  }
  function pointerSelection(n: HTMLTextAreaElement, selection: SourceSelection) {
    mappedSelection.current = selection;
    n.setSelectionRange(selection.start, selection.end, selection.direction);
    sync();
  }
  function mouseDown(event: MouseEvent<HTMLTextAreaElement>) {
    // A new gesture must not inherit the result of a previous click.
    mappedSelection.current = null;
    dragStart.current = null;
    if (event.button !== 0 || event.target !== el.current || disabled || composing) {
      clickOrigin.current = null;
      return;
    }
    const n = el.current;
    if (!n || !insideTextViewport(n, event)) {
      clickOrigin.current = null;
      return;
    }
    const measuredHit = fromPointer(event, event.detail > 1 && clickOrigin.current !== null);
    const origin = continueSourceClick(
      clickOrigin.current,
      measuredHit,
      n.value,
      event.clientX,
      event.clientY,
      event.detail,
    );
    clickOrigin.current = origin;
    if (!origin) return; // no current inverse and no verified previous click in this gesture
    const hit = origin.hit;
    // Modifiers and a multi-click are not reasons to use the wrong native
    // Y. Shift keeps the existing anchor, double-click selects a source
    // word, triple-click a physical source line; other modifiers retain
    // the same mapped source click rather than the untransformed row.
    const next = beginSourceSelection(n.value, hit, event.detail, event.shiftKey, {
      start: n.selectionStart,
      end: n.selectionEnd,
      direction: n.selectionDirection,
    });
    n.focus({ preventScroll: true });
    pointerSelection(n, next.selection);
    dragStart.current = next.drag;
    event.preventDefault();
  }
  function mouseMove(event: MouseEvent<HTMLTextAreaElement>) {
    const n = el.current;
    if (dragStart.current === null || !(event.buttons & 1) || !n) {
      dragStart.current = null;
      return;
    }
    const origin = clickOrigin.current;
    if (
      origin &&
      (Math.abs(origin.x - event.clientX) > 4 || Math.abs(origin.y - event.clientY) > 4)
    )
      clickOrigin.current = null;
    // Selecting the last expanded heading can remove every delta mid-drag.
    // This is still the mapped gesture, not a new native mousedown.
    const hit = fromPointer(event, true);
    if (hit === null) return;
    pointerSelection(n, extendSourceSelection(n.value, dragStart.current, hit));
    event.preventDefault();
  }
  function mappedClick(event: MouseEvent<HTMLTextAreaElement>) {
    // Some engines complete their word selection on click/dblclick rather
    // than mousedown. Preserve the already mapped native source selection
    // for that same mouse gesture; never suppress an unhandled click.
    const n = el.current;
    const wanted = mappedSelection.current;
    if (!n || !wanted || event.detail < 1 || composing) return;
    event.preventDefault();
    if (
      wanted.end <= n.value.length &&
      (n.selectionStart !== wanted.start ||
        n.selectionEnd !== wanted.end ||
        (wanted.start !== wanted.end && n.selectionDirection !== wanted.direction))
    )
      pointerSelection(n, wanted);
  }
  useLayoutEffect(() => {
    const end = () => {
      dragStart.current = null;
    };
    const clear = () => {
      end();
      mappedSelection.current = null;
      clickOrigin.current = null;
    };
    window.addEventListener("mouseup", end);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("mouseup", end);
      window.removeEventListener("blur", clear);
    };
  }, []);
  function restore(forward: boolean) {
    const n = el.current,
      from = forward ? redo : undo,
      to = forward ? undo : redo,
      last = from.current.at(-1);
    if (
      disabled ||
      readOnly ||
      composing ||
      !n ||
      !last ||
      n.value !== (forward ? last.before : last.after)
    )
      return false;
    from.current.pop();
    to.current.push(last);
    n.setRangeText(forward ? last.after : last.before, 0, n.value.length, "end");
    n.setSelectionRange(forward ? last.nextA : last.a, forward ? last.nextZ : last.z);
    n.dispatchEvent(new Event("input", { bubbles: true }));
    update(title, n.value);
    sync();
    return true;
  }
  const history = useRef(restore);
  history.current = restore;
  useLayoutEffect(() => {
    const n = el.current;
    if (!n) return;
    const before = (event: InputEvent) => {
      if (
        event.cancelable &&
        (event.inputType === "historyUndo" || event.inputType === "historyRedo") &&
        history.current(event.inputType === "historyRedo")
      )
        event.preventDefault();
    };
    n.addEventListener("beforeinput", before);
    return () => n.removeEventListener("beforeinput", before);
  }, []);
  function format(l: string, r: string) {
    const n = el.current;
    if (!n || disabled || readOnly || composing) return;
    const before = n.value,
      a = n.selectionStart,
      z = n.selectionEnd;
    insertMark(n, l, r);
    redo.current = [];
    undo.current.push({
      before,
      after: n.value,
      a,
      z,
      nextA: n.selectionStart,
      nextZ: n.selectionEnd,
    });
    update(title, n.value);
    sync();
  }
  const [auxFocus, setAuxFocus] = useState(false);
  const auxiliary = useRef<HTMLDivElement>(null);
  const [accessory, setAccessory] = useState<AccessoryPlacement | null>(null);
  const editing = (focused || auxFocus) && !disabled && !readOnly;
  useLayoutEffect(() => {
    if (!editing) {
      setAccessory(null);
      return;
    }
    return observeKeyboardAccessory((measuredPlacement) => {
      const active = document.activeElement;
      const next =
        active === el.current || (active && auxiliary.current?.contains(active))
          ? measuredPlacement
          : null;
      setAccessory((old) =>
        old?.top === next?.top && old?.left === next?.left && old?.width === next?.width
          ? old
          : next,
      );
    });
  }, [editing]);
  useLayoutEffect(() => {
    // A focused accessory can disappear on keyboard close without native blur.
    // Drop only accessory ownership, not the textarea selection or IME state.
    if ((!accessory || !editing) && auxFocus) setAuxFocus(false);
  }, [accessory, editing, auxFocus]);
  return (
    <fieldset disabled={disabled} className="doc-note-editor">
      {showTitle && (
        <label>
          タイトル
          <input
            className="doc-editor-title"
            readOnly={readOnly}
            value={title}
            onChange={(e) => update(e.target.value, body)}
          />
        </label>
      )}
      <div
        className={`doc-surface${customIndicator ? " doc-transformed-indicator" : ""}`}
        ref={surface}
      >
        <div className="doc-layer" ref={layer} aria-hidden="true">
          <div className="doc-overlay" aria-hidden="true">
            {band && <div className="doc-line-band" style={band} />}
            {indicators?.selection.map((box) => (
              <div
                className="doc-display-selection"
                key={`${box.top}:${box.left}:${box.width}:${box.height}`}
                style={box}
              />
            ))}
          </div>
          {measured && gutter?.layout === measured && (
            <div className="doc-editor-gutter" aria-hidden="true">
              {gutter.rows.map((row, index) => (
                <span
                  key={row.start}
                  data-current={row.start === line.start || undefined}
                  style={{ top: row.top }}
                >
                  {index + 1}
                </span>
              ))}
            </div>
          )}
          <div className="doc-raw" ref={raw}>
            {!body && (
              <span data-empty-offset={0} className="doc-current-line doc-empty-line">
                {"\u200b"}
              </span>
            )}
            {units.map((b) => (
              <span
                data-start={b.start}
                data-end={b.end}
                data-delta={slots.get(b.start)?.deltaBefore ?? 0}
                key={b.start}
                className={inactive(b) && slots.has(b.start) ? "doc-mirror" : undefined}
                style={
                  measured
                    ? { position: "relative", top: slots.get(b.start)?.deltaBefore ?? 0 }
                    : undefined
                }
              >
                {(line.start < b.end && line.end > b.start) ||
                (line.start === line.end && line.start >= b.start && line.start < b.end) ? (
                  <>
                    {b.text.slice(0, Math.max(0, line.start - b.start))}
                    <span
                      data-empty-offset={line.start === line.end ? line.start : undefined}
                      className={
                        line.start === line.end
                          ? "doc-current-line doc-empty-line"
                          : "doc-current-line"
                      }
                    >
                      {b.text.slice(
                        Math.max(0, line.start - b.start),
                        Math.max(0, line.end - b.start),
                      ) ||
                        (line.start === line.end && line.start >= b.start && line.start < b.end
                          ? "\u200b"
                          : "")}
                    </span>
                    {b.text.slice(Math.max(0, line.end - b.start))}
                  </>
                ) : (
                  b.text
                )}
              </span>
            ))}
            {body.endsWith("\n") && (
              <span
                data-empty-offset={body.length}
                className={
                  line.start === body.length ? "doc-current-line doc-empty-line" : "doc-empty-line"
                }
                style={{ position: "relative", top: tailDelta }}
              >
                {"\u200b"}
              </span>
            )}
          </div>
          {measured && (
            <div className="doc-grid-spacer" style={{ height: Math.max(0, tailDelta) }} />
          )}
          <div className="doc-overlay" ref={previews}>
            {units.filter(inactive).map((b) => {
              const slot = slots.get(b.start);
              return (
                <div
                  className="doc-render"
                  key={b.start}
                  data-preview-start={b.start}
                  style={{
                    top: slot?.displayTop ?? 0,
                    visibility: slot ? "visible" : "hidden",
                  }}
                >
                  <div className="doc-render-content">
                    <Markdown content={b.preview ?? b.text} />
                  </div>
                </div>
              );
            })}
          </div>
          {indicators?.caret && (
            <div className="doc-overlay doc-caret-layer">
              <div className="doc-display-caret" style={{ ...indicators.caret, width: 2 }} />
            </div>
          )}
        </div>
        <textarea
          aria-label="本文"
          readOnly={readOnly}
          ref={el}
          spellCheck={false}
          value={body}
          style={
            measured
              ? {
                  paddingBottom: `calc(0.75rem + ${scrollReserve(measured.display, measured.viewport)}px)`,
                }
              : undefined
          }
          onMouseDown={mouseDown}
          onMouseMove={mouseMove}
          onClick={mappedClick}
          onDoubleClick={mappedClick}
          onFocus={() => {
            setFocused(true);
            sync();
          }}
          onBlur={(event) => {
            const next = event.relatedTarget;
            setAuxFocus(next instanceof Node && !!auxiliary.current?.contains(next));
            setFocused(false);
            dragStart.current = null;
            mappedSelection.current = null;
            clickOrigin.current = null;
          }}
          onChange={(e) => {
            mappedSelection.current = null;
            dragStart.current = null;
            clickOrigin.current = null;
            update(title, e.currentTarget.value);
            sync();
          }}
          onSelect={sync}
          onScroll={sync}
          onCompositionStart={(e) => {
            mappedSelection.current = null;
            dragStart.current = null;
            clickOrigin.current = null;
            setSel([e.currentTarget.selectionStart, e.currentTarget.selectionEnd]);
            ime(true);
          }}
          onCompositionEnd={() => {
            ime(false);
            if (el.current) setSel([el.current.selectionStart, el.current.selectionEnd]);
          }}
          onKeyDown={(e) => {
            mappedSelection.current = null;
            dragStart.current = null;
            clickOrigin.current = null;
            if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
            const k = e.key.toLowerCase();
            if (k === "z" || k === "y") {
              if (restore(k === "y" || e.shiftKey)) e.preventDefault();
            }
          }}
        />
      </div>
      {editing &&
        accessory &&
        createPortal(
          // biome-ignore lint/a11y/useSemanticElements: Preserve the named accessory group without adding a nested fieldset.
          <div
            ref={auxiliary}
            className="doc-editor-aux"
            style={accessory}
            role="group"
            aria-label="モバイル書式補助"
            onFocus={() => setAuxFocus(true)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                setAuxFocus(false);
            }}
          >
            {(
              [
                [marks[0], "H2"],
                [marks[1], "B"],
                [["箇条書き", "- ", ""], "箇条書き"],
                [marks[2], "チェック"],
                [marks[3], "リンク"],
              ] as const
            ).map(([[name, l, r], label]) => (
              <button
                key={name}
                type="button"
                aria-label={`補助：${name}`}
                disabled={disabled || readOnly || composing}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => format(l, r)}
              >
                {label}
              </button>
            ))}
            <button
              className="doc-aux-dismiss"
              type="button"
              aria-label="本文のフォーカスを外す"
              disabled={disabled || composing}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                el.current?.blur();
                event.currentTarget.blur();
                setAuxFocus(false);
              }}
            >
              ⌄
            </button>
          </div>,
          document.body,
        )}
    </fieldset>
  );
}
