import type { Hono } from "hono";
import type { AppEnv } from "../env";
import { AUDIT_EVENT_TYPES, recordAuditCounted } from "../observability/audit";
import type { RouteOptions } from "./members";
import { invalid, newId, optionalString, readInput, requiredString } from "./members";
import { nextTimestamp } from "./timestamps";

// ユーザー編集データのみ。prompt は保存テキストであり、実行指示には接続しない。
export type RoleRow = {
  id: string;
  name: string;
  description: string;
  prompt: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
};

const path = "/api/v1/roles";

function readFields(input: Record<string, unknown>, allowSortOrder: boolean) {
  const sortOrder = input.sort_order;
  if (
    sortOrder !== undefined &&
    (!allowSortOrder || typeof sortOrder !== "number" || !Number.isSafeInteger(sortOrder))
  ) {
    return invalid("sort_order", allowSortOrder ? "expected_safe_integer" : "read_only_on_create");
  }
  return {
    name: input.name === undefined ? undefined : requiredString(input, "name"),
    description: optionalString(input, "description"),
    prompt: optionalString(input, "prompt"),
    sort_order: allowSortOrder ? (sortOrder as number | undefined) : undefined,
  };
}

function getRole(db: D1Database, id: string): Promise<RoleRow | null> {
  return db.prepare("SELECT * FROM roles WHERE id = ?").bind(id).first<RoleRow>();
}

async function auditRole(
  db: D1Database,
  actorId: string | undefined | null,
  roleId: string,
  operation: "role.create" | "role.update" | "role.delete",
  timestamp: string,
  budget: RouteOptions["budget"],
  changedFields?: string[],
) {
  if (!actorId) return;
  try {
    await recordAuditCounted(
      db,
      {
        actorType: "user",
        actorId,
        eventType: AUDIT_EVENT_TYPES.adminOperation,
        targetType: "role",
        targetId: roleId,
        summary: {
          operation,
          result: "ok",
          ...(changedFields ? { changed_fields: changedFields } : {}),
        },
      },
      timestamp,
      budget,
    );
  } catch {
    // 既に確定したユーザーデータを監査失敗で失敗扱いにしない。
    // name/description/prompt の実値は監査記録に複写しない。
  }
}

