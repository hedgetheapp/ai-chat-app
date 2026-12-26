import { expect, it } from "vitest";
import {
  isHexThemeColor,
  memberThemeColor,
  memberThemePaint,
  memberThemePaintFor,
  memberThemePalette,
} from "./member-theme-color";

it("uses the UTF-8 bytes, not UTF-16 code units", () => {
  expect(memberThemeColor("A")).toBe("blue"); // 65 % 5 = 0
  expect(memberThemeColor("B")).toBe("green"); // 66 % 5 = 1
  expect(memberThemeColor("あ")).toBe("green"); // e3 81 82 = 227+129+130 = 486; 486 % 5 = 1
  expect(memberThemeColor("")).toBe("blue"); // 0 % 5 = 0
});
it("preserves an explicitly valid display color; never writes a member", () => {
  expect(memberThemeColor("A", "rose")).toBe("rose");
  expect(memberThemeColor("B", "invalid")).toBe("green");
});
it("resolves every saved key to the existing DESIGN CSS tokens", () => {
  expect(memberThemePalette).toEqual(["blue", "green", "purple", "amber", "rose"]);
  for (const key of memberThemePalette) {
    expect(memberThemePaint(memberThemeColor("B", key))).toEqual({
      color: `var(--color-member-${key})`,
      backgroundColor: `var(--color-member-${key}-soft)`,
    });
  }
  for (const invalid of [null, undefined, "red", "#fff", {}])
    expect(memberThemeColor("B", invalid)).toBe("green");
});
it("paints valid #rrggbb hex directly with color-mix soft background and rejects invalid values", () => {
  expect(isHexThemeColor("#1a73e8")).toBe(true);
  expect(isHexThemeColor("#C5221F")).toBe(true);
  expect(memberThemePaintFor("#1a73e8", "B")).toEqual({
    color: "#1a73e8",
    backgroundColor: "color-mix(in srgb, #1a73e8 7%, white)",
  });
  expect(memberThemePaintFor("rose", "B")).toEqual({
    color: "var(--color-member-rose)",
    backgroundColor: "var(--color-member-rose-soft)",
  });
  for (const invalid of [null, undefined, "red", "#fff", "#12345g", "#123456; color: red", {}]) {
    expect(isHexThemeColor(invalid)).toBe(false);
    expect(memberThemePaintFor(invalid, "B")).toEqual({
      color: "var(--color-member-green)",
      backgroundColor: "var(--color-member-green-soft)",
    });
  }
});
