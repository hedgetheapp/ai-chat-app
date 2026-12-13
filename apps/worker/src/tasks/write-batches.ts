import { EXP_REWARDS } from "@ai-chat-app/shared";
import { buildExpCreditStatements } from "../exp";
import {
  incrementTaskListVersionStatement,
  incrementTaskListVersionsGuardedStatement,
  type SqlGuard,
  selectTaskListVersionStatement,
} from "./list-versions";
import type { RenumberUpdate } from "./sort-order";

export function makeVersionGuard(scheduledDate: string, expectedVersion: number): SqlGuard {
  return {
    sql: `COALESCE((SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?), 0) = ?`,
    binds: [scheduledDate, expectedVersion],
  };
}

export function combineGuards(guards: readonly SqlGuard[]): SqlGuard {
  return {
    sql: guards.map((guard) => `(${guard.sql})`).join(" AND "),
    binds: guards.flatMap((guard) => guard.binds),
  };
}

export type PatchFieldUpdate = readonly [
  column: "title" | "description_md" | "project_id" | "estimated_sec" | "status",
  value: string | number | null,
];

export type PatchWriteBatchParams = {
  taskId: string;
  scheduledDate: string;
  expectedRevision: number;
  updates: readonly PatchFieldUpdate[];
  nowIso: string;
  doneTransitionUserId?: string;
};

export type PatchWriteBatch = {
  statements: D1PreparedStatement[];
  taskResultIndex: number;
  versionResultIndex: number;
};

/**
 * 日付ありタスクの PATCH 書き込みバッチを構築する。
 * 対象行の revision・owner_type・scheduled_date が一致する場合のみ一覧版加算と更新を行う。
 */
export function buildPatchWriteBatch(
  db: D1Database,
  params: PatchWriteBatchParams,
): PatchWriteBatch {
  const { taskId, scheduledDate, expectedRevision, updates, nowIso, doneTransitionUserId } = params;
  if (updates.length === 0) {
    throw new RangeError("updates must not be empty");
  }
  const setSql = [
    ...updates.map(([col]) => `${col} = ?`),
    "revision = revision + 1",
    "updated_at = ?",
  ].join(", ");
  const setBinds = [...updates.map(([, val]) => val), nowIso];

  const taskGuard: SqlGuard = {
    sql: `EXISTS (
      SELECT 1 FROM tasks
      WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date = ?
    )`,
    binds: [taskId, expectedRevision, scheduledDate],
  };

  const expStatements = doneTransitionUserId
    ? buildExpCreditStatements(
        db,
        [
          {
            target_type: "user",
            target_id: doneTransitionUserId,
            event_type: "task_completed",
            exp_delta: EXP_REWARDS.taskCompleted,
            source_ref_type: "task",
            source_ref_id: taskId,
          },
        ],
        nowIso,
        taskGuard,
      )
    : [];

  const statements: D1PreparedStatement[] = [
    incrementTaskListVersionStatement(db, "user", scheduledDate, taskGuard),
    ...expStatements,
    db
      .prepare(
        `UPDATE tasks SET ${setSql}
         WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date = ?
         RETURNING *`,
      )
      .bind(...setBinds, taskId, expectedRevision, scheduledDate),
    selectTaskListVersionStatement(db, "user", scheduledDate),
  ];

  return {
    statements,
    taskResultIndex: 1 + expStatements.length,
    versionResultIndex: 2 + expStatements.length,
  };
}

export type MoveDateWriteBatchParams = {
  taskId: string;
  expectedRevision: number;
  fromDate: string | null;
  toDate: string | null;
  actualFromVersion: number | null;
  actualToVersion: number | null;
  sortOrder: number;
  renumberUpdates: readonly RenumberUpdate[];
  nowIso: string;
};

export type MoveDateWriteBatch = {
  statements: D1PreparedStatement[];
  taskResultIndex: number;
};

/**
 * 日付移動の書き込みバッチを構築する。
 * 移動先再採番・対象タスク更新・関係する全日付の一覧版加算を単一バッチに収める。
 */