export function registerRoleRoutes(
  app: Hono<AppEnv>,
  { now = Date.now, budget }: RouteOptions = {},
): void {
  app.get(path, async (c) => {
    const { results } = await c.env.APP_DB.prepare(
      "SELECT * FROM roles ORDER BY sort_order ASC, id ASC",
    ).all<RoleRow>();
    return c.json({ roles: results });
  });

  app.post(path, async (c) => {
    const input = await readInput(c.req.raw);
    const fields = readFields(input, false);
    const name = fields.name ?? requiredString(input, "name");
    const timestampMs = now();
    const timestamp = new Date(timestampMs).toISOString();
    const id = newId(timestampMs);
    const db = c.env.APP_DB;
    const description = fields.description ?? "";
    const prompt = fields.prompt ?? "";
    // 採番と挿入の間に別の最大値読取りを設けない。空の一覧の先頭を 0 とする。
    // 最大値 + 1 が安全整数にならない場合は挿入せず、直後の batch で振り直す。
    let role = await db
      .prepare(
        `INSERT INTO roles
           (id, name, description, prompt, sort_order, created_at, updated_at)
         SELECT ?, ?, ?, ?, COALESCE(MAX(sort_order), -1) + 1, ?, ?
         FROM roles
         HAVING COALESCE(MAX(sort_order), -1) >= ?
            AND COALESCE(MAX(sort_order), -1) < ?
            AND COALESCE(MAX(sort_order), -1) = CAST(COALESCE(MAX(sort_order), -1) AS INTEGER)
         RETURNING *`,
      )
      .bind(
        id,
        name,
        description,
        prompt,
        timestamp,
        timestamp,
        Number.MIN_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
      )
      .first<RoleRow>();
    if (!role) {
      // 既存の最大値 + 1 が安全整数でない場合のみ、表示順を保って 0 からの密な連番へ振り直す。
      // updated_at は変更せず、改名同期の楽観ロックに干渉させない。
      const [, inserted] = await db.batch<RoleRow>([
        db.prepare(
          `WITH ranked AS (
             SELECT id, ROW_NUMBER() OVER (ORDER BY sort_order ASC, id ASC) - 1 AS new_sort_order
             FROM roles
           )
           UPDATE roles
           SET sort_order = ranked.new_sort_order
           FROM ranked
           WHERE roles.id = ranked.id
             AND roles.sort_order != ranked.new_sort_order`,
        ),
        db
          .prepare(
            `INSERT INTO roles
               (id, name, description, prompt, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM roles), ?, ?)
             RETURNING *`,
          )
          .bind(id, name, description, prompt, timestamp, timestamp),
      ]);
      role = inserted?.results[0] ?? null;
    }
    if (!role) throw new Error("Role insert returned no row");
    await auditRole(db, c.get("appUserId"), role.id, "role.create", timestamp, budget);
    return c.json({ role }, 201);
  });

  app.patch(`${path}/:id`, async (c) => {
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const current = await getRole(db, id);
    if (!current) return c.json({ error: "not_found" }, 404);
    const input = await readInput(c.req.raw);
    const fields = readFields(input, true);
    const changedFields = (Object.keys(fields) as (keyof typeof fields)[]).filter(
      (key) => fields[key] !== undefined && fields[key] !== current[key],
    );
    if (changedFields.length === 0) return c.json({ role: current });
    const nextName = changedFields.includes("name") ? fields.name : undefined;
    let lastUpdatedAt = current.updated_at;
    if (nextName !== undefined) {
      const latestMember = await db
        .prepare("SELECT MAX(updated_at) AS updated_at FROM ai_members WHERE role_id = ?")
        .bind(id)
        .first<{ updated_at: string | null }>();
      if (latestMember?.updated_at && latestMember.updated_at > lastUpdatedAt) {
        lastUpdatedAt = latestMember.updated_at;
      }
    }
    const timestamp = nextTimestamp(now, lastUpdatedAt);
    // ここで用いる列名は readFields() の固定列のみに限る。
    const updateRole = db
      .prepare(
        `UPDATE roles SET ${changedFields.map((key) => `${key} = ?`).join(", ")}, updated_at = ?
         WHERE id = ? AND updated_at = ?
         RETURNING *`,
      )
      .bind(
        ...changedFields.map((key) => fields[key]).filter((value) => value !== undefined),
        timestamp,
        id,
        current.updated_at,
      );
    // 改名時は楽観ロックを通過した役割行と一致する場合に限り、紐付きメンバーの role_title を同期する。
    // role_id が NULL の自由ラベルには触れず、読取り後に進んだ時刻も過去に戻さない。
    const updated =
      nextName === undefined
        ? await updateRole.first<RoleRow>()
        : (
            await db.batch<RoleRow>([
              updateRole,
              db
                .prepare(
                  `UPDATE ai_members
                   SET role_title = ?,
                       updated_at = max(?, strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds'))
                   WHERE role_id = ?
                     AND role_title != ?
                     AND EXISTS (SELECT 1 FROM roles WHERE id = ? AND updated_at = ? AND name = ?)`,
                )
                .bind(nextName, timestamp, id, nextName, id, timestamp, nextName),
            ])
          )[0]?.results[0];
    if (!updated) {
      const latest = await getRole(db, id);
      return latest
        ? c.json({ error: "stale_state", current: latest }, 409)
        : c.json({ error: "not_found" }, 404);
    }
    await auditRole(db, c.get("appUserId"), id, "role.update", timestamp, budget, changedFields);
    return c.json({ role: updated });
  });

  app.delete(`${path}/:id`, async (c) => {
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const role = await getRole(db, id);
    if (!role) return c.json({ error: "not_found" }, 404);
    const latestMember = await db
      .prepare("SELECT MAX(updated_at) AS updated_at FROM ai_members WHERE role_id = ?")
      .bind(id)
      .first<{ updated_at: string | null }>();
    const last = latestMember?.updated_at;
    const timestamp = nextTimestamp(now, last && last > role.updated_at ? last : role.updated_at);
    // 通常のユーザー編集データだけを一つの batch で解除・削除する。
    // 読取り後に先へ進んだ行の時刻を過去に戻さない。
    const [, deleted] = await db.batch<{ id: string }>([
      db
        .prepare(
          `UPDATE ai_members SET role_id = NULL, role_title = '', updated_at = ?
           WHERE role_id = ?
             AND EXISTS (SELECT 1 FROM roles WHERE id = ? AND updated_at = ?)
             AND NOT EXISTS (
               SELECT 1 FROM ai_members WHERE role_id = ? AND updated_at >= ?
             )`,
        )
        .bind(timestamp, id, id, role.updated_at, id, timestamp),
      db
        .prepare(
          `DELETE FROM roles WHERE id = ? AND updated_at = ?
             AND NOT EXISTS (SELECT 1 FROM ai_members WHERE role_id = ?)
           RETURNING id`,
        )
        .bind(id, role.updated_at, id),
    ]);
    if (!deleted?.results[0]) {
      const latest = await getRole(db, id);
      return latest
        ? c.json({ error: "stale_state", current: latest }, 409)
        : c.json({ error: "not_found" }, 404);
    }
    await auditRole(db, c.get("appUserId"), id, "role.delete", timestamp, budget);
    return c.json({ ok: true });
  });
}
