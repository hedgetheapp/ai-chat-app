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

  function collectWindow(start: number, window: DenialWindow): AggregatedDenial[] {
    const windowStart = new Date(start).toISOString();
    const windowEnd = new Date(start + windowMs).toISOString();
    const entries: AggregatedDenial[] = [];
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
    return entries;
  }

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
        entries.push(...collectWindow(start, window));
      }

      windows.clear();
      pending = 0;
      return entries;
    },

    // 閉じた窓（windowEnd <= 現在時刻）だけを取り出す。進行中の窓は残すため、
    // 毎分の Cron が同じ窓を複数回またいでも集約は分断されない。
    drainClosed(): AggregatedDenial[] {
      const nowMs = now();
      const entries: AggregatedDenial[] = [];
      for (const [start, window] of windows) {
        if (start + windowMs > nowMs) continue;
        const collected = collectWindow(start, window);
        entries.push(...collected);
        pending -= collected.reduce((sum, entry) => sum + entry.count, 0);
        windows.delete(start);
      }
      return entries;
    },

    // 保存に失敗したエントリを集約へ戻す（次回の flush で再試行する）。
    restore(restored: AggregatedDenial[]): void {
      for (const entry of restored) {
        const start = Date.parse(entry.windowStart);
        let window = windows.get(start);
        if (window === undefined) {
          window = { entries: new Map(), overflowCount: 0 };
          windows.set(start, window);
        }

        if (entry.actorId === overflowValue && entry.operation === overflowValue) {
          window.overflowCount += entry.count;
        } else {
          const key = JSON.stringify([
            entry.actorId,
            entry.operation,
            entry.targetType,
            entry.targetId,
            entry.reason,
          ]);
          const existing = window.entries.get(key);
          if (existing !== undefined) {
            existing.count += entry.count;
          } else {
            window.entries.set(key, {
              actorId: entry.actorId,
              operation: entry.operation,
              targetType: entry.targetType,
              targetId: entry.targetId,
              reason: entry.reason,
              count: entry.count,
            });
          }
        }
        pending += entry.count;
      }
    },

    pendingCount(): number {
      return pending;
    },
  };
}

export type DenialAggregator = ReturnType<typeof createDenialAggregator>;
