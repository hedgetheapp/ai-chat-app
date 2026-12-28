// Standalone presentation regression checks for the two adjacent Unit A candidates.
// node --test composer-appearance.test.mjs (no server, credentials or network).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./composer.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("./stage-one.css", import.meta.url), "utf8");
const unitStyle = css.split("/* Stage-one composer only.")[1] ?? "";
test("Stage-one frame matches radius, spacing, fill and absence of a border", () => {
  const rule = unitStyle.match(/\[data-cv-composer\] \{([^}]+)\}/)?.[1] ?? "";
  for (const token of ["#f1f3f6", "border: none", "18px", "8px 12px 10px", "gap: 6px"])
    assert.ok(rule.includes(token), token);
});
test("Chips and textarea have narrow and wide presentations at 960px", () => {
  assert.ok(source.includes("ids.slice(0, 4)") && source.includes("i >= 2"));
  assert.ok(source.includes("ids.length - 2") && source.includes("ids.length - 4"));
  assert.ok(unitStyle.includes(".cv-picker [data-wide] { display: none; }"));
  assert.match(
    unitStyle,
    /@media \(min-width: 960px\) \{[^}]*\}[^}]*\[data-wide\] \{ display: inline-flex;/,
  );
  assert.match(unitStyle, /textarea \{ min-height: 28px; max-height: 100px;/);
  assert.match(
    unitStyle,
    /@media \(min-width: 960px\) \{\s*\[data-cv-composer\] textarea \{ max-height: 120px;/,
  );
});
test("Placeholder, disabled future-tool descriptions and submit decoration", () => {
  assert.ok(source.includes('placeholder="メッセージを入力"'));
  assert.ok(source.includes('type="button" disabled aria-label={`${label}：今後対応予定`}'));
  assert.ok(source.includes("Icon: Paperclip") && source.includes("Icon: Mic"));
  assert.ok(source.includes('<SendHorizontal aria-hidden="true" size={18} strokeWidth={1.75}'));
});
test("The focusable picker retains visible keyboard focus and respects reduced motion", () => {
  assert.match(unitStyle, /summary:focus-visible \{\s*outline: 2px solid/);
  assert.match(
    unitStyle,
    /@media \(prefers-reduced-motion: no-preference\) \{\s*\[data-cv-composer\] .cv-picker\[open\] fieldset \{ animation: cv-address-in 140ms/,
  );
});
