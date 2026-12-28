import {
  type RefObject,
  type TextareaHTMLAttributes,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { type NoteIndex, readNoteIndex } from "../documents/note-index";
import {
  changedRange,
  current,
  editNotes,
  editorOffset,
  hits,
  insert,
  type NoteMeta,
  type NoteProjection,
  type NoteScope,
  noteProjection,
  rawOffset,
  trigger,
  wholeNoteSelection,
} from "../documents/note-reference";

const never = () => false;
const noSubscribe = () => () => {};
interface Props extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  editor: RefObject<HTMLTextAreaElement | null>;
  conversation: string;
  scope?: NoteScope;
  onIndex?: (value: NoteIndex) => void;
  value: string;
  replaceDraft: (before: string, after: string) => boolean;
}
type Request = { scope: NoteScope; start: number; rows: readonly NoteMeta[] };
type SelectionRange = { a: number; b: number; direction: "forward" | "backward" | "none" };
type RejectedNative = SelectionRange & {
  el: HTMLTextAreaElement;
  conversation: string;
  raw: string;
  expected: string;
  type: "deleteContentBackward" | "deleteContentForward" | "composition";
  waitingBefore: boolean;
  input?: string;
};
function expanded(el: HTMLTextAreaElement, p: NoteProjection): SelectionRange {
  const direction = el.selectionDirection ?? "none";
  const a = el.selectionStart,
    b = el.selectionEnd;
  const range = el.value === p.text ? wholeNoteSelection(p, a, b) : { a, b };
  if (range.a !== a || range.b !== b) el.setSelectionRange(range.a, range.b, direction);
  return { ...range, direction };
}
function matchesContinuation(
  mark: RejectedNative,
  inputType: string | undefined,
  display?: string,
  data?: string | null,
) {
  // An unclassified native event immediately following refusal cannot establish
  // a new, independent edit. In particular some engines emit insertText after IME.
  return (
    !inputType ||
    (mark.type === "composition"
      ? inputType === "insertCompositionText" ||
        inputType === "insertFromComposition" ||
        (inputType === "insertText" && (!data || data === mark.input))
      : inputType === mark.type) ||
    (display !== undefined && display === mark.expected)
  );
}
export function ReferenceTextArea({
  editor,
  conversation,
  scope,
  value,
  replaceDraft,
  onIndex,
  ...props
}: Props) {
  const model = useMemo(() => noteProjection(value), [value]);
  const [ime, setIme] = useState<string | null>(null);
  const imeBase = useRef<
    | ({
        model: NoteProjection;
        el: HTMLTextAreaElement;
        conversation: string;
        lastDisplay: string;
      } & SelectionRange)
    | null
  >(null);
  const native = useRef<{ raw: string; a: number; b: number } | null>(null);
  const refusedNative = useRef<RejectedNative | null>(null);
  const pendingRestore = useRef<
    (SelectionRange & { raw: string; el: HTMLTextAreaElement; conversation: string }) | null
  >(null);
  // Unsaved explicit input only, never a fetched title or proposed replacement document.
  const nextInputId = useRef(0);
  const [failure, setFailure] = useState<{
    conversation: string;
    message: string;
    inputs: readonly { id: number; text: string }[];
  } | null>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const clip = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{ value: string; a: number; b: number } | null>(null);
  const [request, setRequest] = useState<Request | null>(null);
  const [index, setIndex] = useState(0);
  const choosing = useRef<AbortController | null>(null);
  const choiceAt = useRef<{
    el: HTMLTextAreaElement;
    text: string;
    a: number;
    b: number;
    scope: NoteScope | undefined;
    conversation: string;
  } | null>(null);
  const composing = useRef(false);
  const pendingCaret = useRef<{ text: string; caret: number } | null>(null);
  const listId = useId();
  const live = useSyncExternalStore(
    scope?.subscribe ?? noSubscribe,
    scope?.isCurrent ?? never,
    never,
  );
  const valid = live && current(scope, conversation);
  const q = valid && selection?.value === value ? trigger(value, selection.a, selection.b) : null;
  const start = q?.start ?? -1;
  const sample = (el: HTMLTextAreaElement, p = model) => {
    if (composing.current) return;
    if (el.value === p.text) expanded(el, p);
    // Chromium can emit a duplicate select event on the selection key itself.
    // Do not cancel the fresh lookup unless text, selection or target changed.
    const at = choiceAt.current;
    if (
      choosing.current &&
      at &&
      at.el === el &&
      at.text === el.value &&
      at.a === el.selectionStart &&
      at.b === el.selectionEnd
    )
      return;
    choosing.current?.abort();
    choosing.current = null;
    if (
      el.value !== p.text ||
      p.runs.some((t) => el.selectionStart > t.start && el.selectionStart < t.end)
    ) {
      setSelection(null);
      return;
    }
    setSelection({
      value: p.raw,
      a: rawOffset(p, el.selectionStart, "left"),
      b: rawOffset(p, el.selectionEnd, "right"),
    });
    setIndex(0);
  };
  const close = () => {
    choosing.current?.abort();
    choosing.current = null;
    setSelection(null);
    setIndex(0);
  };
  const reject = (
    message: string,
    el: HTMLTextAreaElement,
    range: SelectionRange,
    raw: string,
    input?: string,
  ) => {
    pendingCaret.current = null;
    pendingRestore.current = { ...range, raw, el, conversation };
    close();
    // Allocate once per rejected input, not inside a replayable state updater.
    const retained = input?.length ? { id: ++nextInputId.current, text: input } : null;
    setFailure((old) => ({
      conversation,
      message,
      inputs: [
        ...(old?.conversation === conversation ? old.inputs : []),
        ...(retained ? [retained] : []),
      ],
    }));
  };
  useLayoutEffect(() => {
    // A retained input belongs only to the originating conversation.
    refusedNative.current = null;
    pendingRestore.current = null;
    imeBase.current = null;
    native.current = null;
    composing.current = false;
    setIme(null);
    setFailure((old) => (old?.conversation === conversation ? old : null));
  }, [conversation]);
  useLayoutEffect(() => {
    const restore = pendingRestore.current;
    if (!restore) return;
    pendingRestore.current = null;
    const el = editor.current;
    if (
      el &&
      el === restore.el &&
      restore.conversation === conversation &&
      restore.raw === value &&
      el.value === model.text &&
      el === el.ownerDocument.activeElement
    )
      el.setSelectionRange(restore.a, restore.b, restore.direction);
  }); // A refusal schedules a commit; consume its one-shot selection before paint.
  useEffect(() => {
    setRequest(null);
    if (start < 0 || !valid || !scope || !current(scope, conversation)) return;
    const ac = new AbortController();
    void readNoteIndex(scope, conversation, ac.signal)
      .then((index) => {
        if (!ac.signal.aborted && index && current(scope, conversation)) {
          setRequest({ scope, start, rows: index.notes });
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) setRequest(null);
      });
    return () => ac.abort();
  }, [scope, conversation, start, valid]);
  useLayoutEffect(
    () => () => {
      const at = choiceAt.current;
      if (at && at.scope === scope && at.conversation === conversation) choosing.current?.abort();
    },
    [scope, conversation],
  );
  useLayoutEffect(() => {
    const pending = pendingCaret.current;
    if (!pending) return;
    pendingCaret.current = null;
    const el = editor.current;
    if (el && el === el.ownerDocument.activeElement && value === pending.text)
      el.setSelectionRange(editorOffset(model, pending.caret), editorOffset(model, pending.caret));
  }, [editor, value, model]);
  const rows =
    q && request?.scope === scope && request?.start === start ? hits(request.rows, q.query) : [];
  const active = rows.length ? Math.min(index, rows.length - 1) : 0;
  useEffect(() => {
    if (rows.length)
      editor.current?.ownerDocument
        .getElementById(listId + "-" + active)
        ?.scrollIntoView?.({ block: "nearest" });
  }, [active, rows.length, listId, editor]);
  const pick = async (id: string) => {
    const el = editor.current;
    if (
      !el ||
      !selection ||
      !q ||
      !current(scope, conversation) ||
      choosing.current ||
      !rows.some((r) => r.id === id)
    )
      return;
    const before = value,
      a = selection.a,
      b = selection.b;
    const ac = new AbortController();
    choosing.current = ac;
    choiceAt.current = {
      el,
      text: el.value,
      a: el.selectionStart,
      b: el.selectionEnd,
      scope,
      conversation,
    };
    try {
      const index = await readNoteIndex(scope, conversation, ac.signal);
      if (
        ac.signal.aborted ||
        !current(scope, conversation) ||
        editor.current !== el ||
        composing.current ||
        el !== el.ownerDocument.activeElement ||
        el.value !== model.text ||
        rawOffset(model, el.selectionStart, "left") !== a ||
        rawOffset(model, el.selectionEnd, "right") !== b
      )
        return;
      const fresh = index && hits(index.notes, q.query).find((r) => r.id === id);
      if (!fresh) {
        close();
        return;
      }
      const next = insert(before, a, b, fresh);
      if (next) {
        pendingCaret.current = next;
        if (!replaceDraft(before, next.text)) pendingCaret.current = null;
        else if (index && current(scope, conversation)) onIndex?.(index);
      }
      close();
    } catch {
      if (!ac.signal.aborted) close();
    } finally {
      if (choosing.current === ac) choosing.current = null;
    }
  };
  const commit = (next: { text: string; caret: number }) => {
    pendingCaret.current = next;
    try {
      if (!replaceDraft(value, next.text)) {
        pendingCaret.current = null;
        return false;
      }
    } catch {
      pendingCaret.current = null;
      return false;
    }
    close();
    return true;
  };
  const deleteAtomic = (el: HTMLTextAreaElement, back: boolean, fromKey: boolean) => {
    if (el.readOnly || el.disabled || el.value !== model.text) return false;
    const range = expanded(el, model);
    let { a, b } = range;
    if (a === b) {
      if (back) a = Math.max(0, a - 1);
      else b = Math.min(model.text.length, b + 1);
    }
    if (!model.runs.some((t) => a < t.end && b > t.start)) return false;
    const next = editNotes(model, a, b, "");
    if (commit(next)) return true;
    // Do not report a refused delete as handled. If the browser follows the
    // unprevented key with native input, that *same* denied edit must not be
    // sent via ordinary onChange to overwrite a newer/denied draft.
    refusedNative.current = {
      ...range,
      el,
      conversation,
      raw: value,
      expected: model.text.slice(0, a) + model.text.slice(b),
      type: back ? "deleteContentBackward" : "deleteContentForward",
      waitingBefore: fromKey,
    };
    const reportRefusal = () =>
      reject("参照の削除を確定できませんでした。下書きと選択を保持します。", el, range, value);
    // Native beforeinput is registered directly, outside React's event handler.
    // Commit only the refusal notice/selection restoration before native input
    // may continue; never flush a successful draft write or change the refusal.
    if (fromKey) reportRefusal();
    else flushSync(reportRefusal);
    return false;
  };
  useLayoutEffect(() => {
    const el = editor.current;
    if (!el) return;
    const before = (event: InputEvent) => {
      if (el.readOnly || el.disabled || composing.current || event.isComposing) return;
      const denied = refusedNative.current;
      if (
        denied &&
        denied.el === el &&
        denied.conversation === conversation &&
        (denied.waitingBefore || denied.type === "composition") &&
        matchesContinuation(denied, event.inputType, undefined, event.data)
      ) {
        denied.waitingBefore = false;
        return;
      }
      // A new explicit native input is not the continuation of a denied edit.
      refusedNative.current = null;
      if (el.value !== model.text) return;
      const { a, b } = expanded(el, model);
      native.current = { raw: value, a, b };
      if (
        event.cancelable &&
        (event.inputType === "deleteContentBackward" ||
          event.inputType === "deleteContentForward") &&
        deleteAtomic(el, event.inputType === "deleteContentBackward", false)
      )
        event.preventDefault();
    };
    el.addEventListener("beforeinput", before);
    return () => el.removeEventListener("beforeinput", before);
  });
  // The real textarea owns focus, selection, screen-reader text and IME.
  // A noninteractive layer paints only the rounded background of each label.
  useLayoutEffect(() => {
    const el = editor.current,
      m = mirror.current,
      k = clip.current;
    if (k) k.style.visibility = ime !== null ? "hidden" : "";
    if (!el || !m || !k) return;
    const sync = () => {
      const s = getComputedStyle(el);
      for (const key of [
        "font",
        "fontFamily",
        "fontSize",
        "fontWeight",
        "fontStyle",
        "fontVariant",
        "lineHeight",
        "letterSpacing",
        "wordSpacing",
        "textIndent",
        "direction",
        "textAlign",
        "tabSize",
        "padding",
        "whiteSpace",
        "wordBreak",
        "overflowWrap",
      ] as const)
        m.style[key] = s[key];
      k.style.left = el.clientLeft + "px";
      k.style.top = el.clientTop + "px";
      k.style.width = el.clientWidth + "px";
      k.style.height = el.clientHeight + "px";
      m.style.width = el.clientWidth + "px";
      m.style.transform = "translate(" + -el.scrollLeft + "px," + -el.scrollTop + "px)";
    };
    if (model.runs.length && props.rows === 1) {
      el.style.height = "auto";
      el.style.height = Math.max(28, Math.min(el.scrollHeight, 120)) + "px";
    }
    sync();
    el.addEventListener("scroll", sync);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", sync);
      ro?.disconnect();
    };
  }, [model, editor, ime, props.rows]);
  const highlights = [];
  let offset = 0;
  for (const t of model.runs) {
    highlights.push(
      model.text.slice(offset, t.start),
      <span
        key={t.rawStart}
        data-note-chip=""
        style={{
          borderRadius: "0.35em",
          backgroundColor: "rgba(88,140,220,.20)",
          boxDecorationBreak: "clone",
        }}
      >
        {model.text.slice(t.start, t.end)}
      </span>,
    );
    offset = t.end;
  }
  highlights.push(model.text.slice(offset));
  return (
    <>
      <div className="cv-note-popup" data-open={rows.length > 0} aria-hidden={!rows.length}>
        {rows.length > 0 && (
          <div id={listId} role="listbox" aria-label="ノート参照候補" tabIndex={-1}>
            <ul role="presentation">
              {rows.map((r, i) => (
                <li role="presentation" key={r.id} className="relative">
                  <button
                    type="button"
                    role="option"
                    id={listId + "-" + i}
                    tabIndex={-1}
                    aria-selected={i === active}
                    className="block w-full text-start after:absolute after:inset-0 aria-selected:bg-accent"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void pick(r.id)}
                  >
                    {r.title}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <div className="relative min-w-0 flex-1" style={{ position: "relative", minWidth: 0 }}>
        <textarea
          {...props}
          value={ime ?? model.text}
          ref={editor}
          style={{ ...props.style, display: "block" }}
          aria-autocomplete={valid ? "list" : undefined}
          aria-controls={rows.length ? listId : undefined}
          aria-activedescendant={rows.length ? listId + "-" + active : undefined}
          onChange={(e) => {
            const el = e.currentTarget;
            if (el.readOnly || el.disabled) {
              el.value = ime ?? model.text;
              return;
            }
            if (imeBase.current) {
              imeBase.current.lastDisplay = el.value;
              setIme(el.value);
              return;
            }
            const denied = refusedNative.current;
            refusedNative.current = null;
            const nativeEvent = e.nativeEvent as InputEvent;
            if (
              denied &&
              denied.el === el &&
              denied.conversation === conversation &&
              matchesContinuation(denied, nativeEvent.inputType, el.value, nativeEvent.data)
            ) {
              // Restore only the current display, never write the previous raw
              // value through a different persistence callback.
              refusedNative.current = denied; // duplicate native input is still the denied operation
              if (
                (!nativeEvent.inputType ||
                  (denied.type === "composition" &&
                    nativeEvent.inputType === "insertText" &&
                    !nativeEvent.data)) &&
                el.value !== denied.expected
              ) {
                const extra =
                  typeof nativeEvent.data === "string" && nativeEvent.data.length
                    ? nativeEvent.data
                    : value === denied.raw
                      ? changedRange(model.text, el.value, denied.a, denied.b).add
                      : "";
                if (extra)
                  reject(
                    "入力の確定を確認できませんでした。未反映入力を保持します。",
                    el,
                    denied,
                    denied.raw,
                    extra,
                  );
              }
              native.current = null;
              el.value = model.text;
              if (value === denied.raw) el.setSelectionRange(denied.a, denied.b, denied.direction);
              return;
            }
            if (!model.runs.length) {
              props.onChange?.(e);
              sample(el, noteProjection(el.value));
              return;
            }
            const before = native.current;
            native.current = null;
            if (el.value === model.text) return;
            const d = changedRange(
              model.text,
              el.value,
              before?.raw === value ? before.a : undefined,
              before?.raw === value ? before.b : undefined,
            );
            const next = editNotes(model, d.a, d.b, d.add);
            // For ordinary native edits use the existing onChange contract, even
            // when note lookup/CAS is disabled (e.g. a paused sender may still
            // edit its local draft). The owner synchronously reads target.value.
            let applied = false;
            if (props.onChange) {
              const display = el.value,
                a = el.selectionStart,
                b = el.selectionEnd;
              try {
                el.value = next.text;
                props.onChange(e);
              } finally {
                el.value = display;
                el.setSelectionRange(a, b);
              }
              pendingCaret.current = next;
              applied = true;
            } else {
              applied = commit(next);
              if (!applied)
                reject(
                  "編集を確定できませんでした。未反映入力を保持します。",
                  el,
                  {
                    a: before?.raw === value ? before.a : d.a,
                    b: before?.raw === value ? before.b : d.b,
                    direction: "none",
                  },
                  value,
                  d.add,
                );
            }
            if (applied) {
              const p = noteProjection(next.text);
              const caret = editorOffset(p, next.caret);
              setSelection({
                value: p.raw,
                a: rawOffset(p, caret, "left"),
                b: rawOffset(p, caret, "right"),
              });
            }
          }}
          onSelect={(e) => {
            sample(e.currentTarget);
            props.onSelect?.(e);
          }}
          onBlur={(e) => {
            props.onBlur?.(e);
            close();
          }}
          onCompositionStart={(e) => {
            refusedNative.current = null;
            const el = e.currentTarget;
            const range = expanded(el, model);
            composing.current = true;
            close();
            if (model.runs.length) {
              imeBase.current = { model, el, conversation, lastDisplay: el.value, ...range };
              setIme(e.currentTarget.value);
            }
            props.onCompositionStart?.(e);
          }}
          onCompositionEnd={(e) => {
            const base = imeBase.current;
            imeBase.current = null;
            composing.current = false;
            setIme(null);
            props.onCompositionEnd?.(e);
            if (!base) {
              sample(e.currentTarget);
              return;
            }
            const el = e.currentTarget;
            if (base.conversation !== conversation || base.el !== el) return;
            const sameDraft = value === base.model.raw;
            const writable = sameDraft && !el.readOnly && !el.disabled;
            const nativeText = el.value;
            // A normal composition cancellation is not a new edit. But if this
            // draft became unwritable or stale, retain the known preedit input.
            if (writable && nativeText === base.model.text) return;
            const d = changedRange(
              base.model.text,
              writable ? nativeText : base.lastDisplay,
              base.a,
              base.b,
            );
            if (writable && commit(editNotes(base.model, d.a, d.b, d.add))) return;
            const retainedInput = typeof e.data === "string" && e.data.length ? e.data : d.add;
            // Preserve the explicit input independently, without reapplying the
            // rejected CAS via onChange or mixing it into the newer draft.
            refusedNative.current = {
              a: base.a,
              b: base.b,
              direction: base.direction,
              el,
              conversation,
              raw: base.model.raw,
              expected: el.value,
              type: "composition",
              waitingBefore: false,
              input: retainedInput,
            };
            reject(
              "変換の確定を反映できませんでした。未反映入力を保持します。",
              el,
              base,
              base.model.raw,
              retainedInput,
            );
          }}
          onCopy={(e) => {
            props.onCopy?.(e);
            const el = e.currentTarget;
            if (
              e.defaultPrevented ||
              composing.current ||
              el.value !== model.text ||
              el.selectionStart === el.selectionEnd ||
              !model.runs.some((t) => el.selectionStart < t.end && el.selectionEnd > t.start)
            )
              return;
            expanded(el, model);
            e.clipboardData.setData(
              "text/plain",
              value.slice(
                rawOffset(model, el.selectionStart, "left"),
                rawOffset(model, el.selectionEnd, "right"),
              ),
            );
            e.preventDefault();
          }}
          onCut={(e) => {
            props.onCut?.(e);
            const el = e.currentTarget;
            if (
              e.defaultPrevented ||
              composing.current ||
              el.readOnly ||
              el.disabled ||
              el.value !== model.text ||
              el.selectionStart === el.selectionEnd ||
              !model.runs.some((t) => el.selectionStart < t.end && el.selectionEnd > t.start)
            )
              return;
            const range = expanded(el, model);
            // Preserve the selected raw text on the clipboard before a destructive
            // edit. On refusal keep it copy-only, with a visible failure.
            e.preventDefault();
            try {
              e.clipboardData.setData(
                "text/plain",
                value.slice(rawOffset(model, range.a, "left"), rawOffset(model, range.b, "right")),
              );
            } catch {
              reject("切り取りを確定できませんでした。", el, range, value);
              return;
            }
            if (!commit(editNotes(model, range.a, range.b, "")))
              reject("切り取りを確定できませんでした（コピーのみ）。", el, range, value);
          }}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && !composing.current && e.keyCode !== 229)
              refusedNative.current = null;
            if (
              e.defaultPrevented ||
              e.nativeEvent.isComposing ||
              composing.current ||
              e.keyCode === 229 ||
              e.altKey ||
              e.ctrlKey ||
              e.metaKey ||
              e.shiftKey
            ) {
              props.onKeyDown?.(e);
              return;
            }
            if (
              !e.currentTarget.readOnly &&
              !e.currentTarget.disabled &&
              (e.key === "Backspace" || e.key === "Delete") &&
              deleteAtomic(e.currentTarget, e.key === "Backspace", true)
            ) {
              e.preventDefault();
              return;
            }
            if (e.key === "Escape" && q) {
              e.preventDefault();
              close();
              return;
            }
            if (!rows.length) {
              props.onKeyDown?.(e);
              return;
            }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setIndex((active + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
              return;
            }
            if (e.key === "Enter" || e.key === "Tab") {
              e.preventDefault();
              e.stopPropagation();
              const row = rows[active];
              if (row) void pick(row.id);
              return;
            }
            props.onKeyDown?.(e);
          }}
        />
        <div
          aria-hidden="true"
          ref={clip}
          style={{
            position: "absolute",
            overflow: "hidden",
            pointerEvents: "none",
            userSelect: "none",
          }}
        >
          <div ref={mirror} style={{ boxSizing: "border-box", color: "transparent" }}>
            {highlights}
          </div>
        </div>
        {failure?.conversation === conversation && (
          <div role="alert" className="text-xs text-muted-foreground">
            <p>{failure.message}</p>
            {failure.inputs.length > 0 && (
              <section aria-label="未反映の入力">
                {failure.inputs.map((input) => (
                  <p key={input.id} className="whitespace-pre-wrap break-words">
                    {input.text}
                  </p>
                ))}
              </section>
            )}
            <button type="button" onClick={() => setFailure(null)}>
              未反映の通知を閉じる
            </button>
          </div>
        )}
      </div>
    </>
  );
}
