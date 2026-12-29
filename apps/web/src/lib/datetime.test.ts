import { describe, expect, it } from "vitest";
import { formatDateTime } from "./datetime";

describe("formatDateTime", () => {
  it("formats a timestamp string in the user's local time zone", () => {
    const local = new Date(2026, 11, 28, 23, 48, 15);
    expect(formatDateTime(local.toISOString())).toBe("2026/12/28 23:48");
  });

  it("pads each field, including a short year", () => {
    const local = new Date(2026, 1, 3, 4, 5);
    local.setFullYear(805);
    expect(formatDateTime(local)).toBe("0805/02/03 04:05");
  });

  it("drops seconds and milliseconds without rounding to the next minute", () => {
    expect(formatDateTime(new Date(2026, 11, 31, 23, 59, 59, 999))).toBe("2026/12/31 23:59");
  });

  it("returns the unknown label for an invalid string or Date", () => {
    expect(formatDateTime("not-a-date")).toBe("日時不明");
    expect(formatDateTime(new Date(Number.NaN))).toBe("日時不明");
  });
});
