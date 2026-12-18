import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "../components/markdown";
import { blocks, insertMark, marks, selected } from "./live-preview";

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
  disabled = false,
  readOnly = false,
}: {
  title: string;
  body: string;
  update: (title: string, body: string) => void;
  position: Position;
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
  const [rects, R] = useState<Record<number, { top: number; height: number }>>({});
  const units = useMemo(() => blocks(body), [body]);
  useLayoutEffect(() => {
    const r = raw.current;
    if (!r) return;
    const measure = () => {
      const p = r.getBoundingClientRect();
      const next: Record<number, { top: number; height: number }> = {};
      const spans = r.children;
      for (const [i, unit] of units.entries()) {
        const n = spans.item(i);
        if (!n || unit.blank) continue;
        const a = n.getBoundingClientRect();
        next[unit.start] = { top: a.top - p.top, height: a.height };
      }
      R(next);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(r);
    return () => observer?.disconnect();
  }, [units]);
  function sync() {
    const n = el.current;
    if (!n) return;
    position.a = n.selectionStart;
    position.z = n.selectionEnd;
    position.top = n.scrollTop;
    if (layer.current) layer.current.style.transform = `translateY(-${n.scrollTop}px)`;
    if (!composing) setSel([position.a, position.z]);
  }
  useLayoutEffect(() => {
    if (!el.current) return;
    el.current.setSelectionRange(position.a, position.z);
    el.current.scrollTop = position.top;
    if (layer.current) layer.current.style.transform = `translateY(-${position.top}px)`;
  }, [position]);
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const resize = () => {
      const n = el.current,
        mirror = raw.current;
      if (!n || !mirror || document.activeElement !== n) return;
      const offset = n.selectionEnd;
      const span = Array.from(mirror.querySelectorAll<HTMLElement>("[data-start]"))
        .reverse()
        .find((s) => Number(s.dataset.start) <= offset);
      const text = span?.firstChild;
      if (span && text?.nodeType === Node.TEXT_NODE) {
        const range = document.createRange();
        range.setStart(
          text,
          Math.min(offset - Number(span.dataset.start), text.textContent?.length ?? 0),
        );
        range.collapse(true);
        const caret = range.getBoundingClientRect(),
          box = n.getBoundingClientRect(),
          top = Math.max(box.top, vv?.offsetTop ?? 0),
          bottom = Math.min(box.bottom, (vv?.offsetTop ?? 0) + (vv?.height ?? window.innerHeight));
        if (caret.height > 0 && caret.bottom > bottom) n.scrollTop += caret.bottom - bottom + 8;
        else if (caret.height > 0 && caret.top < top) n.scrollTop -= top - caret.top + 8;
      }
      n.scrollIntoView({ block: "nearest" });
    };
    vv?.addEventListener("resize", resize);
    return () => vv?.removeEventListener("resize", resize);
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
  return (
    <fieldset disabled={disabled}>
      <label>
        タイトル
        <input readOnly={readOnly} value={title} onChange={(e) => update(e.target.value, body)} />
      </label>
      <div className="doc-tools" role="toolbar" aria-label="Markdown 記法">
        {marks.map(([name, l, r]) => (
          <button
            key={name}
            type="button"
            disabled={readOnly}
            aria-label={name}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const n = el.current;
              if (!n) return;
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
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <div className="doc-surface">
        <div className="doc-layer" ref={layer} aria-hidden="true">
          <div className="doc-raw" ref={raw}>
            {units.map((b) => (
              <span
                data-start={b.start}
                key={b.start}
                className={
                  !b.blank && !selected(b, sel[0] ?? 0, sel[1] ?? 0) ? "doc-mirror" : undefined
                }
              >
                {b.text}
              </span>
            ))}
          </div>
          <div className="doc-overlay">
            {units.map(
              (b) =>
                !b.blank &&
                !selected(b, sel[0] ?? 0, sel[1] ?? 0) &&
                rects[b.start] && (
                  <div className="doc-render" key={b.start} style={rects[b.start]}>
                    <Markdown content={b.preview ?? b.text} />
                  </div>
                ),
            )}
          </div>
        </div>
        <textarea
          aria-label="本文"
          readOnly={readOnly}
          ref={el}
          spellCheck={false}
          value={body}
          onChange={(e) => {
            update(title, e.currentTarget.value);
            sync();
          }}
          onSelect={sync}
          onScroll={sync}
          onCompositionStart={() => ime(true)}
          onCompositionEnd={() => {
            ime(false);
            if (el.current) setSel([el.current.selectionStart, el.current.selectionEnd]);
          }}
          onKeyDown={(e) => {
            if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
            const k = e.key.toLowerCase();
            if (k === "z" || k === "y") {
              if (restore(k === "y" || e.shiftKey)) e.preventDefault();
            }
          }}
        />
      </div>
    </fieldset>
  );
}
