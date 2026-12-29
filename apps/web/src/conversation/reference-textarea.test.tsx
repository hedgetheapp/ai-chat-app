// Candidate for the existing application's Vitest + React Testing Library environment.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Markdown } from "../components/markdown";
import { listing } from "../documents/documents-api";
import { readNoteIndex } from "../documents/note-index";
import type { NoteScope } from "../documents/note-reference";
import { ReferenceTextArea } from "./reference-textarea";

vi.mock("../documents/documents-api", () => ({ listing: vi.fn() }));
const id = "01234567-89ab-7123-8def-000000000001";
const g: NoteScope = {
  projectId: "p",
  conversationId: "c",
  revision: "1",
  subscribe: () => () => {},
  isCurrent: () => true,
};
const submit = vi.fn();
function Fixture({
  scope,
  initial = "",
  reject = false,
  readOnly = false,
  disabled = false,
  ordinary,
}: {
  scope?: NoteScope;
  initial?: string;
  reject?: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  ordinary?: (value: string) => void;
}) {
  const r = useRef<HTMLTextAreaElement>(null);
  const [value, set] = useState(initial);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <ReferenceTextArea
        aria-label="本文"
        editor={r}
        conversation="c"
        scope={scope}
        value={value}
        readOnly={readOnly}
        disabled={disabled}
        onChange={(e) => {
          ordinary?.(e.target.value);
          set(e.target.value);
        }}
        replaceDraft={(before, after) => {
          if (reject || value !== before) return false;
          set(after);
          return true;
        }}
      />
      <output data-testid="saved">{value}</output>
      <button type="submit">送信</button>
    </form>
  );
}
function enterSlash() {
  const el = screen.getByRole("textbox") as HTMLTextAreaElement;
  el.focus();
  fireEvent.change(el, { target: { value: "/n", selectionStart: 2, selectionEnd: 2 } });
  return el;
}
const row = { id, project_id: "p", doc_status: "draft", title: "Note1", is_pinned_context: 1 };
// Test fixture generates listing's validated contract; body contents are never used.
const sample = [row] as Awaited<ReturnType<typeof listing>>;
beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  cleanup();
});
it("explicit Enter selects after second scope lookup without submitting", async () => {
  vi.mocked(listing).mockResolvedValue(sample);
  render(<Fixture scope={g} />);
  const el = enterSlash();
  await screen.findByRole("option", { name: "Note1" });
  fireEvent.keyDown(el, { key: "Enter" });
  await waitFor(() =>
    expect(screen.getByTestId("saved").textContent).toBe("[📄 Note1](note:" + id + ")"),
  );
  expect(el.value).toBe("📄 Note1");
  expect(listing).toHaveBeenCalledTimes(2);
  expect(submit).not.toHaveBeenCalled();
});
it("late or missing grant does not fetch, rejected recheck does not insert", async () => {
  const view = render(<Fixture />);
  enterSlash();
  expect(listing).not.toHaveBeenCalled();
  vi.mocked(listing).mockResolvedValueOnce(sample).mockRejectedValueOnce(new Error("fixture"));
  view.rerender(<Fixture scope={g} />);
  const el = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(el, { target: { value: "/no", selectionStart: 3, selectionEnd: 3 } });
  await screen.findByRole("option");
  fireEvent.keyDown(el, { key: "Tab" });
  await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
  expect(el.value).toBe("/no");
  expect(submit).not.toHaveBeenCalled();
});
it("revocation removes loaded title; clicking does not open a window or navigate", async () => {
  let live = true;
  let update = () => {};
  const scope = {
    ...g,
    subscribe: (fn: () => void) => {
      update = fn;
      return () => {};
    },
    isCurrent: () => live,
  };
  vi.mocked(listing).mockResolvedValue(sample.map((r) => ({ ...r, title: "Verified" })));
  const index = await readNoteIndex(scope, "c", new AbortController().signal);
  if (!index) throw new Error("test fixture: index missing");
  const noteView = { scope, conversationId: "c", index };
  const view = render(<Markdown content={"[supplied](note:" + id + ")"} noteView={noteView} />);
  expect(view.getByText("Verified").closest("a,button")).toBeNull();
  act(() => {
    live = false;
    update();
  });
  expect(view.queryByText("Verified")).toBeNull();
  expect(view.getByText("ノート参照")).toBeTruthy();
});

