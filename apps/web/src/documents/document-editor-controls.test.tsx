import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Editor } from "./document-editor";

afterEach(cleanup);
it("E09–12/E26/27: only five toolbar controls, save is explicit and respects readonly", () => {
  const save = vi.fn(),
    update = vi.fn(),
    pos = { a: 0, z: 0, top: 0 };
  const view = render(
    <Editor
      title="題"
      body="原文"
      update={update}
      position={pos}
      save={save}
      saveDisabled={false}
    />,
  );
  const toolbar = screen.getByRole("toolbar");
  expect(toolbar.closest("header")).not.toBeNull();
  expect(
    within(toolbar)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["H2", "B", "☑", "[[ ]]", "保存"]);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(within(toolbar).getByRole("button", { name: "保存" }));
  expect(save).toHaveBeenCalledTimes(1);
  view.rerender(
    <Editor
      title="題"
      body="原文"
      readOnly
      update={update}
      position={pos}
      save={save}
      saveDisabled={false}
    />,
  );
  for (const b of within(toolbar).getAllByRole("button")) expect(b).toBeDisabled();
});
