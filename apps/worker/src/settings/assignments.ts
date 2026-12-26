import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { AUDIT_EVENT_TYPES, recordAuditCounted } from "../observability/audit";
import type { AssignmentRow, Connection, Flag, MemberRow, RouteOptions } from "./members";
import {
  getMember,
  getMemberRolePrompt,
  insertMember,
  invalid,
  isFlag,
  mergeOverrides,
  newId,
  optionalString,
  prepareMember,
  readConnection,
  readInput,
  readOverrides,
  readTransition,
  requiredString,
  updateColumns,
  validateOverridePatch,
  validationError,
} from "./members";
import type { ProjectRow } from "./projects";
import { getProject } from "./projects";
import type { EffectiveSettings, MemberDefaults, ProjectOverrides } from "./resolve";
import { resolveEffectiveSettings } from "./resolve";
import { nextTimestamp } from "./timestamps";

const path = "/api/v1/projects/:projectId/members";

const emptyOverrides: ProjectOverrides = {
  override_model: null,
  override_effort: null,
  override_custom_prompt: null,
  project_prompt_append: null,
};

type AssignmentContext = {
  project: ProjectRow;
  member: MemberRow;
  connection: Connection;
  rolePrompt: string | null;
};

type AssignmentState = Pick<AssignmentRow, "is_active" | "updated_at">;

function assignmentState(row: AssignmentRow): AssignmentState {
  return { is_active: row.is_active, updated_at: row.updated_at };
}

function getAssignment(db: D1Database, projectId: string, assignmentId: string) {
  return db
    .prepare("SELECT * FROM project_members WHERE project_id = ? AND id = ?")
    .bind(projectId, assignmentId)
    .first<AssignmentRow>();
}

function findAssignment(db: D1Database, projectId: string, memberId: string) {
  return db
    .prepare("SELECT * FROM project_members WHERE project_id = ? AND member_id = ?")
    .bind(projectId, memberId)
    .first<AssignmentRow>();
}

async function getConnection(db: D1Database, providerId: string): Promise<Connection> {
  const connection = await readConnection(db, providerId);
  if (!connection) {
    throw new Error("Missing member provider");
  }
  return connection;
}

function checkEligibility(project: ProjectRow, member?: Pick<MemberRow, "is_archived">): void {
  if (project.status !== "active") {
    invalid("project_id", "project_archived");
  }
  if (member?.is_archived === 1) {
    invalid("member_id", "member_archived");
  }
}

async function assignmentView(
  row: AssignmentRow,
  { project, member, connection: { provider, models }, rolePrompt }: AssignmentContext,
  effective?: EffectiveSettings,
) {
  const settings =
    effective ??
    (await resolveEffectiveSettings(provider, models, { ...member, role_prompt: rolePrompt }, row));
  const reasons: string[] = [];
  if (project.status !== "active") {
    reasons.push("project_archived");
  }
  if (member.is_archived === 1) {
    reasons.push("member_archived");
  }
  if (row.is_active === 0) {
    reasons.push("assignment_inactive");
  }
  if (provider.is_enabled === 0) {
    reasons.push("provider_disabled");
  }
  if (settings.adjustments.length > 0) {
    reasons.push("settings_need_adjustment");
  }

  return {
    ...row,
    member: {
      name: member.name,
      role_title: member.role_title,
      icon_preset_id: member.icon_preset_id,
      theme_color: member.theme_color,
      provider_id: member.provider_id,
      provider_display_name: provider.display_name,
      is_archived: member.is_archived,
    },
    effective_settings: settings,
    can_nominate: reasons.length === 0,
    nomination_reasons: reasons,
  };
}

async function validateOverrides(
  connection: Connection,
  defaults: MemberDefaults,
  saved: ProjectOverrides,
  patch: Partial<ProjectOverrides>,
  creating: boolean,
): Promise<ProjectOverrides> {
  const combined = mergeOverrides(saved, patch);
  validateOverridePatch(connection, patch, combined.override_model ?? defaults.default_model);

  const modelChanged = patch.override_model !== undefined;
  const effortChanged = patch.override_effort !== undefined;
  if (creating || modelChanged || effortChanged) {
    const { adjustments } = await resolveEffectiveSettings(
      connection.provider,
      connection.models,
      defaults,
      combined,
    );
    const fields = { model: "override_model", effort: "override_effort" } as const;
    const relevant = adjustments.filter(
      ({ field }) => creating || patch[fields[field]] !== undefined,
    );
    if (relevant.length > 0) {
      validationError(relevant.map(({ field, reason }) => ({ field: fields[field], reason })));
    }
  }
  return combined;
}

