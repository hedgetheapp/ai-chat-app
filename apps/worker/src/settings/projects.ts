import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { AUDIT_EVENT_TYPES, recordAuditCounted } from "../observability/audit";
import type { RouteOptions } from "./members";
import {
  invalid,
  newId,
  optionalString,
  readInput,
  readTransition,
  requiredString,
  updateColumns,
} from "./members";
import { nextTimestamp } from "./timestamps";

type Status = "active" | "archived";

export type ProjectRow = {
  id: string;
  name: string;
  description: string;
  status: Status;
  sort_order: number;
  icon_preset_id: string | null;
  icon_image_data: string | null;
  created_at: string;
  updated_at: string;
};

const path = "/api/v1/projects";

function isStatus(value: unknown): value is Status {
  return value === "active" || value === "archived";
}

export const PROJECT_ICON_IMAGE_MAX_LENGTH = 262_144;
const PROJECT_ICON_IMAGE_PREFIX = /^data:image\/(?:png|jpeg|webp);base64,/;

type ProjectIconFields = {
  icon_preset_id?: string | null;
  icon_image_data?: string | null;
};

/** Omission is not an explicit clear. Keep absent keys out of a PATCH. */
export function readProjectIconFields(input: Record<string, unknown>): ProjectIconFields {
  const preset = input.icon_preset_id;
  const image = input.icon_image_data;

  if (preset !== undefined && preset !== null && typeof preset !== "string") {
    return invalid("icon_preset_id", "expected_string_or_null");
  }

  if (image !== undefined && image !== null) {
    if (typeof image !== "string") {
      return invalid("icon_image_data", "expected_string_or_null");
    }
    if (image.length > PROJECT_ICON_IMAGE_MAX_LENGTH) {
      return invalid("icon_image_data", "image_data_too_long");
    }
    if (!PROJECT_ICON_IMAGE_PREFIX.test(image)) {
      return invalid("icon_image_data", "invalid_image_data_url");
    }
  }

  return {
    ...(preset === undefined ? {} : { icon_preset_id: preset }),
    ...(image === undefined ? {} : { icon_image_data: image }),
  };
}

function readFields(input: Record<string, unknown>) {
  const sortOrder = input.sort_order;
  if (sortOrder !== undefined && (typeof sortOrder !== "number" || !Number.isFinite(sortOrder))) {
    return invalid("sort_order", "expected_finite_number");
  }
  return {
    name: input.name === undefined ? undefined : requiredString(input, "name"),
    description: optionalString(input, "description"),
    sort_order: sortOrder,
    ...readProjectIconFields(input),
  };
}

export function getProject(db: D1Database, id: string): Promise<ProjectRow | null> {
  return db.prepare("SELECT * FROM projects WHERE id = ?").bind(id).first<ProjectRow>();
}

// プロジェクト作成と同時に、たわし席（provider_key='muse_gadget' のメンバー）の所属行と、
// そのメンバーの全 MCP 接続への付与行を冪等に用意する（従来の grant_sync.py と等価な行）。
// 既存行の更新・再活性化はしない（NOT EXISTS のみ）。メンバーが0件なら空配列を返す。
export async function buildMuseSeatGrantStatements(
  db: D1Database,
  projectId: string,
  timestampMs: number,
): Promise<D1PreparedStatement[]> {
  const timestamp = new Date(timestampMs).toISOString();
  const { results: members } = await db
    .prepare(
      `SELECT m.id AS id FROM ai_members m
       JOIN ai_providers p ON p.id = m.provider_id
       WHERE p.provider_key = 'muse_gadget' AND m.is_archived = 0
       ORDER BY m.id`,
    )
    .all<{ id: string }>();
  const statements: D1PreparedStatement[] = [];
  for (const member of members) {
    statements.push(
      db
        .prepare(
          `INSERT INTO project_members (id, project_id, member_id, is_active, is_chair, sort_order, created_at, updated_at)
           SELECT ?, ?, ?, 1, 0, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM project_members WHERE project_id = ?), ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM project_members WHERE project_id = ? AND member_id = ?)`,
        )
        .bind(
          newId(timestampMs),
          projectId,
          member.id,
          projectId,
          timestamp,
          timestamp,
          projectId,
          member.id,
        ),
    );
    const { results: connections } = await db
      .prepare("SELECT id FROM mcp_connections WHERE member_id = ? ORDER BY id")
      .bind(member.id)
      .all<{ id: string }>();
    for (const connection of connections) {
      statements.push(
        db
          .prepare(
            `INSERT INTO mcp_connection_project_grants (id, connection_id, project_id, is_active, revoked_at, created_at, updated_at)
             SELECT ?, ?, ?, 1, NULL, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM mcp_connection_project_grants WHERE connection_id = ? AND project_id = ?)`,
          )
          .bind(
            newId(timestampMs),
            connection.id,
            projectId,
            timestamp,
            timestamp,
            connection.id,
            projectId,
          ),
      );
    }
  }
  return statements;
}

