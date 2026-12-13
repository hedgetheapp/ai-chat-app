import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * DESIGN.md §1 の正本カラー定義（hex 固定値）。
 */
const DESIGN_COLORS = {
  "--color-background": "#f1f5f9",
  "--color-surface": "#ffffff",
  "--color-border": "#e2e8f0",
  "--color-border-strong": "#cbd5e1",
  "--color-foreground": "#0f172a",
  "--color-muted-foreground": "#475569",
  "--color-accent": "#4338ca",
  "--color-accent-hover": "#3730a3",
  "--color-accent-foreground": "#ffffff",
  "--color-ring": "#4338ca",
  "--color-state-idle-foreground": "#334155",
  "--color-state-idle-background": "#f1f5f9",
  "--color-state-working-foreground": "#3730a3",
  "--color-state-working-background": "#eef2ff",
  "--color-state-awaiting-foreground": "#92400e",
  "--color-state-awaiting-background": "#fffbeb",
  "--color-state-failed-foreground": "#991b1b",
  "--color-state-failed-background": "#fef2f2",
  "--color-state-complete-foreground": "#065f46",
  "--color-state-complete-background": "#ecfdf5",
  "--color-presence-connected": "#059669",
  "--color-presence-stale": "#b45309",
  "--color-presence-unavailable": "#475569",
} as const;

type ColorToken = keyof typeof DESIGN_COLORS;

function parseHexToRgb(hex: string): [number, number, number] {
  const normalized = hex.replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  const r = Number.parseInt(normalized.slice(0, 2), 16);
  const g = Number.parseInt(normalized.slice(2, 4), 16);
  const b = Number.parseInt(normalized.slice(4, 6), 16);
  return [r, g, b];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexToRgb(hex).map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseCssCustomProperties(css: string): Map<string, string> {
  const map = new Map<string, string>();
  const regex = /(--[a-z0-9-]+)\s*:\s*([^;]+);/g;
  for (const match of css.matchAll(regex)) {
    const name = match[1];
    const value = match[2];
    if (name !== undefined && value !== undefined) {
      map.set(name, value.trim().toLowerCase());
    }
  }
  return map;
}

describe("DESIGN.md §1 color tokens and WCAG contrast", () => {
  const cssPath = resolve(import.meta.dirname, "../index.css");
  const cssContent = readFileSync(cssPath, "utf-8");
  const cssTokens = parseCssCustomProperties(cssContent);

  it("matches every DESIGN.md §1 hex token in src/index.css", () => {
    for (const [token, expectedHex] of Object.entries(DESIGN_COLORS)) {
      expect(cssTokens.get(token), `Token ${token} in index.css`).toBe(expectedHex.toLowerCase());
    }
  });

  it("does not define undetermined DESIGN.md §1 tokens", () => {
    const undetermined = [
      "--color-approval-mine-foreground",
      "--color-approval-mine-background",
      "--color-approval-theirs-foreground",
      "--color-approval-theirs-background",
      "--color-destructive-foreground",
      "--color-destructive-background",
    ];
    for (const token of undetermined) {
      expect(cssTokens.has(token), `Undetermined token ${token} must not be defined`).toBe(false);
    }
  });

  const textPairs: ReadonlyArray<readonly [string, ColorToken, ColorToken]> = [
    ["foreground on background", "--color-foreground", "--color-background"],
    ["foreground on surface", "--color-foreground", "--color-surface"],
    ["muted-foreground on background", "--color-muted-foreground", "--color-background"],
    ["muted-foreground on surface", "--color-muted-foreground", "--color-surface"],
    ["accent on background", "--color-accent", "--color-background"],
    ["accent on surface", "--color-accent", "--color-surface"],
    ["accent-foreground on accent", "--color-accent-foreground", "--color-accent"],
    ["accent-foreground on accent-hover", "--color-accent-foreground", "--color-accent-hover"],
    ["state-idle badge", "--color-state-idle-foreground", "--color-state-idle-background"],
    ["state-working badge", "--color-state-working-foreground", "--color-state-working-background"],
    [
      "state-awaiting badge",
      "--color-state-awaiting-foreground",
      "--color-state-awaiting-background",
    ],
    ["state-failed badge", "--color-state-failed-foreground", "--color-state-failed-background"],
    [
      "state-complete badge",
      "--color-state-complete-foreground",
      "--color-state-complete-background",
    ],
    [
      "presence failure label on background",
      "--color-state-failed-foreground",
      "--color-background",
    ],
    ["presence failure label on surface", "--color-state-failed-foreground", "--color-surface"],
  ];

  it.each(textPairs)("meets WCAG AA normal text contrast (>= 4.5:1) for %s", (_label, fg, bg) => {
    const ratio = contrastRatio(DESIGN_COLORS[fg], DESIGN_COLORS[bg]);
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });

  it("measures non-text border-strong vs surface and distinguishes it from decorative border", () => {
    const borderStrongRatio = contrastRatio(
      DESIGN_COLORS["--color-border-strong"],
      DESIGN_COLORS["--color-surface"],
    );
    const decorativeBorderRatio = contrastRatio(
      DESIGN_COLORS["--color-border"],
      DESIGN_COLORS["--color-surface"],
    );

    // DESIGN.md §1 の正本値（#cbd5e1 on #ffffff）は実測約 1.49:1 であり、
    // WCAG 2.2 AA 非テキスト 3:1 には届かない（設計判断 §9 に従い装飾専用 --color-border 約 1.24:1 と区別して記録）。
    expect(borderStrongRatio).toBeGreaterThan(decorativeBorderRatio);
    expect(borderStrongRatio).toBeCloseTo(1.49, 1);
    expect(decorativeBorderRatio).toBeCloseTo(1.24, 1);
  });
});
