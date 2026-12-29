// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Markdown } from "../../components/markdown";

const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
  cleanup();
  if (original) Object.defineProperty(navigator, "clipboard", original);
  else Reflect.deleteProperty(navigator, "clipboard");
});
it("copies only the clicked fenced block via the public Markdown component", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(
    <Markdown
      content={["`inline`", "", "```", "first", "```", "", "```", "  second", "```"].join("\n")}
    />,
  );
  const buttons = screen.getAllByRole("button", { name: "コードをコピー" });
  expect(buttons).toHaveLength(2);
  expect(writeText).not.toHaveBeenCalled();
  const secondButton = buttons[1];
  if (!secondButton) throw new Error("expected a second copy button");
  fireEvent.click(secondButton);
  await waitFor(() => expect(screen.getByText("コピーしました")).toBeTruthy());
  expect(writeText.mock.calls).toEqual([["  second\n"]]);
});
it("shows a failure rather than a check when clipboard denies", async () => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async () => {
        throw Error("denied");
      },
    },
  });
  render(<Markdown content={"    code"} />);
  fireEvent.click(screen.getByRole("button", { name: "コードをコピー" }));
  await waitFor(() => expect(screen.getByText("コピーできませんでした")).toBeTruthy());
  expect(screen.queryByText("コピーしました")).toBeNull();
});