export function buildMoveDateWriteBatch(
  db: D1Database,
  params: MoveDateWriteBatchParams,
): MoveDateWriteBatch {
  const {
    taskId,
    expectedRevision,
    fromDate,
    toDate,
    actualFromVersion,
    actualToVersion,
    sortOrder,
    renumberUpdates,
    nowIso,
  } = params;

  const versionGuards: SqlGuard[] = [];
  const affectedDates: string[] = [];
  if (fromDate !== null && actualFromVersion !== null) {
    versionGuards.push(makeVersionGuard(fromDate, actualFromVersion));
    affectedDates.push(fromDate);
  }
  if (toDate !== null && actualToVersion !== null) {
    versionGuards.push(makeVersionGuard(toDate, actualToVersion));
    affectedDates.push(toDate);
  }
  const combinedVersionGuard = combineGuards(versionGuards);

  const preTaskGuard: SqlGuard = {
    sql: `EXISTS (
      SELECT 1 FROM tasks
      WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date IS ?
    )`,
    binds: [taskId, expectedRevision, fromDate],
  };
  const siblingGuard = combineGuards([preTaskGuard, combinedVersionGuard]);

  const postTaskGuard: SqlGuard = {
    sql: `EXISTS (
      SELECT 1 FROM tasks
      WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date IS ?
    )`,
    binds: [taskId, expectedRevision + 1, toDate],
  };
  const postGuard = combineGuards([postTaskGuard, combinedVersionGuard]);

  const statements: D1PreparedStatement[] = [
    ...renumberUpdates.map((row) =>
      db
        .prepare(
          `UPDATE tasks
           SET sort_order = ?, revision = revision + 1, updated_at = ?
           WHERE id = ? AND owner_type = 'user' AND scheduled_date = ? AND revision = ?
             AND (${siblingGuard.sql})`,
        )
        .bind(row.sort_order, nowIso, row.id, toDate, row.revision, ...siblingGuard.binds),
    ),
    db
      .prepare(
        `UPDATE tasks
         SET scheduled_date = ?, sort_order = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date IS ?
           AND (${combinedVersionGuard.sql})
         RETURNING *`,
      )
      .bind(
        toDate,
        sortOrder,
        nowIso,
        taskId,
        expectedRevision,
        fromDate,
        ...combinedVersionGuard.binds,
      ),
    incrementTaskListVersionsGuardedStatement(db, "user", affectedDates, postGuard),
  ];

  return {
    statements,
    taskResultIndex: renumberUpdates.length,
  };
}

export type ReorderWriteBatchParams = {
  taskId: string;
  scheduledDate: string;
  expectedRevision: number;
  actualVersion: number;
  sortOrder: number;
  renumberUpdates: readonly RenumberUpdate[];
  nowIso: string;
};

export type ReorderWriteBatch = {
  statements: D1PreparedStatement[];
  taskResultIndex: number;
};

/**
 * 同日並び替えの書き込みバッチを構築する。
 * 再採番・対象タスク更新・一覧版加算を単一バッチに収める。
 */
export function buildReorderWriteBatch(
  db: D1Database,
  params: ReorderWriteBatchParams,
): ReorderWriteBatch {
  const {
    taskId,
    scheduledDate,
    expectedRevision,
    actualVersion,
    sortOrder,
    renumberUpdates,
    nowIso,
  } = params;

  const versionGuard = makeVersionGuard(scheduledDate, actualVersion);

  const preTaskGuard: SqlGuard = {
    sql: `EXISTS (
      SELECT 1 FROM tasks
      WHERE id = ? AND owner_type = 'user' AND scheduled_date = ? AND revision = ?
    )`,
    binds: [taskId, scheduledDate, expectedRevision],
  };
  const siblingGuard = combineGuards([preTaskGuard, versionGuard]);

  const postTaskGuard: SqlGuard = {
    sql: `EXISTS (
      SELECT 1 FROM tasks
      WHERE id = ? AND owner_type = 'user' AND scheduled_date = ? AND revision = ?
    )`,
    binds: [taskId, scheduledDate, expectedRevision + 1],
  };
  const postGuard = combineGuards([postTaskGuard, versionGuard]);

  const statements: D1PreparedStatement[] = [
    ...renumberUpdates.map((row) =>
      db
        .prepare(
          `UPDATE tasks
           SET sort_order = ?, revision = revision + 1, updated_at = ?
           WHERE id = ? AND owner_type = 'user' AND scheduled_date = ? AND revision = ?
             AND (${siblingGuard.sql})`,
        )
        .bind(row.sort_order, nowIso, row.id, scheduledDate, row.revision, ...siblingGuard.binds),
    ),
    db
      .prepare(
        `UPDATE tasks
         SET sort_order = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND owner_type = 'user' AND scheduled_date = ? AND revision = ?
           AND (${versionGuard.sql})
         RETURNING *`,
      )
      .bind(sortOrder, nowIso, taskId, scheduledDate, expectedRevision, ...versionGuard.binds),
    incrementTaskListVersionStatement(db, "user", scheduledDate, postGuard),
  ];

  return {
    statements,
    taskResultIndex: renumberUpdates.length,
  };
}
