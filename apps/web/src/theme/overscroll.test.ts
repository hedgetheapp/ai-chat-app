import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const cssPath = resolve(import.meta.dirname, "../index.css");
const cssContent = readFileSync(cssPath, "utf-8");
const viewPath = resolve(import.meta.dirname, "../conversation/conversation-view.tsx");
const viewContent = readFileSync(viewPath, "utf-8");

interface CssRule {
  selector: string;
  body: string;
  /** Offset of the rule's selector inside the @layer base block. */
  start: number;
}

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

/**
 * The rule body with every nested `{ ... }` block removed, so only the
 * declarations written at the body's own level remain. A declaration nested in
 * `@media` / `@supports` / a nested rule does not apply unconditionally and
 * therefore must not be counted as if it did.
 *
 * A removed block leaves a `;` behind, so a declaration written immediately
 * after a nested block is still recognized as a top-level declaration, and the
 * block's prelude is dropped with it so it cannot be glued onto that
 * declaration's value.
 */
function topLevelDeclarations(body: string): string {
  let result = "";
  let depth = 0;
  let quote: string | null = null;
  /** Length of `result` at the start of the current top-level statement. */
  let statementStart = 0;
  let index = 0;

  while (index < body.length) {
    const char = body[index] ?? "";
    if (quote !== null) {
      if (char === "\\") {
        if (depth === 0) {
          result += body.slice(index, index + 2);
        }
        index += 2;
        continue;
      }
      if (char === quote) {
        quote = null;
      }
      if (depth === 0) {
        result += char;
      }
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      if (depth === 0) {
        result += char;
      }
      index += 1;
      continue;
    }
    if (char === "{") {
      if (depth === 0) {
        // The prelude (`@media print`, `&:hover`, ...) belongs to the nested
        // block, so it is dropped together with it.
        result = result.slice(0, statementStart);
      }
      depth += 1;
      index += 1;
      continue;
    }
    if (char === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0) {
          // Leave a separator where the nested block was, so a declaration
          // written right after the block is still a top-level declaration.
          result += ";";
          statementStart = result.length;
        }
      }
      index += 1;
      continue;
    }
    if (depth === 0) {
      result += char;
      if (char === ";") {
        statementStart = result.length;
      }
    }
    index += 1;
  }

  return result;
}

/** Every value declared by `overscroll-behavior` (longhands excluded) at a rule body's own level. */
function overscrollBehaviorValues(body: string): string[] {
  return Array.from(
    topLevelDeclarations(body).matchAll(/(?:^|[;\s])overscroll-behavior\s*:\s*([^;]+)/g),
    (match) => (match[1] ?? "").trim(),
  );
}

const baseLayerRules = extractDirectChildRules(extractBaseLayer(cssContent));

/** Rules inside @layer base whose selector list covers BOTH html and body. */
const rootOverscrollRules = baseLayerRules.filter((rule) => {
  const selectors = splitSelectorList(rule.selector);
  return selectors.includes("html") && selectors.includes("body");
});

/** Extracts the balanced `{ ... }` expression that starts at `openIndex`. */
function extractBracedExpression(source: string, openIndex: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (quote !== null) {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIndex + 1, index);
      }
    }
  }
  throw new Error("Could not find the end of a JSX expression in conversation-view.tsx");
}

/** String literals written inside a JSX attribute expression, in source order. */
function stringLiterals(expression: string): string[] {
  const literals: string[] = [];
  const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'/g;
  for (const match of expression.matchAll(pattern)) {
    literals.push(match[1] ?? match[2] ?? "");
  }
  return literals;
}

/**
 * If a JS/TS comment starts at `index`, the index just past it; otherwise -1.
 * Used by the JSX scans below so commented-out code inside a start tag can never
 * be read as an attribute, a class string or tag structure.
 */
function commentEnd(source: string, index: number): number {
  if (source.startsWith("/*", index)) {
    const end = source.indexOf("*/", index + 2);
    return end === -1 ? source.length : end + 2;
  }
  if (source.startsWith("//", index)) {
    const end = source.indexOf("\n", index + 2);
    return end === -1 ? source.length : end;
  }
  return -1;
}

/**
 * `source` with every comment between `from` and `to` replaced by spaces, so
 * indices stay stable. Quoted strings and the literal text of template literals
 * are copied through, so a `//` or `/*` inside a string is never mistaken for a
 * comment. A `${ ... }` expression inside a template literal is code again, so
 * a comment written there IS masked like any other comment, while the literal
 * text around it stays opaque.
 */
