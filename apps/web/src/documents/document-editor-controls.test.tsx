import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { Editor, type Position } from "./document-editor";

// JSDOM には scrollIntoView がない（Editor の resize ハンドラが呼ぶため、未処理エラーで CI が落ちる）
Element.prototype.scrollIntoView = vi.fn();

let restoreViewport: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restoreViewport?.();
  restoreViewport = null;
});

function viewportFixture(height = 480, width = 390) {
  const saved: Array<() => void> = [];
  const set = (target: object, key: string, value: unknown) => {
    const prior = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, value });
    saved.push(() =>
      prior ? Object.defineProperty(target, key, prior) : Reflect.deleteProperty(target, key),
    );
  };
  const vv = Object.assign(new EventTarget(), {
    width,
    height,
    offsetLeft: 0,
    offsetTop: 0,
    scale: 1,
  });
  set(window, "innerWidth", width);
  set(window, "innerHeight", 844);
  set(document.documentElement, "clientHeight", 844);
  set(window, "visualViewport", vv);
  set(navigator, "virtualKeyboard", undefined);
  restoreViewport = () => {
    for (const restore of saved.reverse()) restore();
  };
  return {
    vv,
    change: (
      next: Partial<Pick<typeof vv, "width" | "height" | "offsetLeft" | "offsetTop" | "scale">>,
      event = "resize",
    ) => {
      act(() => {
        Object.assign(vv, next);
        vv.dispatchEvent(new Event(event));
      });
    },
  };
}
const focusBody = (el: HTMLTextAreaElement) => act(() => el.focus());

type Props = Parameters<typeof Editor>[0];
const initial = (): Position => ({ a: 1, z: 2, top: 0 });

function EditorHost({
  legacyCaller,
  pos,
}: {
  legacyCaller: { save: () => void; saveDisabled: boolean };
  pos: Position;
}) {
  const [body, setBody] = useState("abc");
  return (
    <Editor
      {...legacyCaller}
      title="題"
      body={body}
      position={pos}
      update={(_title, next) => setBody(next)}
    />
  );
}

it("has only the draft-editing contract, without persistence controls", () => {
  expectTypeOf<keyof Props>().toEqualTypeOf<
    "title" | "body" | "position" | "update" | "readOnly" | "disabled" | "showTitle"
  >();
  const update = vi.fn();
  render(<Editor title="題" body="abc" update={update} position={initial()} />);
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  expect(update).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox", { name: "タイトル" }), {
    target: { value: "新しい題" },
  });
  expect(update).toHaveBeenLastCalledWith("新しい題", "abc");
});

it.each([390, 959, 960, 1280])(
  "omits the top toolbar and its four commands from the DOM at %ipx",
  (width) => {
    const originalWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    try {
      const { container } = render(
        <Editor title="題" body="abc" update={vi.fn()} position={initial()} />,
      );
      const assertAbsent = () => {
        // Inspect the DOM, not visibility: merely hiding the old header must fail.
        expect(container.querySelector(".doc-editor-desktop-format, [role='toolbar']")).toBeNull();
        for (const name of ["見出し2", "太字", "チェックリスト", "内部リンク"]) {
          expect(screen.queryByLabelText(name, { exact: true })).toBeNull();
        }
      };
      assertAbsent();
      fireEvent.focus(screen.getByRole("textbox", { name: "本文" }));
      assertAbsent();
    } finally {
      if (originalWidth) Object.defineProperty(window, "innerWidth", originalWidth);
      else Reflect.deleteProperty(window, "innerWidth");
    }
  },
);

it("accepts typed Markdown and never calls an old save handler on Ctrl+S or blur", () => {
  const update = vi.fn(),
    oldSave = vi.fn(),
    pos = initial();
  // No component prop is restored. Instrument an old JS caller to catch accidental use.
  const legacyCaller = { save: oldSave, saveDisabled: false };
  render(<Editor {...legacyCaller} title="題" body="abc" update={update} position={pos} />);
  const field = screen.getByRole("textbox", { name: "本文" });
  fireEvent.change(field, { target: { value: "a**b**c" } });
  expect(update).toHaveBeenLastCalledWith("題", "a**b**c");
  fireEvent.keyDown(field, { key: "s", ctrlKey: true });
  fireEvent.blur(field);
  expect(oldSave).not.toHaveBeenCalled();
});

it("wraps the current selection with bold through the mobile accessory", () => {
  viewportFixture();
  const update = vi.fn();
  render(<Editor title="題" body="abc" update={update} position={initial()} />);
  const field = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  focusBody(field);
  field.setSelectionRange(1, 2);
  const group = screen.getByLabelText("モバイル書式補助");
  const bold = within(group).getByLabelText("補助：太字");
  fireEvent.mouseDown(bold);
  fireEvent.click(bold);
  expect(update).toHaveBeenLastCalledWith("題", "a**b**c");
});

