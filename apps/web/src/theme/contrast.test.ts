import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// DESIGN-v2 §1: independent expected literals, not values derived from runtime CSS.
const DESIGN_COLORS = {
  "--color-background": "#ffffff",
  "--color-chrome": "#f6f8fc",
  "--color-surface": "#ffffff",
  "--color-surface-subtle": "#f0f4f9",
  "--color-border": "#e3e7ed",
  "--color-border-strong": "#dadce0",
  "--color-foreground": "#1f1f1f",
  "--color-muted-foreground": "#444746",
  "--color-subtle-foreground": "#5f6368",
  "--color-accent": "#0b57d0",
  "--color-accent-hover": "#0842a0",
  "--color-accent-active": "#062e6f",
  "--color-accent-foreground": "#ffffff",
  "--color-accent-soft": "#d3e3fd",
  "--color-accent-soft-fg": "#041e49",
  "--color-self-message-bg": "#f1f3f4",
  "--color-self-message-border": "#1f1f1f",
  "--color-ring": "#0b57d0",
  "--color-state-idle-foreground": "#444746",
  "--color-state-idle-background": "#f0f4f9",
  "--color-state-working-foreground": "#137333",
  "--color-state-working-background": "#e6f4ea",
  "--color-state-awaiting-foreground": "#b06000",
  "--color-state-awaiting-background": "#fef7e0",
  "--color-state-awaiting-border": "#fcd34d",
  "--color-state-failed-foreground": "#c5221f",
  "--color-state-failed-background": "#fce8e6",
  "--color-state-complete-foreground": "#137333",
  "--color-state-complete-background": "#e6f4ea",
  "--color-destructive-foreground": "#c5221f",
  "--color-destructive-background": "#ffffff",
  "--color-destructive-border": "#f28b82",
  "--color-destructive-hover": "#fce8e6",
  "--color-destructive-active": "#fad2cf",
  "--color-presence-connected": "#1e8e3e",
  "--color-presence-stale": "#b06000",
  "--color-presence-unavailable": "#5f6368",
  "--color-member-blue": "#1967d2",
  "--color-member-blue-soft": "#e8f0fe",
  "--color-member-green": "#137333",
  "--color-member-green-soft": "#e6f4ea",
  "--color-member-purple": "#7627bb",
  "--color-member-purple-soft": "#f3e8fd",
  "--color-member-amber": "#b06000",
  "--color-member-amber-soft": "#fef7e0",
  "--color-member-rose": "#c5221f",
  "--color-member-rose-soft": "#fce8e6",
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
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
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

describe("DESIGN-v2: canonical colors, semantic roles and contrast", () => {
  const cssPath = resolve(import.meta.dirname, "../index.css");
  const css = readFileSync(cssPath, "utf-8");
  const cssTokens = parseCssCustomProperties(css.replace(/\/\*[\s\S]*?\*\//g, ""));

  it("defines all DESIGN-v2 §1 color literals in index.css", () => {
    for (const [name, value] of Object.entries(DESIGN_COLORS)) {
      expect(cssTokens.get(name), name).toBe(value);
    }
  });

  it("keeps undetermined approval ownership colors absent", () => {
    for (const name of [
      "--color-approval-mine-foreground",
      "--color-approval-mine-background",
      "--color-approval-theirs-foreground",
      "--color-approval-theirs-background",
    ]) {
      expect(cssTokens.has(name), name).toBe(false);
    }
  });

  it("keeps role aliases separate from decorative strokes", () => {
    const aliases = {
      "--color-primary": "--color-accent",
      "--color-primary-foreground": "--color-accent-foreground",
      "--color-secondary": "--color-surface-subtle",
      "--color-secondary-foreground": "--color-foreground",
      "--color-muted": "--color-surface-subtle",
      "--color-card": "--color-surface",
      "--color-card-foreground": "--color-foreground",
      "--color-popover": "--color-surface",
      "--color-popover-foreground": "--color-foreground",
      "--color-input": "--color-border-strong",
      "--color-input-surface": "--color-surface",
      "--color-state-awaiting-label": "--color-foreground",
      "--color-member-amber-label": "--color-foreground",
    };
    for (const [name, target] of Object.entries(aliases)) {
      expect(cssTokens.get(name), name).toBe(`var(${target})`);
    }
  });

  function ratio(fg: ColorToken, bg: ColorToken): number {
    return contrastRatio(DESIGN_COLORS[fg], DESIGN_COLORS[bg]);
  }

  // Threshold is applied to the unrounded value. See §2.1 for amber substitutions below.
  const textPairs: ReadonlyArray<readonly [ColorToken, ColorToken]> = [
    ["--color-foreground", "--color-background"],
    ["--color-foreground", "--color-surface"],
    ["--color-muted-foreground", "--color-background"],
    ["--color-muted-foreground", "--color-surface"],
    ["--color-accent", "--color-background"],
    ["--color-accent", "--color-surface"],
    ["--color-subtle-foreground", "--color-background"],
    ["--color-subtle-foreground", "--color-surface"],
    ["--color-foreground", "--color-chrome"],
    ["--color-muted-foreground", "--color-chrome"],
    ["--color-subtle-foreground", "--color-chrome"],
    ["--color-foreground", "--color-surface-subtle"],
    ["--color-muted-foreground", "--color-surface-subtle"],
    ["--color-subtle-foreground", "--color-surface-subtle"],
    ["--color-foreground", "--color-self-message-bg"],
    ["--color-muted-foreground", "--color-self-message-bg"],
    ["--color-subtle-foreground", "--color-self-message-bg"],
    ["--color-accent-foreground", "--color-accent"],
    ["--color-accent-foreground", "--color-accent-hover"],
    ["--color-accent-foreground", "--color-accent-active"],
    ["--color-accent-soft-fg", "--color-accent-soft"],
    ["--color-state-idle-foreground", "--color-state-idle-background"],
    ["--color-state-working-foreground", "--color-state-working-background"],
    ["--color-state-failed-foreground", "--color-state-failed-background"],
    ["--color-state-complete-foreground", "--color-state-complete-background"],
    ["--color-foreground", "--color-state-awaiting-background"],
    ["--color-state-failed-foreground", "--color-background"],
    ["--color-state-failed-foreground", "--color-surface"],
    ["--color-member-blue", "--color-member-blue-soft"],
    ["--color-member-blue", "--color-surface"],
    ["--color-member-green", "--color-member-green-soft"],
    ["--color-member-green", "--color-surface"],
    ["--color-member-purple", "--color-member-purple-soft"],
    ["--color-member-purple", "--color-surface"],
    ["--color-member-rose", "--color-member-rose-soft"],
    ["--color-member-rose", "--color-surface"],
    ["--color-foreground", "--color-member-amber-soft"],
    ["--color-member-amber", "--color-surface"],
    ["--color-destructive-foreground", "--color-destructive-background"],
    ["--color-destructive-foreground", "--color-destructive-hover"],
    ["--color-foreground", "--color-destructive-active"],
    ["--color-presence-stale", "--color-surface"],
    ["--color-presence-unavailable", "--color-surface"],
  ];
  it.each(textPairs)("AA for normal text: %s against %s", (fg, bg) => {
    expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps awaiting label AA on its tint and canonical amber AA on white", () => {
    // Verify the actual alias target and color literals from CSS, not an excluded text pair.
    const labelAlias = cssTokens.get("--color-state-awaiting-label");
    const label = cssTokens.get("--color-foreground");
    const awaitingBackground = cssTokens.get("--color-state-awaiting-background");
    const amber = cssTokens.get("--color-state-awaiting-foreground");
    const white = cssTokens.get("--color-background");
    const surface = cssTokens.get("--color-surface");
    expect(labelAlias).toBe("var(--color-foreground)");
    expect(amber).toBe("#b06000");
    expect(white).toBe("#ffffff");
    expect(surface).toBe("#ffffff");
    if (!label || !awaitingBackground || !amber || !white || !surface) {
      throw new Error("Missing awaiting contrast tokens");
    }
    expect(contrastRatio(label, awaitingBackground)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(label, surface)).toBeGreaterThanOrEqual(4.5);
    // Amber is for marks, lines, decorative uses and text on white, not text on its tint.
    expect(contrastRatio(amber, white)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(amber, surface)).toBeGreaterThanOrEqual(4.5);
  });

  it("uses the awaiting label for actual text references in both common components", () => {
    const banner = readFileSync(
      resolve(import.meta.dirname, "../components/anomaly/status-banner.tsx"),
      "utf-8",
    );
    const badge = readFileSync(
      resolve(import.meta.dirname, "../components/ui/state-badge.tsx"),
      "utf-8",
    );
    // Inspect the awaiting branch and its actual consumer, not a comment or token's presence.
    expect(banner).toMatch(/awaiting:\s*"text-state-awaiting-label"/);
    expect(banner).not.toMatch(/awaiting:\s*"text-state-awaiting-foreground"/);
    expect(banner).toMatch(/TITLE_TONE_CLASSES\[titleTone\]/);
    const awaitingStyle = badge.match(/awaiting:\s*\{([^}]*)\}/)?.[1];
    expect(awaitingStyle).toMatch(/\bcolor:\s*"var\(--color-state-awaiting-label\)"/);
    expect(awaitingStyle).toMatch(
      /\bbackgroundColor:\s*"var\(--color-state-awaiting-background\)"/,
    );
    expect(badge).toContain("const tokenStyle = STATE_STYLES[state]");
    expect(badge).toContain("color: tokenStyle.color");
  });

  it("keeps member amber on its tint measured, not approved as text", () => {
    // The independent member-color contract is unchanged by the awaiting-status repair.
    const bg = "--color-member-amber-soft";
    expect(ratio("--color-member-amber", bg)).toBeCloseTo(4.33594, 4);
    expect(ratio("--color-member-amber", bg)).toBeLessThan(4.5);
    expect(ratio("--color-foreground", bg)).toBeGreaterThanOrEqual(4.5);
  });

  it("measures decorative borders without calling them 3:1 component boundaries", () => {
    const strong = ratio("--color-border-strong", "--color-surface");
    const divider = ratio("--color-border", "--color-surface");
    expect(strong).toBeGreaterThan(divider);
    expect(strong).toBeCloseTo(1.37302, 4);
    expect(divider).toBeCloseTo(1.24118, 4);
    expect(strong).toBeLessThan(3);
    expect(ratio("--color-ring", "--color-surface")).toBeGreaterThanOrEqual(3);
  });
});
