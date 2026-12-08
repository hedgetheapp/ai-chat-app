import { describe, expect, it } from "vitest";
import {
  addCalendarDays,
  formatAbsoluteDateWithWeekday,
  formatActualDuration,
  formatContextualDateTime,
  formatCumulativeActiveDuration,
  formatEstimatedDuration,
  formatFullDateTime,
  formatIsoDuration,
  formatOngoingElapsed,
  formatOngoingElapsedBetween,
  formatRelativeElapsed,
  formatRelativeElapsedBetween,
  formatStandardDateTime,
  formatTimeWithSeconds,
  parseUtcIsoString,
  resolveTokyoDate,
  resolveTokyoTomorrow,
  ScheduledDateSchema,
  toUtcIsoString,
  UtcIsoStringSchema,
} from "./index.js";

describe("time utilities and P8 formatters", () => {
  describe("Asia/Tokyo calendar date and UTC ISO 8601", () => {
    it("resolves Asia/Tokyo calendar date across the exact 00:00 JST boundary", () => {
      // 2026-12-07 23:59:59.999 JST
      expect(resolveTokyoDate("2026-12-07T14:59:59.999Z")).toBe("2026-12-07");
      // 2026-12-08 00:00:00.000 JST
      expect(resolveTokyoDate("2026-12-07T15:00:00.000Z")).toBe("2026-12-08");
      // Year rollover in JST
      expect(resolveTokyoDate("2026-12-31T14:59:59.000Z")).toBe("2026-12-31");
      expect(resolveTokyoDate("2026-12-31T15:00:00.000Z")).toBe("2027-01-01");
      // Leap year boundary
      expect(resolveTokyoDate("2024-02-28T15:00:00.000Z")).toBe("2024-02-29");
      expect(resolveTokyoTomorrow("2024-02-28T15:00:00.000Z")).toBe("2024-03-01");
      expect(resolveTokyoTomorrow("2026-12-31T14:00:00.000Z")).toBe("2027-01-01");
    });

    it("adds calendar days accurately without timezone drift", () => {
      expect(addCalendarDays("2026-12-08", 1)).toBe("2026-12-09");
      expect(addCalendarDays("2026-12-31", 1)).toBe("2027-01-01");
      expect(addCalendarDays("2026-01-01", -1)).toBe("2025-12-31");
      expect(addCalendarDays("2024-02-28", 1)).toBe("2024-02-29");
      expect(addCalendarDays("2025-02-28", 1)).toBe("2025-03-01");
    });

    it("converts and validates UTC ISO 8601 and YYYY-MM-DD", () => {
      const iso = toUtcIsoString(Date.UTC(2026, 11, 8, 5, 32, 5, 123));
      expect(iso).toBe("2026-12-08T05:32:05.123Z");
      expect(UtcIsoStringSchema.parse(iso)).toBe(iso);
      expect(parseUtcIsoString(iso).getTime()).toBe(Date.UTC(2026, 11, 8, 5, 32, 5, 123));

      // Offset string converted to UTC Z
      expect(toUtcIsoString("2026-12-08T14:32:05.000+09:00")).toBe("2026-12-08T05:32:05.000Z");

      // Invalid formats and impossible dates rejected
      expect(UtcIsoStringSchema.safeParse("2026-12-08T05:32:05Z").success).toBe(false);
      expect(UtcIsoStringSchema.safeParse("2026-12-08T14:32:05.000+09:00").success).toBe(false);
      expect(UtcIsoStringSchema.safeParse("2026-02-29T00:00:00.000Z").success).toBe(false);
      expect(ScheduledDateSchema.safeParse("2026-02-29").success).toBe(false);
      expect(ScheduledDateSchema.safeParse("2024-02-29").success).toBe(true);
      expect(ScheduledDateSchema.safeParse("2026-13-01").success).toBe(false);
      expect(() => toUtcIsoString(Number.NaN)).toThrow(RangeError);
    });
    it("requires a date-only string or a full date-time with an explicit offset", () => {
      expect(resolveTokyoDate("2026-12-07T18:00:00Z")).toBe("2026-12-08");
      expect(resolveTokyoDate("2026-12-07T18:00:00+09:00")).toBe("2026-12-07");
      expect(resolveTokyoDate("2026-12-08")).toBe("2026-12-08");
      expect(toUtcIsoString("2026-12-08")).toBe("2026-12-08T00:00:00.000Z");
      expect(toUtcIsoString("2026-12-07T18:00:00.1234-05:00")).toBe("2026-12-07T23:00:00.123Z");

      for (const input of [
        "2026-12-07T18:00:00",
        "2026-12-07 18:00:00Z",
        "2026-12-07T18:00Z",
        "2026-12-07T18:00:00+0900",
        "2026-12-07T18:00:00+24:00",
        "2026-12-08\n",
        "2026-02-29",
        "2026-02-29T18:00:00Z",
      ]) {
        expect(() => resolveTokyoDate(input)).toThrow(RangeError);
      }
    });
  });

  describe("P8 point-in-time formatters (5 formats)", () => {
    const nowJst = "2026-12-08T14:32:05.000+09:00"; // 2026-12-08T05:32:05.000Z

    it("(1) formats full date-time with seconds", () => {
      expect(formatFullDateTime(nowJst, "Asia/Tokyo")).toBe("2026年12月8日 14:32:05");
      // Midnight must be 00:00:00, never 24:00:00
      expect(formatFullDateTime("2026-12-07T15:00:00.000Z", "Asia/Tokyo")).toBe(
        "2026年12月8日 00:00:00",
      );
      // Respects caller timezone
      expect(formatFullDateTime("2026-12-08T05:32:05.000Z", "UTC")).toBe("2026年12月8日 05:32:05");
    });

    it("(2) formats time with seconds (same-day / same-year / cross-year)", () => {
      expect(formatTimeWithSeconds("2026-12-08T14:32:18.000+09:00", nowJst, "Asia/Tokyo")).toBe(
        "14:32:18",
      );
      expect(formatTimeWithSeconds("2026-12-09T00:05:10.000+09:00", nowJst, "Asia/Tokyo")).toBe(
        "12月9日 00:05:10",
      );
      expect(formatTimeWithSeconds("2027-01-01T00:05:10.000+09:00", nowJst, "Asia/Tokyo")).toBe(
        "2027年1月1日 00:05:10",
      );
    });

    it("(3) formats standard date-time (YYYY年M月D日 HH:mm)", () => {
      expect(formatStandardDateTime(nowJst, "Asia/Tokyo")).toBe("2026年12月8日 14:32");
      expect(formatStandardDateTime("2026-01-03T00:04:59.000Z", "UTC")).toBe("2026年1月3日 00:04");
    });

    it("(4) formats contextual date-time (same-day / same-year / cross-year)", () => {
      expect(formatContextualDateTime("2026-12-08T14:32:00.000+09:00", nowJst, "Asia/Tokyo")).toBe(
        "14:32",
      );
      expect(formatContextualDateTime("2026-12-07T14:32:00.000+09:00", nowJst, "Asia/Tokyo")).toBe(
        "12月7日 14:32",
      );
      expect(formatContextualDateTime("2025-12-31T23:55:00.000+09:00", nowJst, "Asia/Tokyo")).toBe(
        "2025年12月31日 23:55",
      );
      // Timezone-specific same-day boundary: 2026-12-08 02:00 JST vs 2026-12-08 14:00 JST
      // In UTC those are 2026-12-07 17:00 vs 2026-12-08 05:00 (different days!)
      expect(
        formatContextualDateTime("2026-12-07T17:00:00.000Z", "2026-12-08T05:00:00.000Z", "UTC"),
      ).toBe("12月7日 17:00");
      expect(
        formatContextualDateTime(
          "2026-12-07T17:00:00.000Z",
          "2026-12-08T05:00:00.000Z",
          "Asia/Tokyo",
        ),
      ).toBe("02:00");
    });

    it("(5) formats absolute scheduled date with Japanese weekday", () => {
      expect(formatAbsoluteDateWithWeekday("2026-12-06")).toBe("2026年12月6日（日）");
      expect(formatAbsoluteDateWithWeekday("2026-12-07")).toBe("2026年12月7日（月）");
      expect(formatAbsoluteDateWithWeekday("2026-12-08")).toBe("2026年12月8日（火）");
      expect(formatAbsoluteDateWithWeekday("2026-12-09")).toBe("2026年12月9日（水）");
      expect(formatAbsoluteDateWithWeekday("2026-12-10")).toBe("2026年12月10日（木）");
      expect(formatAbsoluteDateWithWeekday("2026-12-11")).toBe("2026年12月11日（金）");
      expect(formatAbsoluteDateWithWeekday("2026-12-12")).toBe("2026年12月12日（土）");
    });
  });

  describe("P8 duration and elapsed formatters (5 formats + ISO duration)", () => {
    it("(1) formats relative elapsed time with floor and negative clamping", () => {
      expect(formatRelativeElapsed(-5)).toBe("0秒前");
      expect(formatRelativeElapsed(0)).toBe("0秒前");
      expect(formatRelativeElapsed(45.9)).toBe("45秒前");
      expect(formatRelativeElapsed(59)).toBe("59秒前");
      expect(formatRelativeElapsed(60)).toBe("1分前");
      expect(formatRelativeElapsed(150)).toBe("2分前");
      expect(formatRelativeElapsed(3599)).toBe("59分前");
      expect(formatRelativeElapsed(3600)).toBe("1時間前");
      expect(formatRelativeElapsed(86399)).toBe("23時間前");
      expect(formatRelativeElapsed(86400)).toBe("1日前");
      expect(formatRelativeElapsed(259200)).toBe("3日前");

      expect(
        formatRelativeElapsedBetween("2026-12-08T05:30:00.000Z", "2026-12-08T05:32:30.000Z"),
      ).toBe("2分前");
      // Clock skew (from slightly after now) clamps to 0秒前
      expect(
        formatRelativeElapsedBetween("2026-12-08T05:30:05.000Z", "2026-12-08T05:30:00.000Z"),
      ).toBe("0秒前");
    });

    it("(2) formats ongoing elapsed / outbox dwell time with floor and negative clamping", () => {
      expect(formatOngoingElapsed(-2)).toBe("0秒");
      expect(formatOngoingElapsed(0)).toBe("0秒");
      expect(formatOngoingElapsed(45)).toBe("45秒");
      expect(formatOngoingElapsed(59)).toBe("59秒");
      expect(formatOngoingElapsed(60)).toBe("1分");
      expect(formatOngoingElapsed(125)).toBe("2分");
      expect(formatOngoingElapsed(3599)).toBe("59分");
      expect(formatOngoingElapsed(3600)).toBe("1時間");
      expect(formatOngoingElapsed(5100)).toBe("1時間25分");
      expect(formatOngoingElapsed(86399)).toBe("23時間59分");
      expect(formatOngoingElapsed(86400)).toBe("1日");
      expect(formatOngoingElapsed(93600)).toBe("1日2時間");

      expect(
        formatOngoingElapsedBetween("2026-12-08T05:30:00.000Z", "2026-12-08T05:34:15.000Z"),
      ).toBe("4分");
    });

    it("(3) formats confirmed actual duration and rejects negative stored values", () => {
      expect(formatActualDuration(0)).toBe("0秒");
      expect(formatActualDuration(45)).toBe("45秒");
      expect(formatActualDuration(60)).toBe("1分");
      expect(formatActualDuration(135)).toBe("2分15秒");
      expect(formatActualDuration(180)).toBe("3分");
      expect(formatActualDuration(3599)).toBe("59分59秒");
      expect(formatActualDuration(3600)).toBe("1時間");
      expect(formatActualDuration(5100)).toBe("1時間25分");
      expect(formatActualDuration(5159)).toBe("1時間25分");
      expect(formatActualDuration(86400)).toBe("1日");
      expect(formatActualDuration(93600)).toBe("1日2時間");

      expect(() => formatActualDuration(-1)).toThrow(RangeError);
      expect(() => formatActualDuration(Number.NaN)).toThrow(RangeError);
    });

    it("(4) formats cumulative active duration without rolling over into days", () => {
      expect(formatCumulativeActiveDuration(0)).toBe("0秒");
      expect(formatCumulativeActiveDuration(30)).toBe("30秒");
      expect(formatCumulativeActiveDuration(720)).toBe("12分");
      expect(formatCumulativeActiveDuration(3599)).toBe("59分");
      expect(formatCumulativeActiveDuration(3600)).toBe("1時間");
      expect(formatCumulativeActiveDuration(5100)).toBe("1時間25分");
      expect(formatCumulativeActiveDuration(86400)).toBe("24時間");
      expect(formatCumulativeActiveDuration(463200)).toBe("128時間40分");

      expect(() => formatCumulativeActiveDuration(-1)).toThrow(RangeError);
    });

    it("(5) formats estimated duration with optional seconds under 1 hour", () => {
      expect(formatEstimatedDuration(0)).toBe("0秒");
      expect(formatEstimatedDuration(30)).toBe("30秒");
      expect(formatEstimatedDuration(90)).toBe("1分30秒");
      expect(formatEstimatedDuration(1500)).toBe("25分");
      expect(formatEstimatedDuration(3599)).toBe("59分59秒");
      expect(formatEstimatedDuration(5400)).toBe("1時間30分");
      expect(formatEstimatedDuration(7200)).toBe("2時間");
      expect(formatEstimatedDuration(90000)).toBe("25時間");

      expect(() => formatEstimatedDuration(-1)).toThrow(RangeError);
    });

    it("formats ISO 8601 duration strings for <time datetime>", () => {
      expect(formatIsoDuration(0)).toBe("PT0S");
      expect(formatIsoDuration(45)).toBe("PT45S");
      expect(formatIsoDuration(135)).toBe("PT2M15S");
      expect(formatIsoDuration(3600)).toBe("PT1H");
      expect(formatIsoDuration(3661)).toBe("PT1H1M1S");
      expect(() => formatIsoDuration(-1)).toThrow(RangeError);
    });
  });
});
