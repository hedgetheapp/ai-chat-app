import {
  defaultWebCryptoSha256Hex,
  EXP_REWARDS,
  generateUuidV7,
  ScheduledDateSchema,
  type TaskStatus,
  TaskStatusSchema,
  toUtcIsoString,
} from "@ai-chat-app/shared";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../env";
import { buildExpCreditStatements } from "../exp";
import {
  incrementTaskListVersionStatement,
  selectTaskListVersionStatement,
  type TaskOwnerType,
} from "./list-versions";
import { planInsertionSortOrder, resolveInsertionIndex } from "./sort-order";
import {
  buildMoveDateWriteBatch,
  buildPatchWriteBatch,
  buildReorderWriteBatch,
  makeVersionGuard,
  type PatchFieldUpdate,
} from "./write-batches";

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
type TaskWithListVersionRow = TaskRow & { current_list_version: number | null };
type SavedOperation = {
  request_fingerprint: string;
  response_json: string;
};

const BASE_PATH = "/api/v1/tasks";
// 日付ありタスク追加時の版競合に対する最大試行回数（初回を含む最大3回試行）
const MAX_CREATE_ATTEMPTS = 3;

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

async function getTaskWithListVersion(
  db: D1Database,
  id: string,
): Promise<{ task: TaskRow; listVersion: number | null } | null> {
  const row = await db
    .prepare(
      `SELECT
         t.*,
         CASE
           WHEN t.scheduled_date IS NULL THEN NULL
           ELSE COALESCE(v.version, 0)
         END AS current_list_version
       FROM tasks t
       LEFT JOIN task_list_versions v
         ON v.owner_type = t.owner_type
        AND v.scheduled_date = t.scheduled_date
       WHERE t.id = ?`,
    )
    .bind(id)
    .first<TaskWithListVersionRow>();
  if (!row) {
    return null;
  }
  const { current_list_version: listVersion, ...task } = row;
  return { task, listVersion };
}

function getOperation(
  db: D1Database,
  appUserId: string,
  operationId: string,
): Promise<SavedOperation | null> {
  return db
    .prepare(
      `SELECT request_fingerprint, response_json FROM operations
       WHERE app_user_id = ? AND operation_id = ?`,
    )
    .bind(appUserId, operationId)
    .first<SavedOperation>();
}

function jsonResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function replayOperation(operation: SavedOperation, fingerprint: string): Response {
  if (operation.request_fingerprint !== fingerprint) {
    return Response.json({ error: "fingerprint_mismatch" }, { status: 409 });
  }
  return jsonResponse(operation.response_json, 200);
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /UNIQUE constraint failed|SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)/i.test(error.message)
  );
}

function buildCreatedTaskRow(params: {
  id: string;
  projectId: string | null;
  title: string;
  descriptionMd: string;
  scheduledDate: string | null;
  sortOrder: number;
  estimatedSec: number | null;
  nowIso: string;
}): TaskRow {
  return {
    id: params.id,
    owner_type: "user",
    owner_member_id: null,
    project_id: params.projectId,
    title: params.title,
    description_md: params.descriptionMd,
    scheduled_date: params.scheduledDate,
    sort_order: params.sortOrder,
    status: "todo",
    source_type: "user_manual",
    estimated_sec: params.estimatedSec,
    started_at: null,
    ended_at: null,
    actual_sec: null,
    linked_conversation_id: null,
    linked_job_id: null,
    revision: 1,
    created_at: params.nowIso,
    updated_at: params.nowIso,
  };
}