export function registerProjectRoutes(
  app: Hono<AppEnv>,
  { now = Date.now, budget }: RouteOptions = {},
): void {
  app.get(path, async (c) => {
    const { results } = await c.env.APP_DB.prepare(
      "SELECT * FROM projects WHERE (? = 1 OR status = 'active') ORDER BY sort_order, id",
    )
      .bind(Number(c.req.query("include_archived") === "1"))
      .all<ProjectRow>();
    return c.json({ projects: results });
  });

  app.post(path, async (c) => {
    const input = await readInput(c.req.raw);
    const fields = readFields(input);
    const name = fields.name ?? requiredString(input, "name");
    const timestampMs = now();
    const timestamp = new Date(timestampMs).toISOString();
    const id = newId(timestampMs);
    const conversationId = newId(timestampMs);
    const db = c.env.APP_DB;
    const grantStatements = await buildMuseSeatGrantStatements(db, id, timestampMs);
    const [projects] = await db.batch<ProjectRow>([
      db
        .prepare(
          `INSERT INTO projects (id, name, description, sort_order, icon_preset_id, icon_image_data, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .bind(
          id,
          name,
          fields.description ?? "",
          fields.sort_order ?? 0,
          fields.icon_preset_id ?? null,
          fields.icon_image_data ?? null,
          timestamp,
          timestamp,
        ),
      db
        .prepare(
          `INSERT INTO conversations (id, scope_type, project_id, title, created_at, updated_at)
           VALUES (?, 'project_stream', ?, '', ?, ?)`,
        )
        .bind(conversationId, id, timestamp, timestamp),
      ...grantStatements,
    ]);
    const project = projects?.results[0];
    if (!project) {
      throw new Error("Project insert returned no row");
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
            targetType: "project",
            targetId: project.id,
            summary: { operation: "project.create", result: "ok" },
          },
          timestamp,
          budget,
        );
      } catch {
        // 監査記録の失敗で、確定済みの作成を失敗扱いにしない。
      }
    }
    return c.json({ ...project, conversation_id: conversationId }, 201);
  });

  app.get(`${path}/:id`, async (c) => {
    const project = await getProject(c.env.APP_DB, c.req.param("id"));
    return project ? c.json(project) : c.json({ error: "not_found" }, 404);
  });

  app.patch(`${path}/:id`, async (c) => {
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const project = await getProject(db, id);
    if (!project) {
      return c.json({ error: "not_found" }, 404);
    }
    const fields = readFields(await readInput(c.req.raw));
    if (Object.values(fields).every((value) => value === undefined)) {
      return c.json(project);
    }
    const updated = await updateColumns(
      db,
      "projects",
      { ...fields, updated_at: nextTimestamp(now, project.updated_at) },
      "id = ? AND updated_at = ?",
      [id, project.updated_at],
    )?.first<ProjectRow>();
    if (updated) {
      const actorId = c.get("appUserId");
      const changedFields = (Object.keys(fields) as (keyof typeof fields)[]).filter(
        (field) => fields[field] !== undefined && project[field] !== updated[field],
      );
      if (actorId && changedFields.length > 0) {
        try {
          await recordAuditCounted(
            db,
            {
              actorType: "user",
              actorId,
              eventType: AUDIT_EVENT_TYPES.adminOperation,
              targetType: "project",
              targetId: id,
              summary: { operation: "project.update", result: "ok", changed_fields: changedFields },
            },
            new Date(now()).toISOString(),
            budget,
          );
        } catch {
          // 監査記録の失敗で、確定済みの更新を失敗扱いにしない。
        }
      }
      return c.json(updated);
    }
    const latest = await getProject(db, id);
    return latest
      ? c.json({ error: "stale_state", current: latest }, 409)
      : c.json({ error: "not_found" }, 404);
  });

  app.post(`${path}/:id/archive`, async (c) => {
    const transition = readTransition(
      await readInput(c.req.raw),
      "status",
      isStatus,
      "expected_active_or_archived",
    );
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const load = () =>
      db
        .prepare("SELECT status, updated_at FROM projects WHERE id = ?")
        .bind(id)
        .first<Pick<ProjectRow, "status" | "updated_at">>();
    const current = await load();
    if (!current) {
      return c.json({ error: "not_found" }, 404);
    }
    if (transition.target === current.status) {
      return c.json(current);
    }
    if (transition.isStale(current.status, current.updated_at)) {
      return c.json({ error: "stale_state", current }, 409);
    }
    const updated = await db
      .prepare(
        `UPDATE projects SET status = ?, updated_at = ?
         WHERE id = ? AND status = ? AND updated_at = ?
         RETURNING status, updated_at`,
      )
      .bind(
        transition.target,
        nextTimestamp(now, current.updated_at),
        id,
        current.status,
        current.updated_at,
      )
      .first<typeof current>();
    if (updated) {
      const actorId = c.get("appUserId");
      if (actorId) {
        try {
          await recordAuditCounted(
            db,
            {
              actorType: "user",
              actorId,
              eventType: AUDIT_EVENT_TYPES.adminOperation,
              targetType: "project",
              targetId: id,
              summary: { operation: "project.archive", result: "ok" },
            },
            new Date(now()).toISOString(),
            budget,
          );
        } catch {
          // 監査記録の失敗で、確定済みの状態変更を失敗扱いにしない。
        }
      }
      return c.json(updated);
    }
    const latest = await load();
    return latest
      ? c.json({ error: "stale_state", current: latest }, 409)
      : c.json({ error: "not_found" }, 404);
  });
}
