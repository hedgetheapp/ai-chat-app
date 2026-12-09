const utcDayMs = 24 * 60 * 60 * 1_000;

export const BUDGET_LIMITS = {
  global: { requests: 20_000, rowsRead: 1_000_000, rowsWritten: 20_000 },
  consumers: {
    polling: { requests: 5_000, rowsRead: 400_000, rowsWritten: 0 },
    outbox: { requests: 3_000, rowsRead: 150_000, rowsWritten: 2_000 },
    sweep: { requests: 1_440, rowsRead: 100_000, rowsWritten: 2_000 },
    result_commit: { requests: 2_000, rowsRead: 100_000, rowsWritten: 6_000 },
    heartbeat_report: { requests: 2_000, rowsRead: 50_000, rowsWritten: 3_000 },
    admin: { requests: 4_560, rowsRead: 150_000, rowsWritten: 4_000 },
    audit: { requests: 0, rowsRead: 0, rowsWritten: 2_000 },
  },
  combined: { requests: 8_000, rowsRead: 550_000, rowsWritten: 2_000 },
  reserve: { rowsRead: 50_000, rowsWritten: 1_000 },
  tightRatio: 0.8,
} as const;

export type BudgetConsumer = keyof typeof BUDGET_LIMITS.consumers;
export type BudgetLevel = "ok" | "tight" | "exhausted";

type BudgetUsage = {
  requests: number;
  rowsRead: number;
  rowsWritten: number;
};

type BudgetSnapshot = Record<BudgetConsumer, BudgetUsage & { level: BudgetLevel }>;

const consumers = Object.keys(BUDGET_LIMITS.consumers) as BudgetConsumer[];

function emptyUsage(): BudgetUsage {
  return { requests: 0, rowsRead: 0, rowsWritten: 0 };
}

function addUsage(total: BudgetUsage, usage: BudgetUsage): void {
  total.requests += usage.requests;
  total.rowsRead += usage.rowsRead;
  total.rowsWritten += usage.rowsWritten;
}

function validRowCount(value: number): number {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function usageRatio(used: number, limit: number): number {
  return limit > 0 ? used / limit : 0;
}

function budgetLevel(usage: BudgetUsage, limits: Readonly<BudgetUsage>): BudgetLevel {
  const ratio = Math.max(
    usageRatio(usage.requests, limits.requests),
    usageRatio(usage.rowsRead, limits.rowsRead),
    usageRatio(usage.rowsWritten, limits.rowsWritten),
  );

  if (ratio >= 1) {
    return "exhausted";
  }
  return ratio >= BUDGET_LIMITS.tightRatio ? "tight" : "ok";
}

export function createBudgetTracker(now: () => number = Date.now) {
  // アイソレート内で集計し、カウンタ更新のための D1 書き込みは行わない。
  // 全体量（totals）は物理量として別に持ち、主体別への帰属は各行をちょうど1主体に
  // 対応づける（例：スイープのバッチに含まれる監査行は audit 主体へ寄せ、sweep 側は差し引く）。
  let dayKey: number | undefined;
  const usageByConsumer = new Map<BudgetConsumer, BudgetUsage>();
  const totals = emptyUsage();

  function syncDay(timestamp: number): number {
    const currentDay = Math.floor(timestamp / utcDayMs);
    if (currentDay !== dayKey) {
      usageByConsumer.clear();
      totals.requests = 0;
      totals.rowsRead = 0;
      totals.rowsWritten = 0;
      dayKey = currentDay;
    }
    return currentDay;
  }

  function currentUsage(consumer: BudgetConsumer): BudgetUsage {
    let usage = usageByConsumer.get(consumer);
    if (usage === undefined) {
      usage = emptyUsage();
      usageByConsumer.set(consumer, usage);
    }
    return usage;
  }

  return {
    recordRequest(consumer: BudgetConsumer): void {
      syncDay(now());
      currentUsage(consumer).requests += 1;
      totals.requests += 1;
    },

    // 主体に分類できない経路（/health、/api/auth/* 等）は全体件数にだけ計上する。
    recordUnclassifiedRequest(): void {
      syncDay(now());
      totals.requests += 1;
    },

    recordD1(consumer: BudgetConsumer, rowsRead: number, rowsWritten: number): void {
      syncDay(now());
      const usage = currentUsage(consumer);
      const read = validRowCount(rowsRead);
      const written = validRowCount(rowsWritten);
      usage.rowsRead += read;
      usage.rowsWritten += written;
      totals.rowsRead += read;
      totals.rowsWritten += written;
    },

    usage(consumer: BudgetConsumer): BudgetUsage {
      syncDay(now());
      return { ...currentUsage(consumer) };
    },

    level(consumer: BudgetConsumer): BudgetLevel {
      syncDay(now());
      return budgetLevel(currentUsage(consumer), BUDGET_LIMITS.consumers[consumer]);
    },

    combinedLevel(): BudgetLevel {
      syncDay(now());
      const total = { ...currentUsage("polling") };
      addUsage(total, currentUsage("outbox"));
      return budgetLevel(total, BUDGET_LIMITS.combined);
    },

    globalLevel(): BudgetLevel {
      syncDay(now());
      return budgetLevel(totals, BUDGET_LIMITS.global);
    },

    globalUsage(): BudgetUsage {
      syncDay(now());
      return { ...totals };
    },

    remainingWrites(consumer: BudgetConsumer): number {
      syncDay(now());
      const limit = BUDGET_LIMITS.consumers[consumer].rowsWritten;
      return Math.max(0, limit - currentUsage(consumer).rowsWritten);
    },

    msUntilReset(): number {
      const timestamp = now();
      const currentDay = syncDay(timestamp);
      return (currentDay + 1) * utcDayMs - timestamp;
    },

    snapshot(): BudgetSnapshot {
      syncDay(now());
      return Object.fromEntries(
        consumers.map((consumer): [BudgetConsumer, BudgetSnapshot[BudgetConsumer]] => {
          const usage = currentUsage(consumer);
          return [
            consumer,
            { ...usage, level: budgetLevel(usage, BUDGET_LIMITS.consumers[consumer]) },
          ];
        }),
      ) as BudgetSnapshot;
    },
  };
}

export type BudgetTracker = ReturnType<typeof createBudgetTracker>;
