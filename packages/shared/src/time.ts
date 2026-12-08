import { z } from "zod";

export const TOKYO_TIME_ZONE = "Asia/Tokyo" as const;

const SCHEDULED_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const UTC_ISO_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/;

const WEEKDAYS_JA = ["日", "月", "火", "水", "木", "金", "土"] as const;

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3_600;
const SECONDS_PER_DAY = 86_400;

export type DateTimeInput = Date | number | string;

interface WallClockParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: string;
  readonly minute: string;
  readonly second: string;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * 暦日キー `YYYY-MM-DD`（時刻・オフセットなし、共通規約 §1）の Zod スキーマ。
 */
export const ScheduledDateSchema = z
  .string()
  .regex(SCHEDULED_DATE_PATTERN, "Must be in YYYY-MM-DD format")
  .refine((value) => {
    const match = SCHEDULED_DATE_PATTERN.exec(value);
    if (!match) {
      return false;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    return isValidCalendarDate(year, month, day);
  }, "Must be a valid calendar date");

export type ScheduledDate = z.infer<typeof ScheduledDateSchema>;

/**
 * UTC ISO 8601 表記 `YYYY-MM-DDTHH:mm:ss.SSSZ`（共通規約 §1）の Zod スキーマ。
 */
export const UtcIsoStringSchema = z
  .string()
  .regex(UTC_ISO_PATTERN, "Must be in YYYY-MM-DDTHH:mm:ss.SSSZ format")
  .refine((value) => {
    const match = UTC_ISO_PATTERN.exec(value);
    if (!match) {
      return false;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    return (
      isValidCalendarDate(year, month, day) &&
      hour >= 0 &&
      hour <= 23 &&
      minute >= 0 &&
      minute <= 59 &&
      second >= 0 &&
      second <= 59
    );
  }, "Must be a valid UTC ISO 8601 timestamp");

export type UtcIsoString = z.infer<typeof UtcIsoStringSchema>;

function toDate(input: DateTimeInput): Date {
  if (input instanceof Date) {
    const ms = input.getTime();
    if (!Number.isFinite(ms)) {
      throw new RangeError("Invalid Date input");
    }
    return new Date(ms);
  }
  if (typeof input === "number") {
    if (!Number.isFinite(input)) {
      throw new RangeError(`Invalid timestamp number: ${input}`);
    }
    return new Date(input);
  }

  const match =
    /^(\d{4}-\d{2}-\d{2})(?:T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d+))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(
      input,
    );
  if (match === null || match[0] !== input || match[1] === undefined) {
    throw new RangeError(`Invalid date string: ${input}`);
  }

  const [, datePart, timePart, fraction, offset] = match;
  const midnight = new Date(`${datePart}T00:00:00.000Z`);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== datePart) {
    throw new RangeError(`Invalid date string: ${input}`);
  }

  if (timePart === undefined) {
    return midnight;
  }

  const milliseconds = (fraction ?? "").slice(0, 3).padEnd(3, "0");
  return new Date(`${datePart}T${timePart}.${milliseconds}${offset}`);
}
/**
 * 時点を共通規約 §1 の UTC ISO 8601 表記 `YYYY-MM-DDTHH:mm:ss.SSSZ` に変換する。
 */
export function toUtcIsoString(input: DateTimeInput): UtcIsoString {
  const date = toDate(input);
  const year = date.getUTCFullYear();
  if (year < 0 || year > 9999) {
    throw new RangeError(`Year out of 4-digit ISO 8601 range: ${year}`);
  }
  return date.toISOString();
}

/**
 * `YYYY-MM-DDTHH:mm:ss.SSSZ` 形式の文字列を検証して Date に変換する。
 */
export function parseUtcIsoString(iso: string): Date {
  const parsed = UtcIsoStringSchema.parse(iso);
  return new Date(parsed);
}

