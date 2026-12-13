import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

function extractThemeTokenNames(css: string): string[] {
  const themeBlockMatch = css.match(/@theme(?:\s+static)?\s*\{([\s\S]*?)\}/);
  if (!themeBlockMatch?.[1]) {
    throw new Error("Could not find @theme block in src/index.css");
  }

  const tokens = new Set<string>();
  const tokenRegex = /(--[a-z0-9-]+)\s*:/g;
  for (const match of themeBlockMatch[1].matchAll(tokenRegex)) {
    const name = match[1];
    if (name) {
      tokens.add(name);
    }
  }
  return [...tokens];
}

describe("Compiled CSS emits all @theme custom properties", () => {
  it("outputs every token defined in src/index.css @theme even without utility candidates", async () => {
    const cssPath = resolve(import.meta.dirname, "../index.css");
    const cssContent = readFileSync(cssPath, "utf-8");
    const expectedTokens = extractThemeTokenNames(cssContent);

    expect(expectedTokens.length).toBeGreaterThan(0);

    const compiled = await compile(cssContent, {
      base: dirname(cssPath),
      loadStylesheet: async (id, base) => {
        if (id.startsWith("@fontsource/")) {
          return {
            path: id,
            base,
            content: "",
          };
        }

        if (id === "tailwindcss") {
          const tailwindCssPath = require.resolve("tailwindcss/index.css");
          return {
            path: tailwindCssPath,
            base: dirname(tailwindCssPath),
            content: readFileSync(tailwindCssPath, "utf-8"),
          };
        }

        if (id.startsWith(".")) {
          const resolvedPath = resolve(base, id);
          return {
            path: resolvedPath,
            base: dirname(resolvedPath),
            content: readFileSync(resolvedPath, "utf-8"),
          };
        }

        const resolvedPath = require.resolve(id);
        return {
          path: resolvedPath,
          base: dirname(resolvedPath),
          content: readFileSync(resolvedPath, "utf-8"),
        };
      },
    });

    const outputCss = compiled.build([]);
    const missingTokens = expectedTokens.filter(
      (token) => !new RegExp(`${token}\\s*:`).test(outputCss),
    );

    expect(missingTokens).toEqual([]);
  }, 30_000);
});
