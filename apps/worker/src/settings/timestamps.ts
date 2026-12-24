// 更新時刻は前の行の updated_at より必ず新しくなるように進める。
export function nextTimestamp(now: () => number, previous: string): string {
  return new Date(Math.max(now(), Date.parse(previous) + 1)).toISOString();
}