const ref1 = "[📄 Note1](note:" + id + ")";
const ref2 = "[📄 Two](note:01234567-89ab-7123-8def-000000000002)";
const saved = () => screen.getByTestId("saved").textContent;
function box() {
  return screen.getByRole("textbox") as HTMLTextAreaElement;
}
it("shows a single label and backspaces the entire reference just picked", async () => {
  vi.mocked(listing).mockResolvedValue(sample);
  const v = render(<Fixture scope={g} />);
  const el = enterSlash();
  await screen.findByRole("option");
  fireEvent.keyDown(el, { key: "Enter" });
  await waitFor(() => expect(saved()).toBe(ref1));
  expect(v.container.querySelector("[data-note-chip]")?.textContent).toBe("📄 Note1");
  expect(el.selectionStart).toBe(el.value.length);
  fireEvent.keyDown(el, { key: "Backspace" });
  expect(saved()).toBe("");
  expect(el.value).toBe("");
});
it("typing inside a label inserts after it, without modifying its stored ID", () => {
  render(<Fixture initial={"x" + ref1 + "y" + ref2} scope={g} />);
  const el = box();
  el.focus();
  el.setSelectionRange(4, 4);
  el.dispatchEvent(
    new InputEvent("beforeinput", { inputType: "insertText", data: "!", bubbles: true }),
  );
  fireEvent.change(el, {
    target: {
      value: el.value.slice(0, 4) + "!" + el.value.slice(4),
      selectionStart: 5,
      selectionEnd: 5,
    },
  });
  expect(saved()).toBe("x" + ref1 + "!y" + ref2);
});
it("Delete and partial selections remove whole tokens, leaving neighbors intact", () => {
  const first = render(<Fixture initial={"x" + ref1 + "y" + ref2 + "z"} scope={g} />);
  let el = box();
  el.setSelectionRange(1, 1);
  fireEvent.keyDown(el, { key: "Delete" });
  expect(saved()).toBe("xy" + ref2 + "z");
  first.unmount();
  render(<Fixture initial={"x" + ref1 + "y" + ref2 + "z"} scope={g} />);
  el = box();
  el.setSelectionRange(3, 6);
  fireEvent.keyDown(el, { key: "Backspace" });
  expect(saved()).toBe("xy" + ref2 + "z");
});
it("IME owns keys/preedit and commits final text without damaging adjacent references", () => {
  render(<Fixture initial={"x" + ref1 + "y" + ref2} scope={g} />);
  const el = box();
  el.focus();
  const before = el.value,
    pos = "x📄 Note1".length;
  el.setSelectionRange(pos, pos);
  fireEvent.compositionStart(el);
  expect(fireEvent.keyDown(el, { key: "Backspace", keyCode: 229, isComposing: true })).toBe(true);
  expect(saved()).toBe("x" + ref1 + "y" + ref2);
  fireEvent.change(el, { target: { value: before.slice(0, pos) + "変換" + before.slice(pos) } });
  expect(saved()).toBe("x" + ref1 + "y" + ref2);
  fireEvent.compositionEnd(el, { data: "変換" });
  expect(saved()).toBe("x" + ref1 + "変換y" + ref2);
});

