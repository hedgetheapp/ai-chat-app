import { expect, it } from "vitest";
import { wikiRanges } from "./document-markdown";

it("E08: wiki markers are decorations only; exclude code and links, never interpret a URL", () => {
  const root = document.createElement("div");
  const text = document.createTextNode("参照 [[開発]] と [[https://example.invalid]]");
  root.appendChild(text);
  for (const tag of ["code", "pre", "a"]) {
    const n = document.createElement(tag);
    n.textContent = "[[除外]]";
    root.appendChild(n);
  }
  expect(wikiRanges(root).map((r) => r.toString())).toEqual([
    "[[開発]]",
    "[[https://example.invalid]]",
  ]);
  expect(root.querySelector("[href]")).toBeNull();
});
