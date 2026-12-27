import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PANE_KEY } from "./panes";
import { PreviewFrame } from "./preview-frame";

const savedWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
const dialogProto = HTMLDialogElement.prototype;
const savedShow = Object.getOwnPropertyDescriptor(dialogProto, "showModal");
const savedClose = Object.getOwnPropertyDescriptor(dialogProto, "close");
function width(px: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: px });
}
function reset(prop: string, descriptor: PropertyDescriptor | undefined, obj: object) {
  if (descriptor) Object.defineProperty(obj, prop, descriptor);
  else Reflect.deleteProperty(obj, prop);
}
beforeEach(() => {
  localStorage.removeItem(PANE_KEY);
  Object.defineProperty(dialogProto, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(dialogProto, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});
afterEach(() => {
  cleanup();
  reset("innerWidth", savedWidth, window);
  reset("showModal", savedShow, dialogProto);
  reset("close", savedClose, dialogProto);
  localStorage.removeItem(PANE_KEY);
});
describe("C1 only, synthetic sources / semantic structure", () => {
  it("shows reopen only on closed sides", () => {
    width(1440);
    render(<PreviewFrame />);
    expect(screen.getByTestId("ui-v2-frame")).toBeTruthy();
    expect(screen.getByText("AIチャット", { selector: "strong" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "左ペインを再表示" })).toBeNull();
    expect(screen.queryByRole("button", { name: "右ペインを再表示" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "左ペインを閉じる" }));
    expect(screen.getByRole("button", { name: "左ペインを再表示" })).toBeVisible();
    expect(screen.queryByRole("navigation", { name: "左ナビ" })).toBeNull();
    expect(screen.queryByRole("button", { name: "右ペインを再表示" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "左ペインを再表示" }));
    expect(screen.getByRole("navigation", { name: "左ナビ" })).toBeVisible();
    expect(screen.getByRole("button", { name: "左ペインを閉じる" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "左ペインを再表示" })).toBeNull();
  });
  it("keeps bottom navigation on all four roots and not on their children", () => {
    width(390);
    render(<PreviewFrame />);
    for (const name of ["チャット", "タスク", "ボード", "ノート"]) {
      const bottom = screen.getByRole("navigation", { name: "下部ナビ" });
      fireEvent.click(within(bottom).getByRole("button", { name }));
      expect(within(bottom).getByRole("button", { name }).getAttribute("aria-current")).toBe(
        "page",
      );
    }
    fireEvent.click(screen.getByRole("button", { name: "ノート本文を開く" }));
    expect(screen.queryByRole("navigation", { name: "下部ナビ" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "前の画面に戻る" }));
    expect(screen.getByRole("navigation", { name: "下部ナビ" })).toBeTruthy();
  });
  it("replaces detail contents without stacking dialogs", () => {
    width(1440);
    render(<PreviewFrame />);
    fireEvent.click(screen.getByRole("button", { name: "詳細 1 を開く" }));
    const d = screen.getByRole("dialog", { name: "項目の詳細" });
    fireEvent.click(within(d).getByRole("button", { name: "別の詳細に切り替える" }));
    expect(screen.getAllByRole("dialog")).toEqual([d]);
    expect(d.textContent).toContain("詳細 2：");
    fireEvent.click(within(d).getByRole("button", { name: "項目の詳細を閉じる" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
