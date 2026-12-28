import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useOpenJobDetail } from "../board/open-job-detail";
import { UnsavedChangesProvider } from "../frame/unsaved-changes-context";
import { WindowHost } from "./window-host";
import { useWindows, WindowsProvider } from "./windows-context";

vi.mock("../board/api", async (original) => ({
  ...(await original<typeof import("../board/api")>()),
  fetchJobDetail: () => Promise.reject(new Error("offline fixture")),
}));
vi.mock("../board/landing", () => ({ useGoToConversation: () => () => {} }));
vi.mock("../frame", () => ({ useOutboxEngine: () => ({}) }));

function Board() {
  const [selected, select] = useState(false);
  const open = useOpenJobDetail();
  const windows = useWindows();
  return (
    <aside id="c1-right">
      <button type="button" aria-pressed={selected} onClick={() => select(true)}>
        メンバー A
      </button>
      <button type="button" onClick={(e) => open("one", "対象", e.currentTarget)}>
        詳細
      </button>
      <button
        type="button"
        onClick={(e) =>
          windows.open({
            target: { kind: "note", id: "a" },
            title: "ノート",
            initialForm: "drawer",
            triggerElement: e.currentTarget,
            renderContent: () => "内容",
          })
        }
      >
        ノート
      </button>
    </aside>
  );
}

function mount(width: number) {
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: /min-width:\s*(\d+)px/.test(q) && width >= Number(/(\d+)px/.exec(q)?.[1]),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  render(
    <UnsavedChangesProvider>
      <WindowsProvider>
        <div className="v2-app">
          <section style={{ overflow: "hidden", width: 300 }}>
            <WindowHost canonicalDrawer />
          </section>
          <Board />
        </div>
      </WindowsProvider>
    </UnsavedChangesProvider>,
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  [360, "screen"],
  [360, "swipe"],
  [360, "cross"],
  [1280, "screen"],
  [1280, "escape"],
  [1280, "cross"],
] as const)(
  "S13 actual host: %ipx × %s, same selection and original opener",
  async (width, exit) => {
    mount(width);
    const filter = screen.getByRole("button", { name: "メンバー A" });
    fireEvent.click(filter);
    const opener = screen.getByRole("button", { name: "詳細" });
    opener.focus();
    fireEvent.click(opener);
    const panel = screen.getByTestId("window-panel-job:one");
    const layer = panel.parentElement;
    if (!layer) throw new Error("missing window layer");
    expect(layer.parentElement).toBe(document.querySelector(".v2-app"));
    expect(layer.dataset.windowForm).toBe(width === 360 ? "sheet" : "drawer");
    expect(screen.getByTestId("window-host")).not.toContainElement(panel);
    expect(within(panel).getAllByRole("button", { name: "閉じる" })).toHaveLength(1);
    if (exit === "screen") fireEvent.click(screen.getByTestId("s13-window-screen"));
    if (exit === "escape") {
      fireEvent.keyDown(document, { key: "Escape", isComposing: true });
      expect(layer.dataset.s13Closing).toBe("false");
      fireEvent.keyDown(document, { key: "Escape" });
    }
    if (exit === "cross") fireEvent.click(within(panel).getByRole("button", { name: "閉じる" }));
    if (exit === "swipe") {
      const handle = within(panel).getByTestId("s13-drag-handle");
      Object.defineProperty(handle, "setPointerCapture", { value: vi.fn() });
      const point = (type: string, x: number, y: number) => {
        const ev = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
        Object.defineProperties(ev, { isPrimary: { value: true }, pointerId: { value: 3 } });
        act(() => handle.dispatchEvent(ev));
      };
      point("pointerdown", 100, 200);
      point("pointerup", 160, 220);
      expect(layer.dataset.s13Closing).toBe("false");
      point("pointerdown", 100, 200);
      point("pointerup", 101, 275);
    }
    expect(layer.dataset.s13Closing).toBe("true");
    await waitFor(() => expect(screen.queryByTestId("window-panel-job:one")).toBeNull());
    await waitFor(() => expect(opener).toHaveFocus());
    expect(filter).toHaveAttribute("aria-pressed", "true");
  },
);

it.each([360, 1280])("generic note keeps the existing host at %ipx", (width) => {
  mount(width);
  fireEvent.click(screen.getByRole("button", { name: "ノート" }));
  const panel = screen.getByTestId("window-panel-note:a");
  expect(screen.getByTestId("window-host")).toContainElement(panel);
  expect(screen.queryByTestId("s13-window-screen")).toBeNull();
  if (width === 1280) {
    fireEvent.click(screen.getByTestId("window-drawer-backdrop"));
    expect(panel).toBeInTheDocument();
  }
});