it("R4-a refused key deletion leaves native default unhandled but cannot fall through to a new draft write", () => {
  const ordinary = vi.fn();
  render(<Fixture initial={"x" + ref1 + "y"} scope={g} reject ordinary={ordinary} />);
  const el = box();
  el.focus();
  const a = 1,
    b = "x📄 Note1".length;
  el.setSelectionRange(3, 6, "backward");
  fireEvent.select(el);
  expect(fireEvent.keyDown(el, { key: "Backspace" })).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("削除を確定できません");
  expect(saved()).toBe("x" + ref1 + "y");
  expect([el.selectionStart, el.selectionEnd, el.selectionDirection]).toEqual([a, b, "backward"]);
  const event = new InputEvent("beforeinput", {
    inputType: "deleteContentBackward",
    cancelable: true,
    bubbles: true,
  });
  expect(el.dispatchEvent(event)).toBe(true);
  // Model the browser's follow-up input: the refused operation must not be replayed via onChange.
  fireEvent.input(el, {
    target: { value: "xy", selectionStart: 1, selectionEnd: 1 },
    inputType: "deleteContentBackward",
  });
  expect(saved()).toBe("x" + ref1 + "y");
  expect(el.value).toBe("x📄 Note1y");
  expect([el.selectionStart, el.selectionEnd]).toEqual([a, b]);
  expect(ordinary).not.toHaveBeenCalled();
});
it("R4-a beforeinput-only rejected Delete keeps the source; a separate, ordinary explicit edit still works", () => {
  const ordinary = vi.fn();
  render(<Fixture initial={"x" + ref1 + "y"} reject ordinary={ordinary} />);
  const el = box();
  el.focus();
  el.setSelectionRange(1, 1);
  const event = new InputEvent("beforeinput", {
    inputType: "deleteContentForward",
    cancelable: true,
    bubbles: true,
  });
  expect(el.dispatchEvent(event)).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("削除を確定できません");
  // An emoji surrogate may be deleted in one browser-native input; type marks the same refusal.
  fireEvent.input(el, { target: { value: "x Note1y" }, inputType: "deleteContentForward" });
  expect(ordinary).not.toHaveBeenCalled();
  expect(saved()).toBe("x" + ref1 + "y");
  el.setSelectionRange(el.value.length, el.value.length);
  el.dispatchEvent(
    new InputEvent("beforeinput", { inputType: "insertText", bubbles: true, cancelable: true }),
  );
  fireEvent.change(el, {
    target: {
      value: el.value + "!",
      selectionStart: el.value.length + 1,
      selectionEnd: el.value.length + 1,
    },
  });
  expect(saved()).toBe("x" + ref1 + "y!");
  expect(ordinary).toHaveBeenCalledTimes(1);
});
it("R4-a refused cut is explicitly copy-only and preserves raw draft and whole visible selection", () => {
  render(<Fixture initial={"x" + ref1 + "y"} reject />);
  const el = box();
  el.focus();
  el.setSelectionRange(3, 6);
  fireEvent.select(el);
  const setData = vi.fn();
  fireEvent.cut(el, { clipboardData: { setData } });
  expect(setData).toHaveBeenCalledWith("text/plain", ref1);
  expect(saved()).toBe("x" + ref1 + "y");
  expect(screen.getByRole("alert").textContent).toContain("コピーのみ");
  expect([el.selectionStart, el.selectionEnd]).toEqual([1, "x📄 Note1".length]);
});
it("R4-a rejected IME final text is retained as unapplied input, not silently written or lost", () => {
  const ordinary = vi.fn();
  render(<Fixture initial={"x" + ref1 + "y"} reject ordinary={ordinary} />);
  const el = box();
  el.focus();
  const before = el.value,
    pos = "x📄 Note1".length;
  el.setSelectionRange(pos, pos);
  fireEvent.compositionStart(el);
  const typed = before.slice(0, pos) + "変換" + before.slice(pos);
  fireEvent.change(el, { target: { value: typed } });
  fireEvent.compositionEnd(el, { data: "変換" });
  expect(saved()).toBe("x" + ref1 + "y");
  expect(screen.getByRole("alert").textContent).toContain("未反映入力");
  expect(screen.getByLabelText("未反映の入力").textContent).toBe("変換");
  expect(el.value).toBe(before);
  const continuation = new InputEvent("beforeinput", {
    inputType: "insertText",
    data: "変換",
    bubbles: true,
    cancelable: true,
  });
  expect(el.dispatchEvent(continuation)).toBe(true);
  fireEvent.input(el, { target: { value: typed }, inputType: "insertText", data: "変換" });
  expect(saved()).toBe("x" + ref1 + "y");
  expect(ordinary).not.toHaveBeenCalled();
  expect(screen.getByLabelText("未反映の入力").textContent).toBe("変換");
});
it("R4-a fully read-only/disabled editing still cannot alter the stored content", () => {
  const ordinary = vi.fn(),
    v = render(<Fixture initial={ref1} readOnly ordinary={ordinary} />);
  let el = box();
  el.focus();
  el.setSelectionRange(0, el.value.length);
  fireEvent.keyDown(el, { key: "Delete" });
  fireEvent.change(el, { target: { value: "" } });
  expect(saved()).toBe(ref1);
  v.rerender(<Fixture initial={ref1} disabled ordinary={ordinary} />);
  el = box();
  fireEvent.change(el, { target: { value: "changed" } });
  expect(saved()).toBe(ref1);
  expect(ordinary).not.toHaveBeenCalled();
});
it("R4-b actual DOM selection expands before a subsequent editing or copy action", () => {
  render(<Fixture initial={"x" + ref1 + "y" + ref2 + "z"} />);
  const el = box();
  el.focus();
  el.setSelectionRange(3, 6, "backward");
  fireEvent.select(el);
  expect([el.selectionStart, el.selectionEnd, el.selectionDirection]).toEqual([
    1,
    "x📄 Note1".length,
    "backward",
  ]);
  expect(saved()).toBe("x" + ref1 + "y" + ref2 + "z");
  const setData = vi.fn();
  fireEvent.copy(el, { clipboardData: { setData } });
  expect(setData).toHaveBeenCalledWith("text/plain", ref1);
});
it("R4-c inline and fenced code are literal while a real out-of-code reference remains a chip", () => {
  const tick = String.fromCharCode(96);
  const raw =
    tick + ref1 + tick + "\n" + tick.repeat(3) + "\n" + ref2 + "\n" + tick.repeat(3) + "\n" + ref1;
  const v = render(<Fixture initial={raw} />);
  const el = box();
  el.focus();
  expect(v.container.querySelectorAll("[data-note-chip]")).toHaveLength(1);
  expect(el.value.startsWith(tick + ref1 + tick)).toBe(true);
  expect(el.value.includes(ref2)).toBe(true);
  // Select one code-example character. It must stay one actual character.
  const i = el.value.indexOf("Note1");
  el.setSelectionRange(i, i + 1);
  fireEvent.select(el);
  expect([el.selectionStart, el.selectionEnd]).toEqual([i, i + 1]);
  const setData = vi.fn();
  expect(fireEvent.copy(el, { clipboardData: { setData } })).toBe(true);
  expect(setData).not.toHaveBeenCalled();
  el.dispatchEvent(
    new InputEvent("beforeinput", {
      inputType: "deleteContentForward",
      cancelable: true,
      bubbles: true,
    }),
  );
  fireEvent.change(el, {
    target: {
      value: el.value.slice(0, i) + el.value.slice(i + 1),
      selectionStart: i,
      selectionEnd: i,
    },
  });
  expect(saved()).toBe(raw.slice(0, i) + raw.slice(i + 1));
  expect(v.container.querySelectorAll("[data-note-chip]")).toHaveLength(1);
});
