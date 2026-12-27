import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { Editor, type Position } from "./document-editor";

afterEach(cleanup);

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
  const update = vi.fn();
  render(<Editor title="題" body="abc" update={update} position={initial()} />);
  const field = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  fireEvent.focus(field);
  field.setSelectionRange(1, 2);
  const group = screen.getByLabelText("モバイル書式補助");
  const bold = within(group).getByLabelText("補助：太字");
  fireEvent.mouseDown(bold);
  fireEvent.click(bold);
  expect(update).toHaveBeenLastCalledWith("題", "a**b**c");
});

it("auxiliary insertion uses the selected range; undo restores text and selection, redo reapplies it", () => {
  const oldSave = vi.fn(),
    pos = initial();
  const legacyCaller = { save: oldSave, saveDisabled: false };
  render(<EditorHost legacyCaller={legacyCaller} pos={pos} />);
  const field = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  field.setSelectionRange(1, 2);
  fireEvent.focus(field);
  // DOM event contract only. CSS viewport visibility is a real-browser integration check.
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
  const update = vi.fn(),
    pos = initial();
  const props = { title: "題", body: "abc", position: pos, update };
  const view = render(<Editor {...props} />);
  const field = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  fireEvent.focus(field);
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
  assertNoFormat();
  view.rerender(<Editor {...props} disabled />);
  expect(field).toBeDisabled();
  assertNoFormat();
});
