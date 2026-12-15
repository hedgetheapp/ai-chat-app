import { describe, expect, it, vi } from "vitest";
import { captureScrollPosition, restoreScrollPosition } from "./scroll-position";

function rect(top: number, height: number) {
  return new DOMRect(0, top, 260, height);
}

describe("conversation scroll coordinates", () => {
  it("does not anchor to the article wrapping an expanded thread", () => {
    const viewport = document.createElement("div");
    viewport.dataset.syncViewport = "";
    viewport.innerHTML = `
      <article data-row-kind="confirmed" data-message-id="parent">
        <div data-scroll-content></div>
        <section data-thread-scroll-anchor="parent">
          <div data-sync-viewport><article data-row-kind="confirmed" data-message-id="child"></article></div>
        </section>
      </article>`;
    const parent = viewport.querySelector("article");
    const body = viewport.querySelector("[data-scroll-content]");
    const thread = viewport.querySelector("section");
    const child = thread?.querySelector("article");
    if (!parent || !body || !thread || !child) throw new Error("missing fixture");
    Object.defineProperty(viewport, "clientHeight", { value: 90 });
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(rect(110, 90));
    vi.spyOn(parent, "getBoundingClientRect").mockReturnValue(rect(20, 400));
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue(rect(20, 60));
    vi.spyOn(thread, "getBoundingClientRect").mockReturnValue(rect(90, 260));
    vi.spyOn(child, "getBoundingClientRect").mockReturnValue(rect(100, 90));
    expect(captureScrollPosition(viewport)).toEqual({
      key: JSON.stringify(["thread", "parent"]),
      offset: -20,
    });
  });

  it("restores an individual child row when inserts or reflow change its offset", () => {
    const viewport = document.createElement("div");
    viewport.dataset.syncViewport = "";
    viewport.innerHTML = '<div data-row-kind="confirmed" data-message-id="reply"></div>';
    const row = viewport.firstElementChild;
    if (!row) throw new Error("missing row");
    Object.defineProperty(viewport, "clientHeight", { value: 150 });
    Object.defineProperty(viewport, "clientTop", { value: 2 });
    viewport.scrollTop = 120;
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(rect(210, 150));
    const measure = vi.spyOn(row, "getBoundingClientRect").mockReturnValue(rect(195, 55));
    const saved = captureScrollPosition(viewport);
    expect(saved?.offset).toBe(-17);
    if (!saved) throw new Error("missing position");
    measure.mockReturnValue(rect(255, 55));
    expect(restoreScrollPosition(viewport, saved)).toBe(true);
    expect(viewport.scrollTop).toBe(180);
  });
});
