import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const screensPath = resolve(import.meta.dirname, "./screens.tsx");
const screensContent = readFileSync(screensPath, "utf-8");

/**
 * Every plain `className="..."` literal in screens.tsx. The two conversation
 * screen wrappers (screen-s8-main-conversation / screen-s9-project-workspace)
 * are the only elements that carry `min-h-[420px]`, so their class strings are
 * identified by that marker.
 */
function wrapperClassStrings(): string[] {
  return Array.from(
    screensContent.matchAll(/className="([^"]*)"/g),
    (match) => match[1] ?? "",
  ).filter((literal) => literal.includes("min-h-[420px]"));
}

describe("Conversation screen wrapper height (44px main overflow fix, plan A)", () => {
  it("finds exactly the two screen wrappers", () => {
    expect(screensContent).toContain('data-testid="screen-s8-main-conversation"');
    expect(screensContent).toContain('data-testid="screen-s9-project-workspace"');
    expect(wrapperClassStrings()).toHaveLength(2);
  });

  it("sizes both wrappers with h-full so they always match main's content box", () => {
    for (const classString of wrapperClassStrings()) {
      expect(classString.split(/\s+/)).toContain("h-full");
    }
  });

  it("does not size the wrappers with a 100dvh calc (the source of the 44px overflow)", () => {
    for (const classString of wrapperClassStrings()) {
      expect(classString).not.toContain("100dvh");
      expect(classString).not.toContain("h-[calc(");
    }
  });
});
