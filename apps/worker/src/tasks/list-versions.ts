export type TaskOwnerType = "user" | "ai_member";

export type SqlGuard = {
  sql: string;
  binds: readonly unknown[];
};

type VersionRow = {
  version: number;
};

/**
 * 指定した (owner_type, scheduled_date) の一覧版を読み取る文を返す。
 * バッチ読み取り（タスク一覧と同一スナップショット）にも使える。
 */
export function selectTaskListVersionStatement(
  db: D1Database,
  ownerType: TaskOwnerType,
  scheduledDate: string,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT version FROM task_list_versions
       WHERE owner_type = ? AND scheduled_date = ?`,
    )
    .bind(ownerType, scheduledDate);
}

/**
 * 指定した (owner_type, scheduled_date) の現在の一覧版を返す。
 * 版行が存在しない日付の現在版は 0 とする（B2 §2.4）。
 */
export async function getTaskListVersion(
  db: D1Database,
  ownerType: TaskOwnerType,
  scheduledDate: string,
): Promise<number> {
  const row = await selectTaskListVersionStatement(
    db,
    ownerType,
    scheduledDate,
  ).first<VersionRow>();
  return row?.version ?? 0;
}

/**
 * バッチ組み込み用：指定した (owner_type, scheduled_date) の一覧版を +1 する
 * INSERT ... ON CONFLICT ... DO UPDATE 文を返す。
 * guard を渡した場合は、その条件を満たすときのみ加算する。
 */
export function incrementTaskListVersionStatement(
  db: D1Database,
  ownerType: TaskOwnerType,
  scheduledDate: string,
  guard?: SqlGuard,
): D1PreparedStatement {
  if (!guard) {
    return db
      .prepare(
        `INSERT INTO task_list_versions (owner_type, scheduled_date, version)
         VALUES (?, ?, 1)
         ON CONFLICT(owner_type, scheduled_date) DO UPDATE SET version = version + 1`,
      )
      .bind(ownerType, scheduledDate);
  }
  return db
    .prepare(
      `INSERT INTO task_list_versions (owner_type, scheduled_date, version)
       SELECT ?, ?, 1
       WHERE ${guard.sql}
       ON CONFLICT(owner_type, scheduled_date) DO UPDATE SET version = version + 1`,
    )
    .bind(ownerType, scheduledDate, ...guard.binds);
}

/**
 * バッチ組み込み用：複数の日付の一覧版を単一ステートメントでまとめて +1 する文を返す。
 * ガード条件は MATERIALIZED CTE で一度だけ評価されるため、先頭日付の更新が後続日付の条件判定に影響しない。
 */
export function incrementTaskListVersionsGuardedStatement(
  db: D1Database,
  ownerType: TaskOwnerType,
  scheduledDates: readonly string[],
  guard: SqlGuard,
): D1PreparedStatement {
  const uniqueDates = [...new Set(scheduledDates)];
  if (uniqueDates.length === 0) {
    throw new RangeError("scheduledDates must not be empty");
  }
  const dateUnion = uniqueDates.map(() => "SELECT ? AS scheduled_date").join(" UNION ALL ");
  return db
    .prepare(
      `WITH guard AS MATERIALIZED (
         SELECT 1 AS ok WHERE ${guard.sql}
       )
       INSERT INTO task_list_versions (owner_type, scheduled_date, version)
       SELECT ?, d.scheduled_date, 1
       FROM (${dateUnion}) d
       JOIN guard ON 1 = 1
       WHERE 1 = 1
       ON CONFLICT(owner_type, scheduled_date) DO UPDATE SET version = version + 1`,
    )
    .bind(...guard.binds, ownerType, ...uniqueDates);
}

/**
 * バッチ組み込み用：対象タスク行の revision を条件付きで +1 する UPDATE 文を返す。
 * 対象行の現在 revision（および任意の ownerType・guard）を WHERE 条件に含む。
 */
export function bumpTaskRevisionStatement(
  db: D1Database,
  params: {
    taskId: string;
    expectedRevision: number;
    updatedAt: string;
    ownerType?: TaskOwnerType;
    guard?: SqlGuard;
  },
): D1PreparedStatement {
  const predicates = ["id = ?", "revision = ?"];
  const binds: unknown[] = [params.updatedAt, params.taskId, params.expectedRevision];
  if (params.ownerType !== undefined) {
    predicates.push("owner_type = ?");
    binds.push(params.ownerType);
  }
  if (params.guard) {
    predicates.push(`(${params.guard.sql})`);
    binds.push(...params.guard.binds);
  }
  return db
    .prepare(
      `UPDATE tasks
       SET revision = revision + 1, updated_at = ?
       WHERE ${predicates.join(" AND ")}`,
    )
    .bind(...binds);
}
