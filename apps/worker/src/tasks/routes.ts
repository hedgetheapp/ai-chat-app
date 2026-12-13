import {
  generateUuidV7,
  ScheduledDateSchema,
  type TaskStatus,
  TaskStatusSchema,
  toUtcIsoString,
} from "@ai-chat-app/shared";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../env";
import {
  getTaskListVersion,
  incrementTaskListVersionStatement,
  incrementTaskListVersionsGuardedStatement,
  type SqlGuard,
  selectTaskListVersionStatement,
  type TaskOwnerType,
} from "./list-versions";
import { planInsertionSortOrder, resolveInsertionIndex } from "./sort-order";

export type TaskRouteOptions = {
  now?: () => number;
};

export type TaskRow = {
  id: string;
  owner_type: TaskOwnerType;
  owner_member_id: string | null;
  project_id: string | null;
  title: string;
  description_md: string;
  scheduled_date: string | null;
  sort_order: number;
  status: TaskStatus;
  source_type: "user_manual" | "ai_organized_approved" | "ai_delegated";
  estimated_sec: number | null;
  started_at: string | null;
  ended_at: string | null;
  actual_sec: number | null;
  linked_conversation_id: string | null;
  linked_job_id: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
};

type Input = Record<string, unknown>;
type Detail = { field: string; reason: string };
type VersionRow = { version: number };

const BASE_PATH = "/api/v1/tasks";
const MAX_CREATE_RETRIES = 3;

function validationError(details: Detail[]): never {
  throw new HTTPException(400, {
    res: Response.json({ error: "validation_error", details }, { status: 400 }),
  });
}

function invalid(field: string, reason: string): never {
  return validationError([{ field, reason }]);
}

async function readInput(request: Request): Promise<Input> {
  const value: unknown = await request.json().catch(() => null);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid("body", "expected_object");
  }
  return value as Input;
}

function requiredString(input: Input, field: string): string {
  const value = input[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    return invalid(field, "expected_nonempty_string");
  }
  return value.trim();
}

function optionalString(input: Input, field: string): string | undefined {
  const value = input[field];
  if (value === undefined || typeof value === "string") {
    return value;
  }
  return invalid(field, "expected_string");
}

function optionalNullableId(input: Input, field: string): string | null | undefined {
  const value = input[field];
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return invalid(field, "expected_nonempty_string_or_null");
  }
  return value.trim();
}

function requiredNullableId(input: Input, field: string): string | null {
  const value = input[field];
  if (value === null) {
    return null;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return invalid(field, "expected_nonempty_string_or_null");
  }
  return value.trim();
}

function parseScheduledDate(value: unknown, field: string): string {
  const parsed = ScheduledDateSchema.safeParse(value);
  if (!parsed.success) {
    return invalid(field, "invalid_scheduled_date");
  }
  return parsed.data;
}

function optionalNullableScheduledDate(input: Input, field: string): string | null | undefined {
  const value = input[field];
  if (value === undefined || value === null) {
    return value;
  }
  return parseScheduledDate(value, field);
}

function requiredNullableScheduledDate(input: Input, field: string): string | null {
  const value = input[field];
  if (value === null) {
    return null;
  }
  return parseScheduledDate(value, field);
}

function requiredPositiveInt(input: Input, field: string): number {
  const value = input[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return invalid(field, "expected_positive_integer");
  }
  return value;
}

function requiredNonNegativeInt(input: Input, field: string): number {
  const value = input[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return invalid(field, "expected_nonnegative_integer");
  }
  return value;
}

function optionalNullableNonNegativeInt(input: Input, field: string): number | null | undefined {
  const value = input[field];
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return invalid(field, "expected_nonnegative_integer_or_null");
  }
  return value;
}

function optionalTaskStatus(input: Input, field: string): TaskStatus | undefined {
  const value = input[field];
  if (value === undefined) {
    return undefined;
  }
  const parsed = TaskStatusSchema.safeParse(value);
  if (!parsed.success) {
    return invalid(field, "invalid_task_status");
  }
  return parsed.data;
}

