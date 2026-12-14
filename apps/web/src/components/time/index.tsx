import {
  type DateTimeInput,
  formatAbsoluteDateWithWeekday,
  formatActualDuration,
  formatContextualDateTime,
  formatCumulativeActiveDuration,
  formatEstimatedDuration,
  formatFullDateTime,
  formatIsoDuration,
  formatOngoingElapsed,
  formatRelativeElapsed,
  formatStandardDateTime,
  formatTimeWithSeconds,
  type ScheduledDate,
  TOKYO_TIME_ZONE,
  toUtcIsoString,
} from "@ai-chat-app/shared";
import type { HTMLAttributes, TimeHTMLAttributes } from "react";
import { cn } from "../../lib/utils";
import { detectUserTimeZone } from "./timezone";

type BaseTimeProps = Omit<TimeHTMLAttributes<HTMLTimeElement>, "dateTime" | "children">;

function computeElapsedSeconds(from: DateTimeInput, now: DateTimeInput): number {
  const fromMs = new Date(toUtcIsoString(from)).getTime();
  const nowMs = new Date(toUtcIsoString(now)).getTime();
  return (nowMs - fromMs) / 1000;
}

function clampClockDerivedSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) {
    throw new RangeError(`Elapsed seconds must be a finite number, got ${seconds}`);
  }
  return Math.max(0, Math.floor(seconds));
}

export interface FullDateTimeProps extends BaseTimeProps {
  readonly value: DateTimeInput;
  readonly timeZone?: string;
}

/** P8 時点(1)：完全日時（秒あり） `YYYY年M月D日 HH:mm:ss` */
export function FullDateTime({ value, timeZone, className, ...props }: FullDateTimeProps) {
  const tz = timeZone ?? detectUserTimeZone();
  const iso = toUtcIsoString(value);
  return (
    <time dateTime={iso} className={cn("tabular-nums", className)} {...props}>
      {formatFullDateTime(value, tz)}
    </time>
  );
}

export interface TimeWithSecondsProps extends BaseTimeProps {
  readonly value: DateTimeInput;
  readonly now?: DateTimeInput;
  readonly timeZone?: string;
}

/** P8 時点(2)：秒付き時刻（同日省略可） */
export function TimeWithSeconds({
  value,
  now,
  timeZone,
  className,
  ...props
}: TimeWithSecondsProps) {
  const tz = timeZone ?? detectUserTimeZone();
  const refNow = now ?? new Date();
  const iso = toUtcIsoString(value);
  return (
    <time dateTime={iso} className={cn("tabular-nums", className)} {...props}>
      {formatTimeWithSeconds(value, refNow, tz)}
    </time>
  );
}

export interface StandardDateTimeProps extends BaseTimeProps {
  readonly value: DateTimeInput;
  readonly timeZone?: string;
}

/** P8 時点(3)：標準日時（年月日＋時分） `YYYY年M月D日 HH:mm` */
export function StandardDateTime({ value, timeZone, className, ...props }: StandardDateTimeProps) {
  const tz = timeZone ?? detectUserTimeZone();
  const iso = toUtcIsoString(value);
  return (
    <time dateTime={iso} className={cn("tabular-nums", className)} {...props}>
      {formatStandardDateTime(value, tz)}
    </time>
  );
}

export interface ContextualDateTimeProps extends BaseTimeProps {
  readonly value: DateTimeInput;
  readonly now?: DateTimeInput;
  readonly timeZone?: string;
}

/** P8 時点(4)：文脈短縮日時（ホバー／補助用に完全日時を title 付与） */
export function ContextualDateTime({
  value,
  now,
  timeZone,
  className,
  title,
  ...props
}: ContextualDateTimeProps) {
  const tz = timeZone ?? detectUserTimeZone();
  const refNow = now ?? new Date();
  const iso = toUtcIsoString(value);
  return (
    <time
      dateTime={iso}
      title={title ?? formatFullDateTime(value, tz)}
      className={cn("tabular-nums", className)}
      {...props}
    >
      {formatContextualDateTime(value, refNow, tz)}
    </time>
  );
}

export interface AbsoluteDateProps extends BaseTimeProps {
  readonly value: ScheduledDate;
}

