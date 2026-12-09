const defaultWindowMs = 5 * 60 * 1_000;
const defaultMaxKeys = 100;
const overflowValue = "__overflow__";

type DenialInput = {
  actorId: string;
  operation: string;
  targetType?: string;
  targetId?: string;
  // 呼び出し側で正規化した拒否理由を渡す。
  reason: string;
};

export type AggregatedDenial = DenialInput & {
  count: number;
  windowStart: string;
  windowEnd: string;
};

type DenialBucket = DenialInput & { count: number };

type DenialWindow = {
  entries: Map<string, DenialBucket>;
  overflowCount: number;
};

export function createDenialAggregator(
  now: () => number = Date.now,
  options?: { windowMs?: number; maxKeys?: number },
) {
  const windowMs = options?.windowMs ?? defaultWindowMs;
  const maxKeys = options?.maxKeys ?? defaultMaxKeys;
  const windows = new Map<number, DenialWindow>();
  let pending = 0;

  return {
    record(input: DenialInput): void {
      const { actorId, operation, targetType, targetId, reason } = input;
      const windowStart = Math.floor(now() / windowMs) * windowMs;
      let window = windows.get(windowStart);
      if (window === undefined) {
        window = { entries: new Map(), overflowCount: 0 };
        windows.set(windowStart, window);
      }

      const key = JSON.stringify([actorId, operation, targetType, targetId, reason]);
      const entry = window.entries.get(key);
      if (entry !== undefined) {
        entry.count += 1;
      } else if (window.entries.size < maxKeys) {
        window.entries.set(key, { ...input, count: 1 });
      } else {
        window.overflowCount += 1;
      }
      pending += 1;
    },

    drain(): AggregatedDenial[] {
      const entries: AggregatedDenial[] = [];
      for (const [start, window] of windows) {
        const windowStart = new Date(start).toISOString();
        const windowEnd = new Date(start + windowMs).toISOString();

        for (const entry of window.entries.values()) {
          entries.push({ ...entry, windowStart, windowEnd });
        }

        if (window.overflowCount > 0) {
          entries.push({
            actorId: overflowValue,
            operation: overflowValue,
            targetType: overflowValue,
            targetId: overflowValue,
            reason: overflowValue,
            count: window.overflowCount,
            windowStart,
            windowEnd,
          });
        }
      }

      windows.clear();
      pending = 0;
      return entries;
    },

    pendingCount(): number {
      return pending;
    },
  };
}

export type DenialAggregator = ReturnType<typeof createDenialAggregator>;
