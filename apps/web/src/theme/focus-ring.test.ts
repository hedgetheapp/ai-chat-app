import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const cssPath = resolve(import.meta.dirname, "../index.css");
const cssContent = readFileSync(cssPath, "utf-8");

interface CssRule {
  selector: string;
  body: string;
  /** Offset of the rule's selector inside the @layer base block. */
  start: number;
}

/**
 * The complete selector list of the focus-ring exception (FR-1/FR-2): free-text
 * fields only, so that interactive controls keep the ring from the global rule.
 */
const EXPECTED_EXCEPTION_SELECTORS = [
  "input:not([type]):focus-visible",
  'input[type="email"]:focus-visible',
  'input[type="number"]:focus-visible',
  'input[type="password"]:focus-visible',
  'input[type="search"]:focus-visible',
  'input[type="tel"]:focus-visible',
  'input[type="text"]:focus-visible',
  'input[type="url"]:focus-visible',
  "textarea:focus-visible",
] as const;

/** Controls that must keep the focus ring (FR-3). */
const RING_KEEPING_CONTROLS = ["button", "select", "checkbox", "radio"] as const;

/** Index of the "}" that closes the block opened at `openIndex`, tracking nesting. */
function findBlockEnd(css: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < css.length; index += 1) {
    const char = css[index];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  throw new Error("Could not find the end of a block while scanning src/index.css");
}

/** Replaces CSS comments with spaces so selectors are read without prose, keeping indices stable. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (comment) => " ".repeat(comment.length));
}

function extractBaseLayer(css: string): string {
  const layerIndex = css.indexOf("@layer base");
  if (layerIndex === -1) {
    throw new Error("Could not find @layer base in src/index.css");
  }

  const openBrace = css.indexOf("{", layerIndex);
  if (openBrace === -1) {
    throw new Error("Could not find opening brace of @layer base in src/index.css");
  }

  return css.slice(openBrace + 1, findBlockEnd(css, openBrace));
}

/** Collapses whitespace so selectors can be compared against their written form. */
function normalizeSelector(selector: string): string {
  return selector
    .replace(/\s+/g, " ")
    .replace(/([([])\s+/g, "$1")
    .replace(/\s+([)\]])/g, "$1")
    .trim();
}

/**
 * Splits a selector list on the commas that separate selectors, ignoring commas
 * nested inside parentheses or brackets (e.g. `input:not([type])`).
 */
function splitSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;

  for (const char of selector) {
    if (quote !== null) {
      current += char;
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(" || char === "[") {
      depth += 1;
    } else if (char === ")" || char === "]") {
      depth -= 1;
    } else if (char === "," && depth === 0) {
      parts.push(normalizeSelector(current));
      current = "";
      continue;
    }
    current += char;
  }

  parts.push(normalizeSelector(current));

  return parts;
}

/**
 * Extracts only the rules that are DIRECT children of the given block: a rule
 * nested inside `@media` / `@supports` / another rule is skipped together with
 * its parent, because it would not apply unconditionally.
 */
function extractDirectChildRules(block: string): CssRule[] {
  const source = stripComments(block);
  const rules: CssRule[] = [];
  let preludeStart = 0;
  let index = 0;

  while (index < source.length) {
    const char = source[index];
    if (char === "{") {
      const prelude = source.slice(preludeStart, index).trim();
      const blockEnd = findBlockEnd(source, index);
      if (prelude.length > 0 && !prelude.startsWith("@")) {
        rules.push({
          selector: prelude,
          body: source.slice(index + 1, blockEnd).trim(),
          start: preludeStart,
        });
      }
      index = blockEnd + 1;
      preludeStart = index;
      continue;
    }
    if (char === "}") {
      // Unbalanced closing brace: start over so a stale prelude is not reused.
      index += 1;
      preludeStart = index;
      continue;
    }
    index += 1;
  }

  return rules;
}

const baseLayerRules = extractDirectChildRules(extractBaseLayer(cssContent));

const globalFocusVisibleRule = baseLayerRules.find((rule) => rule.selector === ":focus-visible");

const textFieldExceptionRule = baseLayerRules.find((rule) =>
  /(?:^|[;\s])outline\s*:\s*none\s*(?:;|$)/.test(rule.body),
);

/** Selector list of the exception rule, normalized and sorted for set comparison. */
function exceptionSelectors(): string[] {
  if (!textFieldExceptionRule) {
    throw new Error(
      "Could not find the text-field focus exception rule as a direct child of @layer base",
    );
  }
  return splitSelectorList(textFieldExceptionRule.selector).sort();
}

describe("Focus ring exception for free-text fields", () => {
  it("keeps the global :focus-visible ring rule as a direct child of @layer base", () => {
    expect(globalFocusVisibleRule).toBeDefined();
    expect(globalFocusVisibleRule?.body).toContain(
      "var(--focus-ring-width) solid var(--color-ring)",
    );
    expect(globalFocusVisibleRule?.body).toContain("outline-offset: var(--focus-ring-offset)");
  });

  it("declares a text-field exception with outline: none as a direct child of @layer base", () => {
    expect(textFieldExceptionRule).toBeDefined();
    expect(textFieldExceptionRule?.body).toMatch(/^outline:\s*none\s*;?$/);
  });

  it("places the exception rule after the global :focus-visible rule", () => {
    expect(globalFocusVisibleRule).toBeDefined();
    expect(textFieldExceptionRule).toBeDefined();
    expect(textFieldExceptionRule?.start ?? -1).toBeGreaterThan(
      globalFocusVisibleRule?.start ?? -1,
    );
  });

  it("lists exactly the expected text-field selectors, with no extras and none missing", () => {
    expect(exceptionSelectors()).toEqual([...EXPECTED_EXCEPTION_SELECTORS].sort());
  });

  it("never targets button, select, checkbox or radio controls", () => {
    for (const selector of exceptionSelectors()) {
      for (const control of RING_KEEPING_CONTROLS) {
        expect(
          new RegExp(`(?:^|[^a-z-])${control}(?:[^a-z-]|$)`).test(selector),
          `selector must not mention ${control}: ${selector}`,
        ).toBe(false);
      }
    }
  });

  it("does not weaken the ring token itself", () => {
    expect(cssContent).toContain("--color-ring: #0b57d0;");
  });
});