/** P8 時点(5)：絶対日付（曜日付き） `YYYY年M月D日（曜）`（暦日 `YYYY-MM-DD`） */
export function AbsoluteDate({ value, className, ...props }: AbsoluteDateProps) {
  return (
    <time dateTime={value} className={cn("tabular-nums", className)} {...props}>
      {formatAbsoluteDateWithWeekday(value)}
    </time>
  );
}

export type RelativeElapsedProps = BaseTimeProps &
  (
    | { readonly seconds: number; readonly from?: undefined; readonly now?: undefined }
    | { readonly from: DateTimeInput; readonly now?: DateTimeInput; readonly seconds?: undefined }
  );

/** P8 期間(1)：相対経過（「〜前」：最終応答） */
export function RelativeElapsed({ seconds, from, now, className, ...props }: RelativeElapsedProps) {
  const rawSeconds =
    seconds !== undefined ? seconds : computeElapsedSeconds(from, now ?? new Date());
  const clampedSec = clampClockDerivedSeconds(rawSeconds);
  return (
    <time
      dateTime={formatIsoDuration(clampedSec)}
      className={cn("tabular-nums", className)}
      {...props}
    >
      {formatRelativeElapsed(rawSeconds)}
    </time>
  );
}

export type OngoingElapsedProps = BaseTimeProps &
  (
    | { readonly seconds: number; readonly startedAt?: undefined; readonly now?: undefined }
    | {
        readonly startedAt: DateTimeInput;
        readonly now?: DateTimeInput;
        readonly seconds?: undefined;
      }
  );

/** P8 期間(2)：進行中の経過時間・送信箱滞留時間 */
export function OngoingElapsed({
  seconds,
  startedAt,
  now,
  className,
  ...props
}: OngoingElapsedProps) {
  const rawSeconds =
    seconds !== undefined ? seconds : computeElapsedSeconds(startedAt, now ?? new Date());
  const clampedSec = clampClockDerivedSeconds(rawSeconds);
  return (
    <time
      dateTime={formatIsoDuration(clampedSec)}
      className={cn("tabular-nums", className)}
      {...props}
    >
      {formatOngoingElapsed(rawSeconds)}
    </time>
  );
}

export interface StoredDurationProps extends BaseTimeProps {
  readonly seconds: number;
}

/** P8 期間(3)：確定した実績時間（「実績（経過）」「アプリ計測」） */
export function ActualDuration({ seconds, className, ...props }: StoredDurationProps) {
  return (
    <time
      dateTime={formatIsoDuration(seconds)}
      className={cn("tabular-nums", className)}
      {...props}
    >
      {formatActualDuration(seconds)}
    </time>
  );
}

/** P8 期間(4)：累計稼働（経過）時間（24時間超も時間表記継続） */
export function CumulativeActiveDuration({ seconds, className, ...props }: StoredDurationProps) {
  return (
    <time
      dateTime={formatIsoDuration(seconds)}
      className={cn("tabular-nums", className)}
      {...props}
    >
      {formatCumulativeActiveDuration(seconds)}
    </time>
  );
}

/** P8 期間(5)：見積時間 */
export function EstimatedDuration({ seconds, className, ...props }: StoredDurationProps) {
  return (
    <time
      dateTime={formatIsoDuration(seconds)}
      className={cn("tabular-nums", className)}
      {...props}
    >
      {formatEstimatedDuration(seconds)}
    </time>
  );
}

export interface TaskDateTimezoneNoteProps extends HTMLAttributes<HTMLParagraphElement> {
  /** 未指定時は Intl で検出した利用者タイムゾーンを使う */
  readonly timeZone?: string;
}

/**
 * 利用者 TZ が `Asia/Tokyo` 以外のときだけタスク日付基準の注記を表示する（仕上げ仕様 §3）。
 */
export function TaskDateTimezoneNote({ timeZone, className, ...props }: TaskDateTimezoneNoteProps) {
  const tz = timeZone ?? detectUserTimeZone();
  if (tz === TOKYO_TIME_ZONE) {
    return null;
  }

  return (
    <p className={cn("text-xs text-muted-foreground", className)} {...props}>
      タスクの日付は東京時間（JST）基準です
    </p>
  );
}

export { detectUserTimeZone } from "./timezone";