function insertAssignment(
  db: D1Database,
  projectId: string,
  memberId: string,
  overrides: ProjectOverrides,
  timestampMs: number,
) {
  const timestamp = new Date(timestampMs).toISOString();
  return db
    .prepare(
      `INSERT INTO project_members
         (id, project_id, member_id, override_model, override_effort, override_custom_prompt,
          project_prompt_append, sort_order, created_at, updated_at)
       SELECT ?, p.id, m.id, ?, ?, ?, ?,
              COALESCE((SELECT MAX(sort_order) + 1 FROM project_members
                        WHERE project_id = p.id AND is_active = 1), 0), ?, ?
       FROM projects AS p CROSS JOIN ai_members AS m
       WHERE p.id = ? AND p.status = 'active' AND m.id = ? AND m.is_archived = 0
       ON CONFLICT(project_id, member_id) DO NOTHING
       RETURNING *`,
    )
    .bind(
      newId(timestampMs),
      overrides.override_model,
      overrides.override_effort,
      overrides.override_custom_prompt,
      overrides.project_prompt_append,
      timestamp,
      timestamp,
      projectId,
      memberId,
    );
}

async function changeActive(
  db: D1Database,
  row: AssignmentRow,
  context: AssignmentContext,
  target: Flag,
  now: () => number,
) {
  if (row.is_active === target) {
    return { kind: "success", row } as const;
  }

  if (target === 1) {
    const { project, member, connection } = context;
    checkEligibility(project, member);
    const effective = await resolveEffectiveSettings(
      connection.provider,
      connection.models,
      { ...member, role_prompt: context.rolePrompt },
      row,
    );
    if (effective.adjustments.length > 0) {
      return { kind: "blocked", row, effective } as const;
    }
  }

  const updated = await db
    .prepare(
      `UPDATE project_members SET is_active = ?, updated_at = ?
       WHERE project_id = ? AND id = ? AND is_active = ? AND updated_at = ?
         AND (? = 0 OR (
           EXISTS (
             SELECT 1 FROM projects WHERE id = ? AND status = 'active'
           ) AND EXISTS (
             SELECT 1 FROM ai_members WHERE id = ? AND is_archived = 0 AND updated_at = ?
           )
         ))
       RETURNING *`,
    )
    .bind(
      target,
      nextTimestamp(now, row.updated_at),
      row.project_id,
      row.id,
      row.is_active,
      row.updated_at,
      target,
      row.project_id,
      row.member_id,
      context.member.updated_at,
    )
    .first<AssignmentRow>();
  if (updated) {
    return { kind: "success", row: updated } as const;
  }
  const latest = await getAssignment(db, row.project_id, row.id);
  return latest ? ({ kind: "stale", current: latest } as const) : ({ kind: "missing" } as const);
}

