const clock = new Intl.DateTimeFormat("ja-JP", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "Asia/Tokyo",
});
/** Labels only. Never infer a start, a running duration or a missing estimate. */
export function startLabel(value: string | null): string {
  if (!value || !/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return "—";
  const time = Date.parse(value);
  return Number.isFinite(time) ? clock.format(time) : "—";
}
export function durationLabel(seconds: number | null): string {
  if (seconds === null || !Number.isSafeInteger(seconds) || seconds < 0) return "—";
  const minutes = Math.floor(seconds / 60),
    rest = seconds % 60;
  return rest ? (minutes ? minutes + "m " : "") + rest + "s" : minutes + "m";
}
