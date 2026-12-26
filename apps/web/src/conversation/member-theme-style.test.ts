import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

// NOTE (coordinator correction): `?raw` CSS imports return "" under this repo's
// vitest config (CSS processing disabled), so read the sources via fs, following
// the existing stage-one.test.tsx pattern. Assertions are unchanged.
const stage = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
const tokens = readFileSync(resolve(import.meta.dirname, "../index.css"), "utf-8");

// Source contracts complement (not replace) computed-style tests in the browser.
it("B-02/B-03 B2 bubbles: no left bar; bubble and name use the row's own member colors, self stays neutral", () => {
  // U-07 (2026-12-26) replaced the left color line with B2 bubbles: the row
  // itself is transparent and borderless; the member color now reaches the
  // AI bubble background (--member-color-bubble) and the speaker name ink.
  expect(stage).not.toMatch(/border-left: var\(--cv-bar-width\)/);
  expect(stage).toMatch(/\[data-cv-row\]\s*\{[^}]*background: transparent;/);
  expect(stage).toMatch(
    /\[data-cv-row="ai"\]\s*\{[^}]*--cv-ink: var\(--agent-color, var\(--cv-member-ink, #5f6368\)\);/,
  );
  expect(stage).toMatch(/\[data-cv-row="self"\]\s*\{[^}]*--cv-ink: #1f1f1f;/);
  expect(stage).toMatch(/\.cv-speaker > strong\.cv-name\s*\{\s*color: var\(--cv-ink, #1f1f1f\)/);
  // AI bubble background comes from the member's pale bubble color, assigned
  // per [data-color]; the self bubble is the fixed neutral gray.
  expect(stage).toMatch(
    /> \.cv-bubble-line\s*> \.cv-bubble \{\s*background: var\(--member-color-bubble, #f0f4f9\);/,
  );
  expect(stage).toMatch(/> \.cv-bubble-line\s*> \.cv-bubble \{\s*background: #f1f3f4;/);
  expect(stage).toContain("--member-color-bubble: var(--color-member-blue-bubble, #f3f7fe);");
});
it("B-04/F-20/F-21 names palette pairs and distinguishes regular and thread sizes", () => {
  for (const [key, ink, soft] of [
    ["blue", "1967d2", "e8f0fe"],
    ["green", "137333", "e6f4ea"],
    ["purple", "7627bb", "f3e8fd"],
    ["amber", "b06000", "fef7e0"],
    ["rose", "c5221f", "fce8e6"],
  ]) {
    expect(tokens).toContain(`--color-member-${key}: #${ink};`);
    expect(tokens).toContain(`--color-member-${key}-soft: #${soft};`);
  }
  expect(tokens).toContain("--member-icon-size-sm: 24px;");
  expect(tokens).toContain("--member-icon-size-md: 28px;");
  expect(tokens).toMatch(
    /@media \(min-width: 960px\)\s*\{\s*:root,\s*:host \{\s*--member-icon-size-md: 30px;/,
  );
  expect(stage).toContain("--cv-thread-avatar: var(--member-icon-size-sm);");
});