function newId(timestampMs: number): string {
  return generateUuidV7({
    timestampMs,
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
}

async function ensureProjectExists(db: D1Database, projectId: string): Promise<void> {
  const row = await db
    .prepare("SELECT id FROM projects WHERE id = ?")
    .bind(projectId)
    .first<{ id: string }>();
  if (!row) {
    invalid("project_id", "project_not_found");
  }
}

function selectUserTasksForDateStatement(db: D1Database, date: string): D1PreparedStatement {
  return db
    .prepare(
      `SELECT * FROM tasks
       WHERE owner_type = 'user' AND scheduled_date = ?
       ORDER BY sort_order ASC, id ASC`,
    )
    .bind(date);
}

function getTaskById(db: D1Database, id: string): Promise<TaskRow | null> {
  return db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<TaskRow>();
}

function makeVersionGuard(scheduledDate: string, expectedVersion: number): SqlGuard {
  return {
    sql: `COALESCE((SELECT version FROM task_list_versions WHERE owner_type = 'user' AND scheduled_date = ?), 0) = ?`,
    binds: [scheduledDate, expectedVersion],
  };
}

function combineGuards(guards: readonly SqlGuard[]): SqlGuard {
  return {
    sql: guards.map((guard) => `(${guard.sql})`).join(" AND "),
    binds: guards.flatMap((guard) => guard.binds),
  };
}

export function registerTaskRoutes(
  app: Hono<AppEnv>,
  { now = Date.now }: TaskRouteOptions = {},
): void {
  // 1. GET /api/v1/tasks/dates/:date
  app.get(`${BASE_PATH}/dates/:date`, async (c) => {
    const date = parseScheduledDate(c.req.param("date"), "date");
    const db = c.env.APP_DB;
    const [tasksResult, versionResult] = await db.batch([
      selectUserTasksForDateStatement(db, date),
      selectTaskListVersionStatement(db, "user", date),
    ]);
    const tasks = (tasksResult?.results ?? []) as TaskRow[];
    const versionRow = versionResult?.results[0] as VersionRow | undefined;
    return c.json({
      date,
      list_version: versionRow?.version ?? 0,
      tasks,
    });
  });

  // 2. GET /api/v1/tasks/undated
  app.get(`${BASE_PATH}/undated`, async (c) => {
    const db = c.env.APP_DB;
    const [tasksResult, existsResult] = await db.batch([
      db.prepare(
        `SELECT * FROM tasks
         WHERE owner_type = 'user' AND scheduled_date IS NULL
         ORDER BY created_at ASC, id ASC`,
      ),
      db.prepare(`SELECT EXISTS (SELECT 1 FROM tasks WHERE owner_type = 'user') AS has_any`),
    ]);
    const tasks = (tasksResult?.results ?? []) as TaskRow[];
    const existsRow = existsResult?.results[0] as { has_any: number } | undefined;
    return c.json({
      tasks,
      has_any_tasks: Boolean(existsRow?.has_any),
    });
  });

  // 3. POST /api/v1/tasks
  app.post(BASE_PATH, async (c) => {
    const input = await readInput(c.req.raw);
    const title = requiredString(input, "title");
    const descriptionMd = optionalString(input, "description_md") ?? "";
    const projectId = optionalNullableId(input, "project_id") ?? null;
    const scheduledDate = optionalNullableScheduledDate(input, "scheduled_date") ?? null;
    const estimatedSec = optionalNullableNonNegativeInt(input, "estimated_sec") ?? null;
    const beforeTaskId = optionalNullableId(input, "before_task_id");
    const afterTaskId = optionalNullableId(input, "after_task_id");
    const hasExplicitPosition = beforeTaskId !== undefined || afterTaskId !== undefined;

    if (
      scheduledDate === null &&
      (typeof beforeTaskId === "string" || typeof afterTaskId === "string")
    ) {
      return invalid("scheduled_date", "position_requires_scheduled_date");
    }

    const db = c.env.APP_DB;
    if (projectId !== null) {
      await ensureProjectExists(db, projectId);
    }

    const timestampMs = now();
    const nowIso = toUtcIsoString(timestampMs);
    const taskId = newId(timestampMs);

    if (scheduledDate === null) {
      const created = await db
        .prepare(
          `INSERT INTO tasks (
             id, owner_type, owner_member_id, project_id, title, description_md,
             scheduled_date, sort_order, status, source_type, estimated_sec,
             revision, created_at, updated_at
           )
           VALUES (?, 'user', NULL, ?, ?, ?, NULL, 0, 'todo', 'user_manual', ?, 1, ?, ?)
           RETURNING *`,
        )
        .bind(taskId, projectId, title, descriptionMd, estimatedSec, nowIso, nowIso)
        .first<TaskRow>();
      if (!created) {
        throw new Error("Task insert returned no row");
      }
      return c.json({ task: created, list_version: null }, 201);
    }

    for (let attempt = 0; attempt < MAX_CREATE_RETRIES; attempt += 1) {
      const [tasksResult, versionResult] = await db.batch([
        selectUserTasksForDateStatement(db, scheduledDate),
        selectTaskListVersionStatement(db, "user", scheduledDate),
      ]);
      const dateTasks = (tasksResult?.results ?? []) as TaskRow[];
      const currentVersion = (versionResult?.results[0] as VersionRow | undefined)?.version ?? 0;

      const insertIndex = hasExplicitPosition
        ? resolveInsertionIndex(dateTasks, beforeTaskId ?? null, afterTaskId ?? null)
        : dateTasks.length;

      if (insertIndex === null) {
        return c.json(
          {
            error: "stale_state",
            reason: "invalid_position",
            current: { list_version: currentVersion },
          },
          409,
        );
      }

      const plan = planInsertionSortOrder(dateTasks, insertIndex);
      const versionGuard = makeVersionGuard(scheduledDate, currentVersion);
      const statements: D1PreparedStatement[] = [
        ...plan.renumberUpdates.map((row) =>
          db
            .prepare(
              `UPDATE tasks
               SET sort_order = ?, revision = revision + 1, updated_at = ?
               WHERE id = ? AND owner_type = 'user' AND scheduled_date = ? AND revision = ?
                 AND (${versionGuard.sql})`,
            )
            .bind(
              row.sort_order,
              nowIso,
              row.id,
              scheduledDate,
              row.revision,
              ...versionGuard.binds,
            ),
        ),
        db
          .prepare(
            `INSERT INTO tasks (
               id, owner_type, owner_member_id, project_id, title, description_md,
               scheduled_date, sort_order, status, source_type, estimated_sec,
               revision, created_at, updated_at
             )
             SELECT ?, 'user', NULL, ?, ?, ?, ?, ?, 'todo', 'user_manual', ?, 1, ?, ?
             WHERE ${versionGuard.sql}
             RETURNING *`,
          )
          .bind(
            taskId,
            projectId,
            title,
            descriptionMd,
            scheduledDate,
            plan.sortOrder,
            estimatedSec,
            nowIso,
            nowIso,
            ...versionGuard.binds,
          ),
        incrementTaskListVersionStatement(db, "user", scheduledDate, versionGuard),
      ];

      const results = await db.batch(statements);
      const insertResult = results[plan.renumberUpdates.length];
      const created = insertResult?.results[0] as TaskRow | undefined;
      if (created) {
        return c.json({ task: created, list_version: currentVersion + 1 }, 201);
      }
    }

    return c.json({ error: "stale_state" }, 409);
  });

  // 4. PATCH /api/v1/tasks/:id
  app.patch(`${BASE_PATH}/:id`, async (c) => {
    const id = c.req.param("id");
    const input = await readInput(c.req.raw);
    const expectedRevision = requiredPositiveInt(input, "expected_revision");
    const title = input.title === undefined ? undefined : requiredString(input, "title");
    const descriptionMd = optionalString(input, "description_md");
    const projectId = optionalNullableId(input, "project_id");
    const estimatedSec = optionalNullableNonNegativeInt(input, "estimated_sec");
    const status = optionalTaskStatus(input, "status");

    const db = c.env.APP_DB;
    if (typeof projectId === "string") {
      await ensureProjectExists(db, projectId);
    }

    const current = await getTaskById(db, id);
    if (!current) {
      return c.json({ error: "not_found" }, 404);
    }
    if (current.owner_type !== "user") {
      return c.json({ error: "ai_task_not_editable" }, 409);
    }
    if (current.revision !== expectedRevision) {
      return c.json({ error: "stale_state", current }, 409);
    }

    const updates: [string, string | number | null][] = [];
    if (title !== undefined && title !== current.title) {
      updates.push(["title", title]);
    }
    if (descriptionMd !== undefined && descriptionMd !== current.description_md) {
      updates.push(["description_md", descriptionMd]);
    }
    if (projectId !== undefined && projectId !== current.project_id) {
      updates.push(["project_id", projectId]);
    }
    if (estimatedSec !== undefined && estimatedSec !== current.estimated_sec) {
      updates.push(["estimated_sec", estimatedSec]);
    }
    if (status !== undefined && status !== current.status) {
      updates.push(["status", status]);
    }

    if (updates.length === 0) {
      const listVersion =
        current.scheduled_date !== null
          ? await getTaskListVersion(db, "user", current.scheduled_date)
          : null;
      return c.json({ task: current, list_version: listVersion });
    }

    const nowIso = toUtcIsoString(now());
    const setSql = [
      ...updates.map(([col]) => `${col} = ?`),
      "revision = revision + 1",
      "updated_at = ?",
    ].join(", ");
    const setBinds = [...updates.map(([, val]) => val), nowIso];

    if (current.scheduled_date !== null) {
      const taskGuard: SqlGuard = {
        sql: `EXISTS (
          SELECT 1 FROM tasks
          WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date = ?
        )`,
        binds: [id, expectedRevision, current.scheduled_date],
      };
      const results = await db.batch([
        incrementTaskListVersionStatement(db, "user", current.scheduled_date, taskGuard),
        db
          .prepare(
            `UPDATE tasks SET ${setSql}
             WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date = ?
             RETURNING *`,
          )
          .bind(...setBinds, id, expectedRevision, current.scheduled_date),
        selectTaskListVersionStatement(db, "user", current.scheduled_date),
      ]);
      const updated = results[1]?.results[0] as TaskRow | undefined;
      if (updated) {
        const versionRow = results[2]?.results[0] as VersionRow | undefined;
        return c.json({ task: updated, list_version: versionRow?.version ?? 0 });
      }
    } else {
      const updated = await db
        .prepare(
          `UPDATE tasks SET ${setSql}
           WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date IS NULL
           RETURNING *`,
        )
        .bind(...setBinds, id, expectedRevision)
        .first<TaskRow>();
      if (updated) {
        return c.json({ task: updated, list_version: null });
      }
    }

    const latest = await getTaskById(db, id);
    if (!latest) {
      return c.json({ error: "not_found" }, 404);
    }
    if (latest.owner_type !== "user") {
      return c.json({ error: "ai_task_not_editable" }, 409);
    }
    return c.json({ error: "stale_state", current: latest }, 409);
  });

  // 5. POST /api/v1/tasks/:id/move-date
  app.post(`${BASE_PATH}/:id/move-date`, async (c) => {
    const id = c.req.param("id");
    const input = await readInput(c.req.raw);
    const expectedRevision = requiredPositiveInt(input, "expected_revision");
    const fromDate = requiredNullableScheduledDate(input, "from_date");
    const toDate = requiredNullableScheduledDate(input, "to_date");
    const fromListVersion =
      fromDate !== null
        ? requiredNonNegativeInt(input, "from_list_version")
        : optionalNullableNonNegativeInt(input, "from_list_version");
    const toListVersion =
      toDate !== null
        ? requiredNonNegativeInt(input, "to_list_version")
        : optionalNullableNonNegativeInt(input, "to_list_version");
    const beforeTaskId = optionalNullableId(input, "before_task_id");
    const afterTaskId = optionalNullableId(input, "after_task_id");
    const hasExplicitPosition = beforeTaskId !== undefined || afterTaskId !== undefined;

    if (toDate === null && (typeof beforeTaskId === "string" || typeof afterTaskId === "string")) {
      return invalid("to_date", "position_requires_to_date");
    }

    const db = c.env.APP_DB;

    const loadSnapshot = async () => {
      const stmts: D1PreparedStatement[] = [
        db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id),
      ];
      let fromVerIdx = -1;
      let toVerIdx = -1;
      let toTasksIdx = -1;

      if (fromDate !== null) {
        fromVerIdx = stmts.length;
        stmts.push(selectTaskListVersionStatement(db, "user", fromDate));
      }
      if (toDate !== null) {
        toVerIdx = stmts.length;
        stmts.push(selectTaskListVersionStatement(db, "user", toDate));
        toTasksIdx = stmts.length;
        stmts.push(selectUserTasksForDateStatement(db, toDate));
      }

      const results = await db.batch(stmts);
      const task = (results[0]?.results[0] as TaskRow | undefined) ?? null;
      const actualFromVersion =
        fromVerIdx === -1
          ? null
          : ((results[fromVerIdx]?.results[0] as VersionRow | undefined)?.version ?? 0);
      const actualToVersion =
        toVerIdx === -1
          ? null
          : ((results[toVerIdx]?.results[0] as VersionRow | undefined)?.version ?? 0);
      const toDateTasks =
        toTasksIdx === -1 ? [] : ((results[toTasksIdx]?.results ?? []) as TaskRow[]);
      return { task, actualFromVersion, actualToVersion, toDateTasks };
    };

    const snapshot = await loadSnapshot();
    const { task, actualFromVersion, actualToVersion, toDateTasks } = snapshot;

    if (!task) {
      return c.json({ error: "not_found" }, 404);
    }
    if (task.owner_type !== "user") {
      return c.json({ error: "ai_task_not_editable" }, 409);
    }

    const currentSnapshot = {
      task,
      from_list_version: actualFromVersion,
      to_list_version: actualToVersion,
    };

    if (
      task.scheduled_date !== fromDate ||
      task.revision !== expectedRevision ||
      (fromDate !== null && actualFromVersion !== fromListVersion) ||
      (toDate !== null && actualToVersion !== toListVersion)
    ) {
      return c.json({ error: "stale_state", current: currentSnapshot }, 409);
    }

    if (fromDate === toDate) {
      return c.json({
        task,
        from_list_version: actualFromVersion,
        to_list_version: actualToVersion,
      });
    }

    let sortOrder = 0;
    let renumberUpdates: { id: string; revision: number; sort_order: number }[] = [];

    if (toDate !== null) {
      const insertIndex = hasExplicitPosition
        ? resolveInsertionIndex(toDateTasks, beforeTaskId ?? null, afterTaskId ?? null)
        : toDateTasks.length;
      if (insertIndex === null) {
        return c.json(
          { error: "stale_state", reason: "invalid_position", current: currentSnapshot },
          409,
        );
      }
      const plan = planInsertionSortOrder(toDateTasks, insertIndex);
      sortOrder = plan.sortOrder;
      renumberUpdates = plan.renumberUpdates;
    }

    const nowIso = toUtcIsoString(now());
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
      binds: [id, expectedRevision, fromDate],
    };
    const siblingGuard = combineGuards([preTaskGuard, combinedVersionGuard]);

    const postTaskGuard: SqlGuard = {
      sql: `EXISTS (
        SELECT 1 FROM tasks
        WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date IS ?
      )`,
      binds: [id, expectedRevision + 1, toDate],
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
          id,
          expectedRevision,
          fromDate,
          ...combinedVersionGuard.binds,
        ),
      incrementTaskListVersionsGuardedStatement(db, "user", affectedDates, postGuard),
    ];

    const results = await db.batch(statements);
    const updated = results[renumberUpdates.length]?.results[0] as TaskRow | undefined;
    if (updated) {
      return c.json({
        task: updated,
        from_list_version: actualFromVersion !== null ? actualFromVersion + 1 : null,
        to_list_version: actualToVersion !== null ? actualToVersion + 1 : null,
      });
    }

    const latest = await loadSnapshot();
    if (!latest.task) {
      return c.json({ error: "not_found" }, 404);
    }
    if (latest.task.owner_type !== "user") {
      return c.json({ error: "ai_task_not_editable" }, 409);
    }
    return c.json(
      {
        error: "stale_state",
        current: {
          task: latest.task,
          from_list_version: latest.actualFromVersion,
          to_list_version: latest.actualToVersion,
        },
      },
      409,
    );
  });

  // 6. POST /api/v1/tasks/:id/reorder
  app.post(`${BASE_PATH}/:id/reorder`, async (c) => {
    const id = c.req.param("id");
    const input = await readInput(c.req.raw);
    const expectedRevision = requiredPositiveInt(input, "expected_revision");
    const scheduledDate = parseScheduledDate(input.scheduled_date, "scheduled_date");
    const expectedListVersion = requiredNonNegativeInt(input, "expected_list_version");
    const beforeTaskId = requiredNullableId(input, "before_task_id");
    const afterTaskId = requiredNullableId(input, "after_task_id");

    const db = c.env.APP_DB;

    const loadSnapshot = async () => {
      const [taskResult, dateTasksResult, versionResult] = await db.batch([
        db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id),
        selectUserTasksForDateStatement(db, scheduledDate),
        selectTaskListVersionStatement(db, "user", scheduledDate),
      ]);
      const task = (taskResult?.results[0] as TaskRow | undefined) ?? null;
      const dateTasks = (dateTasksResult?.results ?? []) as TaskRow[];
      const actualVersion = (versionResult?.results[0] as VersionRow | undefined)?.version ?? 0;
      return { task, dateTasks, actualVersion };
    };

    const { task, dateTasks, actualVersion } = await loadSnapshot();
    if (!task) {
      return c.json({ error: "not_found" }, 404);
    }
    if (task.owner_type !== "user") {
      return c.json({ error: "ai_task_not_editable" }, 409);
    }

    const currentSnapshot = { task, list_version: actualVersion };
    if (
      task.scheduled_date !== scheduledDate ||
      task.revision !== expectedRevision ||
      actualVersion !== expectedListVersion
    ) {
      return c.json({ error: "stale_state", current: currentSnapshot }, 409);
    }

    if (beforeTaskId === id || afterTaskId === id) {
      return c.json(
        { error: "stale_state", reason: "invalid_position", current: currentSnapshot },
        409,
      );
    }

    const currentIndex = dateTasks.findIndex((row) => row.id === id);
    if (currentIndex === -1) {
      return c.json({ error: "stale_state", current: currentSnapshot }, 409);
    }

    const others = dateTasks.filter((row) => row.id !== id);
    const insertIndex = resolveInsertionIndex(others, beforeTaskId, afterTaskId);
    if (insertIndex === null) {
      return c.json(
        { error: "stale_state", reason: "invalid_position", current: currentSnapshot },
        409,
      );
    }

    // 移動前と同じ位置への確定は変更なし（sort_order・revision・一覧版を進めない、B2 §4.1 補強反映）
    if (insertIndex === currentIndex) {
      return c.json({ task, list_version: actualVersion });
    }

    const plan = planInsertionSortOrder(others, insertIndex);
    const nowIso = toUtcIsoString(now());
    const versionGuard = makeVersionGuard(scheduledDate, actualVersion);

    const preTaskGuard: SqlGuard = {
      sql: `EXISTS (
        SELECT 1 FROM tasks
        WHERE id = ? AND owner_type = 'user' AND scheduled_date = ? AND revision = ?
      )`,
      binds: [id, scheduledDate, expectedRevision],
    };
    const siblingGuard = combineGuards([preTaskGuard, versionGuard]);

    const postTaskGuard: SqlGuard = {
      sql: `EXISTS (
        SELECT 1 FROM tasks
        WHERE id = ? AND owner_type = 'user' AND scheduled_date = ? AND revision = ?
      )`,
      binds: [id, scheduledDate, expectedRevision + 1],
    };
    const postGuard = combineGuards([postTaskGuard, versionGuard]);

    const statements: D1PreparedStatement[] = [
      ...plan.renumberUpdates.map((row) =>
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
        .bind(plan.sortOrder, nowIso, id, scheduledDate, expectedRevision, ...versionGuard.binds),
      incrementTaskListVersionStatement(db, "user", scheduledDate, postGuard),
    ];

    const results = await db.batch(statements);
    const updated = results[plan.renumberUpdates.length]?.results[0] as TaskRow | undefined;
    if (updated) {
      return c.json({ task: updated, list_version: actualVersion + 1 });
    }

    const latest = await loadSnapshot();
    if (!latest.task) {
      return c.json({ error: "not_found" }, 404);
    }
    if (latest.task.owner_type !== "user") {
      return c.json({ error: "ai_task_not_editable" }, 409);
    }
    return c.json(
      { error: "stale_state", current: { task: latest.task, list_version: latest.actualVersion } },
      409,
    );
  });
}