it("auxiliary insertion uses the selected range; undo restores text and selection, redo reapplies it", () => {
  viewportFixture();
  const oldSave = vi.fn(),
    pos = initial();
  const legacyCaller = { save: oldSave, saveDisabled: false };
  render(<EditorHost legacyCaller={legacyCaller} pos={pos} />);
  const field = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  field.setSelectionRange(1, 2);
  focusBody(field);
  // Fake viewport evidence admits the group; real CSS/Android geometry is a separate check.
  const list = screen.getByLabelText("補助：箇条書き");
  fireEvent.mouseDown(list);
  fireEvent.click(list);
  expect(field.value).toBe("a- bc");
  const after = [field.selectionStart, field.selectionEnd];
  fireEvent.keyDown(field, { key: "z", ctrlKey: true });
  expect(field.value).toBe("abc");
  expect([field.selectionStart, field.selectionEnd]).toEqual([1, 2]);
  fireEvent.keyDown(field, { key: "z", ctrlKey: true, shiftKey: true });
  expect(field.value).toBe("a- bc");
  expect([field.selectionStart, field.selectionEnd]).toEqual(after);
  expect(oldSave).not.toHaveBeenCalled();
});

it("forbids formatting during IME composition, readonly, or disabled states", () => {
  viewportFixture();
  const update = vi.fn(),
    pos = initial();
  const props = { title: "題", body: "abc", position: pos, update };
  const view = render(<Editor {...props} />);
  const field = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  focusBody(field);
  fireEvent.compositionStart(field);
  function assertNoFormat() {
    expect(screen.queryByLabelText("太字", { exact: true })).toBeNull();
    const button = screen.getByLabelText("補助：太字");
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(field.value).toBe("abc");
    expect(update).not.toHaveBeenCalled();
  }
  assertNoFormat();
  fireEvent.compositionEnd(field);
  view.rerender(<Editor {...props} readOnly />);
  expect(field.readOnly).toBe(true);
  expect(screen.queryByLabelText("モバイル書式補助")).toBeNull();
  expect(update).not.toHaveBeenCalled();
  view.rerender(<Editor {...props} disabled />);
  expect(field).toBeDisabled();
  expect(screen.queryByLabelText("モバイル書式補助")).toBeNull();
  expect(update).not.toHaveBeenCalled();
});

it("keyboard open/close/reopen with retained body focus; physical keyboard never reveals the accessory", () => {
  const vp = viewportFixture(844);
  const update = vi.fn(),
    pos = initial();
  render(<Editor title="題" body="abc" update={update} position={pos} />);
  const field = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  focusBody(field);
  field.setSelectionRange(1, 2);
  expect(screen.queryByLabelText("モバイル書式補助")).toBeNull(); // no viewport reduction
  vp.change({ height: 480 });
  const shown = screen.getByLabelText("モバイル書式補助");
  expect(shown).toHaveStyle({ top: "446px", left: "0px", width: "390px" });
  vp.change({ offsetTop: 40 }, "scroll");
  expect(shown).toHaveStyle({ top: "486px" });
  vp.change({ height: 844, offsetTop: 0 });
  expect(screen.queryByLabelText("モバイル書式補助")).toBeNull();
  expect(document.activeElement).toBe(field);
  vp.change({ height: 460 });
  expect(screen.getByLabelText("モバイル書式補助")).toHaveStyle({ top: "426px" });
  expect([field.selectionStart, field.selectionEnd]).toEqual([1, 2]);
  expect(field.value).toBe("abc");
  expect(update).not.toHaveBeenCalled();
  act(() => field.blur());
  expect(screen.queryByLabelText("モバイル書式補助")).toBeNull();
});
it("geometry follows an open keyboard during IME without enabling formatting or changing the draft", () => {
  const vp = viewportFixture(480);
  const update = vi.fn();
  render(<Editor title="題" body="abc" update={update} position={initial()} />);
  const field = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  focusBody(field);
  field.setSelectionRange(1, 2);
  const group = screen.getByLabelText("モバイル書式補助");
  fireEvent.compositionStart(field);
  vp.change({ height: 460, offsetTop: 12 });
  expect(screen.getByLabelText("モバイル書式補助")).toBe(group);
  expect(group).toHaveStyle({ top: "438px" });
  expect(within(group).getByLabelText("補助：太字")).toBeDisabled();
  expect(within(group).getByLabelText("本文のフォーカスを外す")).toBeDisabled();
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe("abc");
  expect([field.selectionStart, field.selectionEnd]).toEqual([1, 2]);
  expect(update).not.toHaveBeenCalled();
  fireEvent.compositionEnd(field);
  expect(screen.getByLabelText("モバイル書式補助")).toBe(group);
});
it("does not expose accessory on wide viewport or zoom/unknown geometry", () => {
  const vp = viewportFixture(480, 960);
  const update = vi.fn();
  render(<Editor title="題" body="abc" update={update} position={initial()} />);
  const field = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  focusBody(field);
  expect(screen.queryByLabelText("モバイル書式補助")).toBeNull();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  vp.change({ width: 390, scale: 2 });
  expect(screen.queryByLabelText("モバイル書式補助")).toBeNull();
  vp.change({ scale: 1, height: Number.NaN });
  expect(screen.queryByLabelText("モバイル書式補助")).toBeNull();
  expect(update).not.toHaveBeenCalled();
});