function getWallClockParts(input: DateTimeInput, timeZone: string): WallClockParts {
  const date = toDate(input);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  let year = 0;
  let month = 0;
  let day = 0;
  let hour = "00";
  let minute = "00";
  let second = "00";

  for (const part of formatter.formatToParts(date)) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = part.value === "24" ? "00" : part.value.padStart(2, "0");
        break;
      case "minute":
        minute = part.value.padStart(2, "0");
        break;
      case "second":
        second = part.value.padStart(2, "0");
        break;
      default:
        break;
    }
  }

  return { year, month, day, hour, minute, second };
}

/**
 * 任意の時点から `Asia/Tokyo` の暦日（00:00 切替、`YYYY-MM-DD`）を解決する（共通規約 §1）。
 */
export function resolveTokyoDate(input: DateTimeInput): ScheduledDate {
  const parts = getWallClockParts(input, TOKYO_TIME_ZONE);
  const yyyy = String(parts.year).padStart(4, "0");
  const mm = String(parts.month).padStart(2, "0");
  const dd = String(parts.day).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * `YYYY-MM-DD` の暦日に指定日数を加算した暦日を返す。
 */
export function addCalendarDays(dateKey: ScheduledDate, deltaDays: number): ScheduledDate {
  if (!Number.isInteger(deltaDays)) {
    throw new RangeError(`deltaDays must be an integer, got ${deltaDays}`);
  }
  const validated = ScheduledDateSchema.parse(dateKey);
  const match = SCHEDULED_DATE_PATTERN.exec(validated);
  if (!match) {
    throw new RangeError(`Invalid scheduled date: ${dateKey}`);
  }
  const utcDate = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays),
  );
  const yyyy = String(utcDate.getUTCFullYear()).padStart(4, "0");
  const mm = String(utcDate.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(utcDate.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * 任意の時点から `Asia/Tokyo` の翌暦日（「明日」、`YYYY-MM-DD`）を解決する（共通規約 §1）。
 */
export function resolveTokyoTomorrow(input: DateTimeInput): ScheduledDate {
  return addCalendarDays(resolveTokyoDate(input), 1);
}

// ============================================================================
// P8 時点（絶対日時・絶対日付）フォーマッタ 5 種（仕上げ仕様 §3）
// ============================================================================

/**
 * P8 時点(1)：完全日時（秒あり） `YYYY年M月D日 HH:mm:ss`
 * 例：`2026年12月8日 14:32:05`
 */
export function formatFullDateTime(
  instant: DateTimeInput,
  timeZone: string = TOKYO_TIME_ZONE,
): string {
  const p = getWallClockParts(instant, timeZone);
  return `${p.year}年${p.month}月${p.day}日 ${p.hour}:${p.minute}:${p.second}`;
}

/**
 * P8 時点(2)：秒付き時刻（同日省略可）
 * 同日：`HH:mm:ss`／当年別日：`M月D日 HH:mm:ss`／年またぎ：`YYYY年M月D日 HH:mm:ss`
 */
export function formatTimeWithSeconds(
  instant: DateTimeInput,
  now: DateTimeInput,
  timeZone: string = TOKYO_TIME_ZONE,
): string {
  const target = getWallClockParts(instant, timeZone);
  const ref = getWallClockParts(now, timeZone);
  const time = `${target.hour}:${target.minute}:${target.second}`;

  if (target.year === ref.year && target.month === ref.month && target.day === ref.day) {
    return time;
  }
  if (target.year === ref.year) {
    return `${target.month}月${target.day}日 ${time}`;
  }
  return `${target.year}年${target.month}月${target.day}日 ${time}`;
}

/**
 * P8 時点(3)：標準日時（年月日＋時分） `YYYY年M月D日 HH:mm`
 * 例：`2026年12月8日 14:32`
 */
export function formatStandardDateTime(
  instant: DateTimeInput,
  timeZone: string = TOKYO_TIME_ZONE,
): string {
  const p = getWallClockParts(instant, timeZone);
  return `${p.year}年${p.month}月${p.day}日 ${p.hour}:${p.minute}`;
}

/**
 * P8 時点(4)：文脈短縮日時
 * 同日：`HH:mm`／当年別日：`M月D日 HH:mm`／年またぎ：`YYYY年M月D日 HH:mm`
 */
export function formatContextualDateTime(
  instant: DateTimeInput,
  now: DateTimeInput,
  timeZone: string = TOKYO_TIME_ZONE,
): string {
  const target = getWallClockParts(instant, timeZone);
  const ref = getWallClockParts(now, timeZone);
  const time = `${target.hour}:${target.minute}`;

  if (target.year === ref.year && target.month === ref.month && target.day === ref.day) {
    return time;
  }
  if (target.year === ref.year) {
    return `${target.month}月${target.day}日 ${time}`;
  }
  return `${target.year}年${target.month}月${target.day}日 ${time}`;
}

/**
 * P8 時点(5)：絶対日付（曜日付き） `YYYY年M月D日（曜）`
 * 入力はタイムゾーン非依存の暦日キー `YYYY-MM-DD`。
 * 例：`2026-12-08` → `2026年12月8日（火）`
 */
export function formatAbsoluteDateWithWeekday(scheduledDate: ScheduledDate): string {
  const validated = ScheduledDateSchema.parse(scheduledDate);
  const match = SCHEDULED_DATE_PATTERN.exec(validated);
  if (!match) {
    throw new RangeError(`Invalid scheduled date: ${scheduledDate}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const weekdayIndex = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const weekday = WEEKDAYS_JA[weekdayIndex];
  if (!weekday) {
    throw new RangeError(`Invalid weekday index: ${weekdayIndex}`);
  }
  return `${year}年${month}月${day}日（${weekday}）`;
}

// ============================================================================
// P8 期間・経過時間フォーマッタ 5 種（仕上げ仕様 §3）
// ============================================================================

function normalizeClockDerivedSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) {
    throw new RangeError(`Elapsed seconds must be a finite number, got ${seconds}`);
  }
  return Math.max(0, Math.floor(seconds));
}

function normalizeStoredSeconds(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(
      `Stored duration seconds must be a finite non-negative number, got ${seconds}`,
    );
  }
  return Math.floor(seconds);
}

function formatHoursAndMinutes(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / SECONDS_PER_HOUR);
  const minutes = Math.floor((totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  return minutes === 0 ? `${hours}時間` : `${hours}時間${minutes}分`;
}

function formatDaysAndHours(totalSeconds: number): string {
  const days = Math.floor(totalSeconds / SECONDS_PER_DAY);
  const hours = Math.floor((totalSeconds % SECONDS_PER_DAY) / SECONDS_PER_HOUR);
  return hours === 0 ? `${days}日` : `${days}日${hours}時間`;
}

function formatMinutesAndOptionalSeconds(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  return seconds === 0 ? `${minutes}分` : `${minutes}分${seconds}秒`;
}

/**
 * P8 期間(1)：相対経過（「〜前」：最終応答）。
 * 時計由来の微小な負値は 0 秒に丸める。切り捨て。
 */
export function formatRelativeElapsed(elapsedSec: number): string {
  const t = normalizeClockDerivedSeconds(elapsedSec);
  if (t < SECONDS_PER_MINUTE) {
    return `${t}秒前`;
  }
  if (t < SECONDS_PER_HOUR) {
    return `${Math.floor(t / SECONDS_PER_MINUTE)}分前`;
  }
  if (t < SECONDS_PER_DAY) {
    return `${Math.floor(t / SECONDS_PER_HOUR)}時間前`;
  }
  return `${Math.floor(t / SECONDS_PER_DAY)}日前`;
}

/**
 * 2 時点の差から P8 期間(1) の相対経過を算出して整形する。
 */
export function formatRelativeElapsedBetween(from: DateTimeInput, now: DateTimeInput): string {
  const diffSec = (toDate(now).getTime() - toDate(from).getTime()) / 1000;
  return formatRelativeElapsed(diffSec);
}

/**
 * P8 期間(2)：進行中の経過時間・送信箱滞留時間（「実行経過」「経過」「滞留」）。
 * 時計由来の微小な負値は 0 秒に丸める。切り捨て。
 */
export function formatOngoingElapsed(elapsedSec: number): string {
  const t = normalizeClockDerivedSeconds(elapsedSec);
  if (t < SECONDS_PER_MINUTE) {
    return `${t}秒`;
  }
  if (t < SECONDS_PER_HOUR) {
    return `${Math.floor(t / SECONDS_PER_MINUTE)}分`;
  }
  if (t < SECONDS_PER_DAY) {
    return formatHoursAndMinutes(t);
  }
  return formatDaysAndHours(t);
}

/**
 * 2 時点の差から P8 期間(2) の進行中経過・滞留時間を算出して整形する。
 */
export function formatOngoingElapsedBetween(startedAt: DateTimeInput, now: DateTimeInput): string {
  const diffSec = (toDate(now).getTime() - toDate(startedAt).getTime()) / 1000;
  return formatOngoingElapsed(diffSec);
}

/**
 * P8 期間(3)：確定した実績時間（「実績（経過）」「アプリ計測」：S14・S13）。
 * 保存済みの期間値のため負値・非有限値は 0 秒へ丸めずエラーとする。切り捨て。
 */
export function formatActualDuration(actualSec: number): string {
  const t = normalizeStoredSeconds(actualSec);
  if (t < SECONDS_PER_MINUTE) {
    return `${t}秒`;
  }
  if (t < SECONDS_PER_HOUR) {
    return formatMinutesAndOptionalSeconds(t);
  }
  if (t < SECONDS_PER_DAY) {
    return formatHoursAndMinutes(t);
  }
  return formatDaysAndHours(t);
}

/**
 * P8 期間(4)：累計稼働（経過）時間（S7：S14 列見出し・S5 名鑑・S6 編成）。
 * 24 時間を超えても日に丸めず時間単位で積み上げる。切り捨て。
 */
export function formatCumulativeActiveDuration(totalActiveSec: number): string {
  const t = normalizeStoredSeconds(totalActiveSec);
  if (t < SECONDS_PER_MINUTE) {
    return `${t}秒`;
  }
  if (t < SECONDS_PER_HOUR) {
    return `${Math.floor(t / SECONDS_PER_MINUTE)}分`;
  }
  return formatHoursAndMinutes(t);
}

/**
 * P8 期間(5)：見積時間（S15・S14・S13 の `estimated_sec`）。
 * 1 時間未満で端数秒がある場合は秒まで表示、1 時間以上は時間・分で表示。切り捨て。
 */
export function formatEstimatedDuration(estimatedSec: number): string {
  const t = normalizeStoredSeconds(estimatedSec);
  if (t < SECONDS_PER_MINUTE) {
    return `${t}秒`;
  }
  if (t < SECONDS_PER_HOUR) {
    return formatMinutesAndOptionalSeconds(t);
  }
  return formatHoursAndMinutes(t);
}

/**
 * `<time datetime="...">` 用の ISO 8601 期間表記を生成する（例：135 秒 → `PT2M15S`、0 秒 → `PT0S`）。
 */
export function formatIsoDuration(seconds: number): string {
  const t = normalizeStoredSeconds(seconds);
  if (t === 0) {
    return "PT0S";
  }
  const hours = Math.floor(t / SECONDS_PER_HOUR);
  const minutes = Math.floor((t % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  const secs = t % SECONDS_PER_MINUTE;
  let result = "PT";
  if (hours > 0) {
    result += `${hours}H`;
  }
  if (minutes > 0) {
    result += `${minutes}M`;
  }
  if (secs > 0) {
    result += `${secs}S`;
  }
  return result;
}
