import { expect, it } from "vitest";
import { durationLabel, startLabel } from "./timeline-values";

it("displays recorded starts in Tokyo without guessing missing or unzoned dates", () => {
  expect(startLabel("2026-12-29T23:00:00Z")).toBe("08:00");
  for (const v of [null, "", "bad", "2026-12-29", "2026-12-29T15:00:00"])
    expect(startLabel(v)).toBe("—");
});
it("does not treat missing time as zero or count a running clock", () => {
  expect(durationLabel(null)).toBe("—");
  expect(durationLabel(0)).toBe("0m");
  expect(durationLabel(65)).toBe("1m 5s");
  expect(durationLabel(1800)).toBe("30m");
});