export function registerAssignmentRoutes(
  app: Hono<AppEnv>,
  { now = Date.now, budget }: RouteOptions = {},
): void {
  app.get(path, async (c) => {
    const db = c.env.APP_DB;
    const project = await getProject(db, c.req.param("projectId"));
    if (!project) {
      return c.json({ error: "not_found" }, 404);
    }

    const { results } = await db
      .prepare("SELECT * FROM project_members WHERE project_id = ? ORDER BY sort_order, id")
      .bind(project.id)
      .all<AssignmentRow>();
    if (results.length === 0) {
      return c.json({ assignments: [] });
    }

    const [members, providers, models] = await db.batch([
      db
        .prepare(
          `SELECT m.* FROM ai_members AS m
           JOIN project_members AS a ON a.member_id = m.id WHERE a.project_id = ?`,
        )
        .bind(project.id),
      db.prepare("SELECT * FROM ai_providers"),
      db.prepare("SELECT * FROM ai_provider_models"),
    ]);
    const memberById = new Map(
      ((members?.results ?? []) as MemberRow[]).map((member) => [member.id, member]),
    );
    const { results: roleRows } = await db
      .prepare("SELECT id, prompt FROM roles")
      .all<{ id: string; prompt: string }>();
    const rolePromptById = new Map(roleRows.map((role) => [role.id, role.prompt]));
    const connections = new Map<string, Connection>();
    for (const provider of (providers?.results ?? []) as Connection["provider"][]) {
      connections.set(provider.id, { provider, models: [] });
    }
    for (const model of (models?.results ?? []) as (Connection["models"][number] & {
      provider_id: string;
    })[]) {
      connections.get(model.provider_id)?.models.push(model);
    }

    return c.json({
      assignments: await Promise.all(
        results.map((row) => {
          const member = memberById.get(row.member_id);
          const connection = member && connections.get(member.provider_id);
          if (!member || !connection) {
            throw new Error("Missing assignment member or provider");
          }
          return assignmentView(row, {
            project,
            member,
            connection,
            rolePrompt: member.role_id ? (rolePromptById.get(member.role_id) ?? null) : null,
          });
        }),
      ),
    });
  });

  app.post(path, async (c) => {
    const db = c.env.APP_DB;
    const project = await getProject(db, c.req.param("projectId"));
    if (!project) {
      return c.json({ error: "not_found" }, 404);
    }
    const input = await readInput(c.req.raw);
    const member = await getMember(db, requiredString(input, "member_id"));
    if (!member) {
      return c.json({ error: "not_found" }, 404);
    }
    checkEligibility(project, member);
    const connection = await getConnection(db, member.provider_id);
    const context = {
      project,
      member,
      connection,
      rolePrompt: await getMemberRolePrompt(db, member.role_id),
    };
    let row = await findAssignment(db, project.id, member.id);

    if (!row) {
      const overrides = await validateOverrides(
        connection,
        { ...member, role_prompt: await getMemberRolePrompt(db, member.role_id) },
        emptyOverrides,
        readOverrides(input),
        true,
      );
      const created = await insertAssignment(
        db,
        project.id,
        member.id,
        overrides,
        now(),
      ).first<AssignmentRow>();
      if (created) {
        const actorId = c.get("appUserId");
        if (actorId) {
          try {
            await recordAuditCounted(
              db,
              {
                actorType: "user",
                actorId,
                eventType: AUDIT_EVENT_TYPES.adminOperation,
                targetType: "project_assignment",
                targetId: created.id,
                summary: { operation: "assignment.create", result: "ok" },
              },
              new Date(now()).toISOString(),
              budget,
            );
          } catch {
            // 監査記録の失敗で、確定済みの作成を失敗扱いにしない。
          }
        }
        return c.json(await assignmentView(created, context), 201);
      }
      row = await findAssignment(db, project.id, member.id);
      if (!row) {
        const [latestProject, latestMember] = await Promise.all([
          getProject(db, project.id),
          getMember(db, member.id),
        ]);
        if (!latestProject || !latestMember) {
          return c.json({ error: "not_found" }, 404);
        }
        checkEligibility(latestProject, latestMember);
        throw new Error("Assignment insert returned no row");
      }
    }

    if (row.is_active === 1) {
      return c.json(await assignmentView(row, context));
    }

    const expectedUpdatedAt = optionalString(input, "expected_updated_at");
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== row.updated_at) {
      return c.json({ error: "stale_state", current: row }, 409);
    }

    const result = await changeActive(db, row, context, 1, now);
    switch (result.kind) {
      case "success": {
        const actorId = c.get("appUserId");
        if (actorId && result.row.is_active !== row.is_active) {
          try {
            await recordAuditCounted(
              db,
              {
                actorType: "user",
                actorId,
                eventType: AUDIT_EVENT_TYPES.adminOperation,
                targetType: "project_assignment",
                targetId: result.row.id,
                summary: { operation: "assignment.activate", result: "ok" },
              },
              new Date(now()).toISOString(),
              budget,
            );
          } catch {
            // 監査記録の失敗で、確定済みの再有効化を失敗扱いにしない。
          }
        }
        return c.json({ ...(await assignmentView(result.row, context)), reactivated: true });
      }
      case "blocked":
        return c.json({
          ...(await assignmentView(result.row, context, result.effective)),
          reactivated: false,
        });
      case "stale":
        return c.json({ error: "stale_state", current: result.current }, 409);
      case "missing":
        return c.json({ error: "not_found" }, 404);
    }
  });

  app.post(`${path}/new`, async (c) => {
    const db = c.env.APP_DB;
    const project = await getProject(db, c.req.param("projectId"));
    if (!project) {
      return c.json({ error: "not_found" }, 404);
    }
    checkEligibility(project);
    const input = await readInput(c.req.raw);
    const timestampMs = now();
    const prepared = await prepareMember(db, input, timestampMs);
    const overrides = await validateOverrides(
      prepared.connection,
      { ...prepared.member, role_prompt: await getMemberRolePrompt(db, prepared.member.role_id) },
      emptyOverrides,
      readOverrides(input),
      true,
    );
    const [members, assignments] = await db.batch<MemberRow | AssignmentRow>([
      insertMember(db, prepared, project.id),
      insertAssignment(db, project.id, prepared.member.id, overrides, timestampMs),
    ]);
    const member = members?.results[0] as MemberRow | undefined;
    const assignment = assignments?.results[0] as AssignmentRow | undefined;
    if (!member || !assignment) {
      return invalid("project_id", "project_archived");
    }
    const actorId = c.get("appUserId");
    if (actorId) {
      try {
        await recordAuditCounted(
          db,
          {
            actorType: "user",
            actorId,
            eventType: AUDIT_EVENT_TYPES.adminOperation,
            targetType: "project_assignment",
            targetId: assignment.id,
            summary: { operation: "assignment.create", result: "ok" },
          },
          prepared.timestamp,
          budget,
        );
      } catch {
        // 監査記録の失敗で、確定済みの作成を失敗扱いにしない。
      }
    }
    return c.json(
      await assignmentView(assignment, {
        project,
        member,
        connection: prepared.connection,
        rolePrompt: await getMemberRolePrompt(db, member.role_id),
      }),
      201,
    );
  });

  app.patch(`${path}/:assignmentId`, async (c) => {
    const db = c.env.APP_DB;
    const row = await getAssignment(db, c.req.param("projectId"), c.req.param("assignmentId"));
    if (!row) {
      return c.json({ error: "not_found" }, 404);
    }
    const [project, member] = await Promise.all([
      getProject(db, row.project_id),
      getMember(db, row.member_id),
    ]);
    if (!project || !member) {
      return c.json({ error: "not_found" }, 404);
    }
    const connection = await getConnection(db, member.provider_id);
    const context = {
      project,
      member,
      connection,
      rolePrompt: await getMemberRolePrompt(db, member.role_id),
    };
    const patch = readOverrides(await readInput(c.req.raw));
    if (Object.values(patch).every((value) => value === undefined)) {
      return c.json(await assignmentView(row, context));
    }
    await validateOverrides(
      connection,
      { ...member, role_prompt: await getMemberRolePrompt(db, member.role_id) },
      row,
      patch,
      false,
    );

    const updated = await updateColumns(
      db,
      "project_members",
      { ...patch, updated_at: nextTimestamp(now, row.updated_at) },
      `project_id = ? AND id = ? AND updated_at = ?
       AND EXISTS (SELECT 1 FROM ai_members WHERE id = ? AND updated_at = ?)`,
      [row.project_id, row.id, row.updated_at, member.id, member.updated_at],
    )?.first<AssignmentRow>();
    if (updated) {
      const actorId = c.get("appUserId");
      const changedFields = (Object.keys(patch) as (keyof typeof patch)[]).filter(
        (field) => patch[field] !== undefined && row[field] !== updated[field],
      );
      if (actorId && changedFields.length > 0) {
        try {
          await recordAuditCounted(
            db,
            {
              actorType: "user",
              actorId,
              eventType: AUDIT_EVENT_TYPES.adminOperation,
              targetType: "project_assignment",
              targetId: updated.id,
              summary: {
                operation: "assignment.update",
                result: "ok",
                changed_fields: changedFields,
              },
            },
            new Date(now()).toISOString(),
            budget,
          );
        } catch {
          // 監査記録の失敗で、確定済みの更新を失敗扱いにしない。
        }
      }
      return c.json(await assignmentView(updated, context));
    }
    const latest = await getAssignment(db, row.project_id, row.id);
    return latest
      ? c.json({ error: "stale_state", current: latest }, 409)
      : c.json({ error: "not_found" }, 404);
  });

  app.post(`${path}/:assignmentId/active`, async (c) => {
    const transition = readTransition(
      await readInput(c.req.raw),
      "is_active",
      isFlag,
      "expected_0_or_1",
    );
    const db = c.env.APP_DB;
    const row = await getAssignment(db, c.req.param("projectId"), c.req.param("assignmentId"));
    if (!row) {
      return c.json({ error: "not_found" }, 404);
    }
    if (transition.target === row.is_active) {
      return c.json(assignmentState(row));
    }
    if (transition.isStale(row.is_active, row.updated_at)) {
      return c.json({ error: "stale_state", current: assignmentState(row) }, 409);
    }
    const [project, member] = await Promise.all([
      getProject(db, row.project_id),
      getMember(db, row.member_id),
    ]);
    if (!project || !member) {
      return c.json({ error: "not_found" }, 404);
    }
    const connection = await getConnection(db, member.provider_id);
    const context = {
      project,
      member,
      connection,
      rolePrompt: await getMemberRolePrompt(db, member.role_id),
    };
    const result = await changeActive(db, row, context, transition.target, now);
    switch (result.kind) {
      case "success": {
        const actorId = c.get("appUserId");
        if (actorId && result.row.is_active !== row.is_active) {
          try {
            await recordAuditCounted(
              db,
              {
                actorType: "user",
                actorId,
                eventType: AUDIT_EVENT_TYPES.adminOperation,
                targetType: "project_assignment",
                targetId: result.row.id,
                summary:
                  result.row.is_active === 1
                    ? { operation: "assignment.activate", result: "ok" }
                    : {
                        operation: "assignment.update",
                        result: "ok",
                        changed_fields: ["is_active"],
                      },
              },
              new Date(now()).toISOString(),
              budget,
            );
          } catch {
            // 監査記録の失敗で、確定済みの状態変更を失敗扱いにしない。
          }
        }
        return c.json(assignmentState(result.row));
      }
      case "blocked":
        return c.json({
          ...(await assignmentView(result.row, context, result.effective)),
          reactivated: false,
        });
      case "stale":
        return c.json({ error: "stale_state", current: assignmentState(result.current) }, 409);
      case "missing":
        return c.json({ error: "not_found" }, 404);
    }
  });

  app.post(`${path}/reorder`, async (c) => {
    const db = c.env.APP_DB;
    const projectId = c.req.param("projectId");
    if (!(await getProject(db, projectId))) {
      return c.json({ error: "not_found" }, 404);
    }
    const { order } = await readInput(c.req.raw);
    if (!Array.isArray(order) || !order.every((id) => typeof id === "string")) {
      return invalid("order", "expected_id_array");
    }
    if (new Set(order).size !== order.length) {
      return invalid("order", "duplicate_id");
    }

    // 更新と対象集合の照合を同じ文で行い、同時に追加・解除された配属を検出する。
    const [previous, updated, active] = await db.batch<{ id: string; sort_order?: number }>([
      db
        .prepare(
          "SELECT id, sort_order FROM project_members WHERE project_id = ? AND is_active = 1",
        )
        .bind(projectId),
      db
        .prepare(
          `WITH requested AS (SELECT value AS id, key AS position FROM json_each(?))
           UPDATE project_members
           SET sort_order = (SELECT position FROM requested WHERE requested.id = project_members.id),
               updated_at = max(?, strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds'))
           WHERE project_id = ? AND is_active = 1
             AND (SELECT COUNT(*) FROM project_members WHERE project_id = ? AND is_active = 1) = ?
             AND NOT EXISTS (
               SELECT id FROM requested
               EXCEPT SELECT id FROM project_members WHERE project_id = ? AND is_active = 1
             )
           RETURNING id`,
        )
        .bind(
          JSON.stringify(order),
          new Date(now()).toISOString(),
          projectId,
          projectId,
          order.length,
          projectId,
        ),
      db
        .prepare("SELECT id FROM project_members WHERE project_id = ? AND is_active = 1")
        .bind(projectId),
    ]);
    if (updated?.results.length !== order.length || active?.results.length !== order.length) {
      return invalid("order", "expected_all_active_assignment_ids");
    }
    const actorId = c.get("appUserId");
    if (actorId && previous) {
      const previousPositions = new Map(
        previous.results.map(({ id, sort_order }) => [id, sort_order]),
      );
      if (order.some((id, position) => previousPositions.get(id) !== position)) {
        try {
          await recordAuditCounted(
            db,
            {
              actorType: "user",
              actorId,
              eventType: AUDIT_EVENT_TYPES.adminOperation,
              targetType: "project",
              targetId: projectId,
              summary: { operation: "assignment.reorder", result: "ok", count: order.length },
            },
            new Date(now()).toISOString(),
            budget,
          );
        } catch {
          // 監査記録の失敗で、確定済みの並び替えを失敗扱いにしない。
        }
      }
    }
    return c.json({ order });
  });
}