function maskComments(source: string, from: number, to: number): string {
  let masked = "";
  /**
   * What the scanner is currently reading: `code`, or the literal text of a
   * template literal. A `${ ... }` expression pushes a `code` frame whose
   * `braceDepth` counts its own braces, so the `}` that closes the expression is
   * recognized and the scanner returns to the template's literal text.
   */
  const frames: { kind: "code" | "template"; braceDepth: number }[] = [
    { kind: "code", braceDepth: 0 },
  ];
  let index = from;

  while (index < to) {
    const frame = frames[frames.length - 1] ?? { kind: "code", braceDepth: 0 };
    const char = source[index] ?? "";

    if (frame.kind === "template") {
      if (char === "\\") {
        masked += source.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (char === "`") {
        frames.pop();
        masked += char;
        index += 1;
        continue;
      }
      if (char === "$" && source[index + 1] === "{") {
        frames.push({ kind: "code", braceDepth: 0 });
        masked += "${";
        index += 2;
        continue;
      }
      masked += char;
      index += 1;
      continue;
    }

    if (char === "\\") {
      masked += source.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (char === '"' || char === "'") {
      // Copy the whole quoted string through: `//` or `/*` inside it is text.
      masked += char;
      index += 1;
      while (index < to) {
        const inner = source[index] ?? "";
        if (inner === "\\") {
          masked += source.slice(index, index + 2);
          index += 2;
          continue;
        }
        masked += inner;
        index += 1;
        if (inner === char) {
          break;
        }
      }
      continue;
    }
    if (char === "`") {
      frames.push({ kind: "template", braceDepth: 0 });
      masked += char;
      index += 1;
      continue;
    }
    if (char === "{") {
      frame.braceDepth += 1;
      masked += char;
      index += 1;
      continue;
    }
    if (char === "}") {
      if (frame.braceDepth > 0) {
        frame.braceDepth -= 1;
      } else if (frames.length > 1) {
        // Closes a `${ ... }` expression: back to the template's literal text.
        frames.pop();
      }
      masked += char;
      index += 1;
      continue;
    }
    const end = commentEnd(source, index);
    if (end !== -1) {
      const stop = Math.min(end, to);
      masked += " ".repeat(stop - index);
      index = stop;
      continue;
    }
    masked += char;
    index += 1;
  }

  return masked;
}

/**
 * The whole view with every comment blanked out, indices preserved. Everything
 * that looks for the message-list marker, its start tag and its `className` runs
 * on this content, so code that only exists inside a comment is never read as if
 * it were real markup.
 */
const maskedViewContent = maskComments(viewContent, 0, viewContent.length);

/**
 * Index of the `>` that closes the JSX start tag containing `from`, skipping the
 * `>` characters that appear inside `{ ... }` expressions, template literals,
 * quoted strings and comments belonging to the tag.
 */
function findStartTagEnd(source: string, from: number): number {
  let index = from;
  let depth = 0;
  let quote: string | null = null;

  while (index < source.length) {
    const char = source[index] ?? "";
    if (quote !== null) {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === quote) {
        quote = null;
      }
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      index += 1;
      continue;
    }
    const commentStop = commentEnd(source, index);
    if (commentStop !== -1) {
      index = commentStop;
      continue;
    }
    if (char === "{") {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === "}") {
      if (depth === 0) {
        throw new Error(
          "Unbalanced JSX expression while looking for the end of the message-list start tag",
        );
      }
      depth -= 1;
      index += 1;
      continue;
    }
    if (depth === 0 && char === ">") {
      return index;
    }
    index += 1;
  }

  throw new Error("Could not find the end of the message-list start tag in conversation-view.tsx");
}

/**
 * The class string of the `message-list-<conversationId>` element only: the
 * literal attached to that element's own `className`, identified by the
 * classes that are pinned there (`overflow-y-auto` and `[overflow-x:clip]`).
 *
 * The `className` is looked up strictly inside the start tag that carries the
 * `data-testid` marker, so a class string on a descendant element can never be
 * mistaken for the list's own. Every lookup runs on comment-masked content, so a
 * marker, a `className` or a class string that only exists inside a comment
 * counts as missing.
 */
function messageListClassStrings(): string[] {
  const marker = "data-testid={`message-list-";
  // Searched for in comment-masked content: a `data-testid` that was commented
  // out is blank, so the real element's marker is the one that gets selected.
  const markerIndex = maskedViewContent.indexOf(marker);
  if (markerIndex === -1) {
    throw new Error("Could not find the message-list element in conversation-view.tsx");
  }

  const tagEnd = findStartTagEnd(maskedViewContent, markerIndex);
  const tag = maskedViewContent.slice(markerIndex, tagEnd);

  const classIndex = tag.indexOf("className=");
  if (classIndex === -1) {
    throw new Error(
      "Could not find the message-list element's own className inside its start tag in conversation-view.tsx",
    );
  }

  const openBrace = tag.indexOf("{", classIndex);
  if (openBrace === -1) {
    throw new Error("Could not find the message-list element's className expression");
  }

  return stringLiterals(extractBracedExpression(tag, openBrace)).filter(
    (literal) => literal.includes("overflow-y-auto") && literal.includes("[overflow-x:clip]"),
  );
}

function messageListClassString(): string {
  const candidates = messageListClassStrings();
  const [only] = candidates;
  if (candidates.length !== 1 || only === undefined) {
    throw new Error(
      `Expected exactly one message-list class string, found ${candidates.length} in conversation-view.tsx`,
    );
  }
  return only;
}

describe("Overscroll chaining (root scroller and message list)", () => {
  it("stops the browser overscroll effect on the root scroller in @layer base", () => {
    expect(rootOverscrollRules.length).toBeGreaterThan(0);

    const noneRules = rootOverscrollRules.filter((rule) => {
      const values = overscrollBehaviorValues(rule.body);
      return values.length > 0 && values.every((value) => value === "none");
    });

    expect(noneRules.length).toBeGreaterThan(0);
  });

  it("declares overscroll-behavior: none for html and body together, never contain or auto", () => {
    const values = rootOverscrollRules.flatMap((rule) => overscrollBehaviorValues(rule.body));

    expect(values).toContain("none");
    expect(values).not.toContain("contain");
    expect(values).not.toContain("auto");
  });

  it("keeps overscroll-contain on the message list's own class string", () => {
    const classString = messageListClassString();

    expect(classString).toContain("overflow-y-auto");
    expect(classString).toContain("[overflow-x:clip]");
    expect(classString.split(/\s+/)).toContain("overscroll-contain");
  });

  it("does not switch the message list itself to overscroll-none", () => {
    const classString = messageListClassString();

    expect(classString).not.toContain("overscroll-none");
    expect(classString.split(/\s+/)).not.toContain("overscroll-none");
  });
});