export function registerTaskRoutes(
  app: Hono<AppEnv>,
  { now = Date.now }: TaskRouteOptions = {},
): void {
  // Read-only task candidates for document links. The authenticated app owns one task space.
  app.get(`${BASE_PATH}/candidates`, async (c) => {
    const result = await c.env.APP_DB.prepare(
      `SELECT id, title, owner_type, owner_member_id, project_id, status, scheduled_date, revision
       FROM tasks ORDER BY created_at DESC, id ASC`,
    ).all<
      Pick<
        TaskRow,
        | "id"
        | "title"
        | "owner_type"
        | "owner_member_id"
        | "project_id"
        | "status"
        | "scheduled_date"
        | "revision"
      >
    >();
    return c.json({ tasks: result.results ?? [] });
  });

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
    const operationId = requiredString(input, "operation_id");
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
    const appUserId = c.get("appUserId");
    const fingerprint = await defaultWebCryptoSha256Hex(
      JSON.stringify({
        title,
        description_md: descriptionMd,
        project_id: projectId,
        scheduled_date: scheduledDate,
        estimated_sec: estimatedSec,
        before_task_id: beforeTaskId,
        after_task_id: afterTaskId,
      }),
    );

    const existing = await getOperation(db, appUserId, operationId);
    if (existing) {
      return replayOperation(existing, fingerprint);
    }

    if (projectId !== null) {
      await ensureProjectExists(db, projectId);
    }

    const timestampMs = now();
    const nowIso = toUtcIsoString(timestampMs);
    const taskId = newId(timestampMs);

    if (scheduledDate === null) {
      const responseJson = JSON.stringify({
        task: buildCreatedTaskRow({
          id: taskId,
          projectId,
          title,
          descriptionMd,
          scheduledDate: null,
          sortOrder: 0,
          estimatedSec,
          nowIso,
        }),
        list_version: null,
      });

      try {
        const results = await db.batch([
          db
            .prepare(
              `INSERT INTO tasks (
                 id, owner_type, owner_member_id, project_id, title, description_md,
                 scheduled_date, sort_order, status, source_type, estimated_sec,
                 revision, created_at, updated_at
               )
               VALUES (?, 'user', NULL, ?, ?, ?, NULL, 0, 'todo', 'user_manual', ?, 1, ?, ?)
               RETURNING *`,
            )
            .bind(taskId, projectId, title, descriptionMd, estimatedSec, nowIso, nowIso),
          db
            .prepare(
              `INSERT INTO operations (
                 app_user_id, operation_id, command_type, request_fingerprint,
                 response_json, created_at
               )
               VALUES (?, ?, 'create_task', ?, ?, ?)`,
            )
            .bind(appUserId, operationId, fingerprint, responseJson, nowIso),
        ]);
        const created = results[0]?.results[0] as TaskRow | undefined;
        if (!created) {
          throw new Error("Task insert returned no row");
        }
        return jsonResponse(responseJson, 201);
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          const winner = await getOperation(db, appUserId, operationId);
          if (winner) {
            return replayOperation(winner, fingerprint);
          }
        }
        throw error;
      }
    }

    for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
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
        // 勝者自身の正常な挿入によって元の位置指定が無効化されることがあるため、先に勝者を確認する。
        const winner = await getOperation(db, appUserId, operationId);
        if (winner) {
          return replayOperation(winner, fingerprint);
        }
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
      const nextListVersion = currentVersion + 1;
      const responseJson = JSON.stringify({
        task: buildCreatedTaskRow({
          id: taskId,
          projectId,
          title,
          descriptionMd,
          scheduledDate,
          sortOrder: plan.sortOrder,
          estimatedSec,
          nowIso,
        }),
        list_version: nextListVersion,
      });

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
        db
          .prepare(
            `INSERT INTO operations (
               app_user_id, operation_id, command_type, request_fingerprint,
               response_json, created_at
             )
             SELECT ?, ?, 'create_task', ?, ?, ?
             WHERE ${versionGuard.sql}`,
          )
          .bind(appUserId, operationId, fingerprint, responseJson, nowIso, ...versionGuard.binds),
        incrementTaskListVersionStatement(db, "user", scheduledDate, versionGuard),
      ];

      let results: D1Result[];
      try {
        results = await db.batch(statements);
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          const winner = await getOperation(db, appUserId, operationId);
          if (winner) {
            return replayOperation(winner, fingerprint);
          }
        }
        throw error;
      }

      const insertResult = results[plan.renumberUpdates.length];
      const created = insertResult?.results[0] as TaskRow | undefined;
      if (created) {
        return jsonResponse(responseJson, 201);
      }

      // 版ガード不成立時は、最終試行を含めて毎回同一 operation の勝者を確認する。
      const winner = await getOperation(db, appUserId, operationId);
      if (winner) {
        return replayOperation(winner, fingerprint);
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

    const initial = await getTaskWithListVersion(db, id);
    if (!initial) {
      return c.json({ error: "not_found" }, 404);
    }
    const { task: current, listVersion: currentListVersion } = initial;
    if (current.owner_type !== "user") {
      return c.json({ error: "ai_task_not_editable" }, 409);
    }
    if (current.revision !== expectedRevision) {
      return c.json({ error: "stale_state", current }, 409);
    }

    const updates: PatchFieldUpdate[] = [];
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
      return c.json({ task: current, list_version: currentListVersion });
    }

    const nowIso = toUtcIsoString(now());
    const transitionsToDone = status === "done" && current.status !== "done";
    const doneTransitionUserId = transitionsToDone ? c.get("appUserId") : undefined;

    if (current.scheduled_date !== null) {
      const batch = buildPatchWriteBatch(db, {
        taskId: id,
        scheduledDate: current.scheduled_date,
        expectedRevision,
        updates,
        nowIso,
        doneTransitionUserId,
      });
      const results = await db.batch(batch.statements);
      const updated = results[batch.taskResultIndex]?.results[0] as TaskRow | undefined;
      if (updated) {
        const versionRow = results[batch.versionResultIndex]?.results[0] as VersionRow | undefined;
        return c.json({ task: updated, list_version: versionRow?.version ?? 0 });
      }
    } else {
      const setSql = [
        ...updates.map(([col]) => `${col} = ?`),
        "revision = revision + 1",
        "updated_at = ?",
      ].join(", ");
      const setBinds = [...updates.map(([, val]) => val), nowIso];
      const taskGuard = {
        sql: `EXISTS (
          SELECT 1 FROM tasks
          WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date IS NULL
        )`,
        binds: [id, expectedRevision],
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
                source_ref_id: id,
              },
            ],
            nowIso,
            taskGuard,
          )
        : [];
      const results = await db.batch([
        ...expStatements,
        db
          .prepare(
            `UPDATE tasks SET ${setSql}
             WHERE id = ? AND owner_type = 'user' AND revision = ? AND scheduled_date IS NULL
             RETURNING *`,
          )
          .bind(...setBinds, id, expectedRevision),
      ]);
      const updated = results.at(-1)?.results[0] as TaskRow | undefined;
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
    if (fromDate === toDate && hasExplicitPosition) {
      return invalid("to_date", "same_date_position_use_reorder");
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
    const batch = buildMoveDateWriteBatch(db, {
      taskId: id,
      expectedRevision,
      fromDate,
      toDate,
      actualFromVersion,
      actualToVersion,
      sortOrder,
      renumberUpdates,
      nowIso,
    });

    const results = await db.batch(batch.statements);
    const updated = results[batch.taskResultIndex]?.results[0] as TaskRow | undefined;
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
    const batch = buildReorderWriteBatch(db, {
      taskId: id,
      scheduledDate,
      expectedRevision,
      actualVersion,
      sortOrder: plan.sortOrder,
      renumberUpdates: plan.renumberUpdates,
      nowIso,
    });

    const results = await db.batch(batch.statements);
    const updated = results[batch.taskResultIndex]?.results[0] as TaskRow | undefined;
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
