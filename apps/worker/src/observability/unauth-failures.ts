export type UnauthFailure =
  | "host_mismatch"
  | "origin_rejected"
  | "unauthenticated"
  | "single_user_rejected"
  | "sign_in_rate_limited"
  | "factory_ingest_unauthorized"
  | "factory_ingest_rate_limited";

export const unauthFailureWindowMs = 5 * 60 * 1_000;

export type UnauthFailureWindow = {
  windowStart: number;
  counts: Partial<Record<UnauthFailure, number>>;
};

export function createUnauthFailureCounter(now: () => number = Date.now) {
  // 永続化先は未確定。T-06 ではプロセス内集計とテスト用 snapshot のみを提供する。
  // 個別の監査行は作成せず、D1 への書き込みも行わない。
  const windows = new Map<number, UnauthFailureWindow["counts"]>();

  return {
    record(category: UnauthFailure): void {
      const windowStart = Math.floor(now() / unauthFailureWindowMs) * unauthFailureWindowMs;
      const counts = windows.get(windowStart) ?? {};
      counts[category] = (counts[category] ?? 0) + 1;
      windows.set(windowStart, counts);
    },

    snapshot(): UnauthFailureWindow[] {
      return Array.from(windows, ([windowStart, counts]) => ({
        windowStart,
        counts: { ...counts },
      }));
    },

    reset(): void {
      windows.clear();
    },
  };
}

export type UnauthFailureCounter = ReturnType<typeof createUnauthFailureCounter>;
