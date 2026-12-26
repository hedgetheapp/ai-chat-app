import { generateUuidV7 } from "@ai-chat-app/shared";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../env";
import { AUDIT_EVENT_TYPES, recordAuditCounted } from "../observability/audit";
import type { BudgetTracker } from "../observability/budget";
import { countJobsByMember, countJobsForMember } from "./jobs-summary";
import type { ProviderRow } from "./provider-row";
import type {
  Adjustment,
  EffectiveSettings,
  MemberDefaults,
  ProjectOverrides,
  SettingsModel,
  SettingsProvider,
} from "./resolve";
import { resolveEffectiveSettings, validateMemberSettings } from "./resolve";
import { nextTimestamp } from "./timestamps";

export { nextTimestamp };

export type Flag = 0 | 1;
export type RouteOptions = { now?: () => number; budget?: BudgetTracker };

type Detail = { field: string; reason: string };
type Input = Record<string, unknown>;

export type MemberRow = MemberDefaults & {
  id: string;
  name: string;
  role_title: string;
  role_id: string | null;
  icon_preset_id: string | null;
  theme_color: string | null;
  avatar_image_data: string | null;
  provider_id: string;
  rpg_level: number;
  rpg_exp: number;
  rpg_title: string;
  rpg_frame_tier: string;
  total_active_sec: number;
  completed_tasks_count: number;
  created_docs_count: number;
  is_archived: Flag;
  created_at: string;
  updated_at: string;
};

export type AssignmentRow = ProjectOverrides & {
  id: string;
  project_id: string;
  member_id: string;
  is_chair: Flag;
  is_active: Flag;
  sort_order: number;
  created_at: string;
  updated_at: string;
};

type ProviderModel = SettingsModel & { provider_id: string };

const path = "/api/v1/members";

export function validationError(details: Detail[]): never {
  throw new HTTPException(400, {
    res: Response.json({ error: "validation_error", details }, { status: 400 }),
  });
}

export function invalid(field: string, reason: string): never {
  return validationError([{ field, reason }]);
}

export function asInput(value: unknown, field = "body"): Input {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid(field, "expected_object");
  }
  return value as Input;
}

export async function readInput(request: Request): Promise<Input> {
  return asInput(await request.json().catch(() => null));
}

export function requiredString(input: Input, field: string): string {
  const value = input[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    return invalid(field, "expected_nonempty_string");
  }
  return value.trim();
}

export function optionalString(input: Input, field: string): string | undefined {
  const value = input[field];
  if (value === undefined || typeof value === "string") {
    return value;
  }
  return invalid(field, "expected_string");
}

function nullableString(input: Input, field: string): string | null | undefined {
  return input[field] === null ? null : optionalString(input, field);
}

function nullableIdentifier(input: Input, field: string): string | null | undefined {
  const value = nullableString(input, field);
  return typeof value === "string" ? requiredString(input, field) : value;
}

export function isFlag(value: unknown): value is Flag {
  return value === 0 || value === 1;
}

export function readTransition<T extends string | number>(
  input: Input,
  field: string,
  isState: (value: unknown) => value is T,
  reason: string,
) {
  const expectedField = `expected_${field}`;
  const target = input[field];
  const expected = input[expectedField];
  if (!isState(target)) {
    return invalid(field, reason);
  }
  if (expected !== undefined && !isState(expected)) {
    return invalid(expectedField, reason);
  }
  const expectedUpdatedAt = optionalString(input, "expected_updated_at");
  return {
    target,
    isStale(state: T, updatedAt: string) {
      return (
        (expected !== undefined && expected !== state) ||
        (expectedUpdatedAt !== undefined && expectedUpdatedAt !== updatedAt)
      );
    },
  };
}

export function newId(timestampMs: number): string {
  return generateUuidV7({ timestampMs, randomBytes: crypto.getRandomValues(new Uint8Array(10)) });
}

// 呼び出し元で定義した列のみを渡す。undefined は更新対象から除外する。
export function updateColumns(
  db: D1Database,
  table: "ai_members" | "project_members" | "projects",
  fields: Record<string, string | number | null | undefined>,
  where: string,
  args: (string | number | null)[],
): D1PreparedStatement | undefined {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (entries.length === 0) {
    return undefined;
  }
  return db
    .prepare(`UPDATE ${table} SET ${entries.map(([field]) => `${field} = ?`).join(", ")}
              WHERE ${where} RETURNING *`)
    .bind(...entries.map(([, value]) => value), ...args);
}

export function getMember(db: D1Database, id: string): Promise<MemberRow | null> {
  return db.prepare("SELECT * FROM ai_members WHERE id = ?").bind(id).first<MemberRow>();
}

// 役割マスタの役割プロンプトを読む。役割が無い・削除済みの場合は null（役割なし扱い）。
export async function getMemberRolePrompt(
  db: D1Database,
  roleId: string | null | undefined,
): Promise<string | null> {
  if (!roleId) return null;
  const role = await db
    .prepare("SELECT prompt FROM roles WHERE id = ?")
    .bind(roleId)
    .first<{ prompt: string }>();
  return role?.prompt ?? null;
}

export async function readConnection(db: D1Database, id: string) {
  const [providers, models] = await db.batch([
    db.prepare("SELECT * FROM ai_providers WHERE id = ?").bind(id),
    db.prepare("SELECT * FROM ai_provider_models WHERE provider_id = ?").bind(id),
  ]);
  const provider = providers?.results[0] as ProviderRow | undefined;
  return provider ? { provider, models: (models?.results ?? []) as ProviderModel[] } : null;
}

export type Connection = NonNullable<Awaited<ReturnType<typeof readConnection>>>;

async function requireConnection(db: D1Database, id: string): Promise<Connection> {
  const connection = await readConnection(db, id);
  return connection ?? invalid("provider_id", "not_found");
}

function readDefaults(input: Input) {
  return {
    default_model: nullableIdentifier(input, "default_model"),
    default_effort: nullableIdentifier(input, "default_effort"),
    default_custom_prompt: nullableString(input, "default_custom_prompt"),
  };
}

export function readOverrides(input: Input) {
  return {
    override_model: nullableIdentifier(input, "override_model"),
    override_effort: nullableIdentifier(input, "override_effort"),
    override_custom_prompt: nullableString(input, "override_custom_prompt"),
    project_prompt_append: nullableString(input, "project_prompt_append"),
  };
}

export function mergeOverrides(
  saved: ProjectOverrides,
  patch: Partial<ProjectOverrides>,
): ProjectOverrides {
  return {
    override_model:
      patch.override_model === undefined ? saved.override_model : patch.override_model,
    override_effort:
      patch.override_effort === undefined ? saved.override_effort : patch.override_effort,
    override_custom_prompt:
      patch.override_custom_prompt === undefined
        ? saved.override_custom_prompt
        : patch.override_custom_prompt,
    project_prompt_append:
      patch.project_prompt_append === undefined
        ? saved.project_prompt_append
        : patch.project_prompt_append,
  };
}

export function validateOverridePatch(
  { provider, models }: Connection,
  patch: Partial<ProjectOverrides>,
  modelForEffort: string | null,
): void {
  const result = validateMemberSettings(provider, models, {
    model: patch.override_model,
    effort: patch.override_effort,
    customPrompt: patch.override_custom_prompt,
    projectPromptAppend: patch.project_prompt_append,
    modelForEffort,
  });
  if (!result.ok) {
    const fields = {
      model: "override_model",
      effort: "override_effort",
      customPrompt: "override_custom_prompt",
      projectPromptAppend: "project_prompt_append",
    };
    validationError(result.details.map(({ field, reason }) => ({ field: fields[field], reason })));
  }
}

function validateDefaults(
  { provider, models }: Connection,
  defaults: Partial<MemberDefaults>,
  savedModel: string | null,
): void {
  const result = validateMemberSettings(provider, models, {
    model: defaults.default_model,
    effort: defaults.default_effort,
    customPrompt: defaults.default_custom_prompt,
    modelForEffort: defaults.default_model === undefined ? savedModel : null,
  });
  if (!result.ok) {
    const fields = {
      model: "default_model",
      effort: "default_effort",
      customPrompt: "default_custom_prompt",
      projectPromptAppend: "project_prompt_append",
    };
    validationError(result.details.map(({ field, reason }) => ({ field: fields[field], reason })));
  }
}

function completeDefaults(values: Partial<MemberDefaults>): MemberDefaults {
  return {
    default_model: values.default_model ?? null,
    default_effort: values.default_effort ?? null,
    default_custom_prompt: values.default_custom_prompt ?? null,
  };
}

type DroppedField = "model" | "effort" | "custom_prompt";
type DroppedReason = Adjustment["reason"] | "unsupported" | "model_unresolved" | "not_set";

function droppedReason(
  field: DroppedField,
  after: EffectiveSettings,
  provider: SettingsProvider,
): DroppedReason {
  const adjustment = after.adjustments.find((adjustment) => adjustment.field === field);
  if (adjustment) {
    return adjustment.reason;
  }
  if (field === "effort") {
    if (provider.supports_model_selection === 0 || provider.supports_effort_selection === 0) {
      return "unsupported";
    }
    if (after.model === null || after.adjustments.some(({ field }) => field === "model")) {
      return "model_unresolved";
    }
  }
  if (field === "custom_prompt" && provider.supports_custom_prompt === 0) {
    return "unsupported";
  }
  return "not_set";
}

function droppedSettings(
  before: EffectiveSettings | undefined,
  after: EffectiveSettings,
  provider: SettingsProvider,
) {
  return (["model", "effort", "custom_prompt"] as const)
    .filter((field) => before && before[field] !== null && after[field] === null)
    .map((field) => ({ field, reason: droppedReason(field, after, provider) }));
}

// 表示設定のみ。基本5色は Web の memberThemePalette と同じキーに限定する。
// U-18 の自由色として #rrggbb 形式も受理する（Web 側の isHexThemeColor と同じ形。
// 任意の CSS 文字列は受理しない）。大文字小文字の変換・trimによる入力の補正は行わない。
// undefined = PATCH 欠落（保持）、null = 明示解除。
export function readThemeColor(input: Input): string | null | undefined {
  const value = input.theme_color;
  if (value === undefined || value === null) {
    return value;
  }
  if (
    value === "blue" ||
    value === "green" ||
    value === "purple" ||
    value === "amber" ||
    value === "rose"
  ) {
    return value;
  }
  if (typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)) {
    return value;
  }
  return invalid("theme_color", "invalid_theme_color");
}

// role_id はユーザー編集の表示ラベル割当。保存した prompt はここで読み込まない。
export async function readMemberRoleLabel(db: D1Database, input: Input) {
  const role_id = nullableIdentifier(input, "role_id");
  let role_title = optionalString(input, "role_title")?.trim();
  if (typeof role_id === "string") {
    const role = await db
      .prepare("SELECT name FROM roles WHERE id = ?")
      .bind(role_id)
      .first<{ name: string }>();
    if (!role) return invalid("role_id", "not_found");
    role_title = role.name;
  }
  return { role_id, role_title };
}

export const IMAGE_DATA_URL_MAX_LENGTH = 262_144;
const IMAGE_DATA_URL_PATTERN = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

// Web 側の validProjectImage と同一規則で画像データ URL を検査する。
export function isValidImageDataUrl(value: string): boolean {
  const match = value.match(IMAGE_DATA_URL_PATTERN);
  return Boolean(match && match[0] === value && match[1] && match[1].length % 4 === 0);
}

// アバターの表示用データのみ。値の補正や外部画像取得はしない。
// undefined = PATCH 欠落（保持）、null = 明示解除。
export function readAvatarImageData(input: Input): string | null | undefined {
  const value = input.avatar_image_data;
  if (value === undefined || value === null) {
    return value;
  }
  if (
    typeof value !== "string" ||
    value.length > IMAGE_DATA_URL_MAX_LENGTH ||
    !isValidImageDataUrl(value)
  ) {
    return invalid("avatar_image_data", "invalid_avatar_image_data");
  }
  return value;
}

async function readProfile(db: D1Database, input: Input) {
  return {
    name: input.name === undefined ? undefined : requiredString(input, "name"),
    ...(await readMemberRoleLabel(db, input)),
    icon_preset_id: nullableIdentifier(input, "icon_preset_id"),
    theme_color: readThemeColor(input),
    avatar_image_data: readAvatarImageData(input),
  };
}

export async function prepareMember(db: D1Database, input: Input, timestampMs: number) {
  const profile = await readProfile(db, input);
  const name = profile.name ?? requiredString(input, "name");
  const providerId = requiredString(input, "provider_id");
  const defaults = completeDefaults(readDefaults(input));
  const connection = await requireConnection(db, providerId);
  validateDefaults(connection, defaults, null);

  const member = {
    id: newId(timestampMs),
    name,
    role_title: profile.role_title ?? "",
    role_id: profile.role_id ?? null,
    icon_preset_id: profile.icon_preset_id ?? null,
    theme_color: profile.theme_color ?? null,
    avatar_image_data: profile.avatar_image_data ?? null,
    provider_id: providerId,
    ...defaults,
  };
  return { member, connection, timestamp: new Date(timestampMs).toISOString() };
}

export function insertMember(
  db: D1Database,
  { member, timestamp }: Awaited<ReturnType<typeof prepareMember>>,
  activeProjectId: string | null = null,
) {
  return db
    .prepare(
      `INSERT INTO ai_members
         (id, name, role_title, role_id, icon_preset_id, theme_color, avatar_image_data, provider_id, default_model, default_effort,
          default_custom_prompt, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (? IS NULL OR EXISTS (SELECT 1 FROM projects WHERE id = ? AND status = 'active'))
         AND (? IS NULL OR EXISTS (SELECT 1 FROM roles WHERE id = ? AND name = ?))
       RETURNING *`,
    )
    .bind(
      member.id,
      member.name,
      member.role_title,
      member.role_id,
      member.icon_preset_id,
      member.theme_color,
      member.avatar_image_data,
      member.provider_id,
      member.default_model,
      member.default_effort,
      member.default_custom_prompt,
      timestamp,
      timestamp,
      activeProjectId,
      activeProjectId,
      member.role_id,
      member.role_id,
      member.role_title,
    );
}

async function memberView(
  member: MemberRow,
  { provider, models }: Connection,
  rolePrompt: string | null,
) {
  return {
    ...member,
    provider_display_name: provider.display_name,
    capabilities: {
      supports_model_selection: provider.supports_model_selection,
      supports_effort_selection: provider.supports_effort_selection,
      supports_custom_prompt: provider.supports_custom_prompt,
      supports_usage_reporting: provider.supports_usage_reporting,
      supports_server_session: provider.supports_server_session,
      supports_file_injection: provider.supports_file_injection,
      supports_streaming: provider.supports_streaming,
      observed_model_only: provider.observed_model_only,
    },
    effective_settings: await resolveEffectiveSettings(provider, models, {
      ...member,
      role_prompt: rolePrompt,
    }),
  };
}

export function registerMemberRoutes(
  app: Hono<AppEnv>,
  { now = Date.now, budget }: RouteOptions = {},
): void {
  app.get(path, async (c) => {
    const db = c.env.APP_DB;
    const [[members, providers, models], jobsByMember] = await Promise.all([
      db.batch([
        db
          .prepare(
            `SELECT * FROM ai_members
             WHERE (? = 1 OR is_archived = 0) AND instr(lower(name), lower(?)) > 0
             ORDER BY name, id`,
          )
          .bind(Number(c.req.query("include_archived") === "1"), c.req.query("q") ?? ""),
        db.prepare("SELECT * FROM ai_providers"),
        db.prepare("SELECT * FROM ai_provider_models"),
      ]),
      countJobsByMember(db),
    ]);
    const connections = new Map<string, Connection>();
    for (const provider of (providers?.results ?? []) as ProviderRow[]) {
      connections.set(provider.id, { provider, models: [] });
    }
    for (const model of (models?.results ?? []) as ProviderModel[]) {
      connections.get(model.provider_id)?.models.push(model);
    }
    return c.json({
      members: await Promise.all(
        ((members?.results ?? []) as MemberRow[]).map(async (member) => {
          const connection = connections.get(member.provider_id);
          if (!connection) {
            throw new Error("Missing member provider");
          }
          return {
            ...(await memberView(
              member,
              connection,
              await getMemberRolePrompt(db, member.role_id),
            )),
            jobs: jobsByMember.get(member.id) ?? { queued: 0, running: 0 },
          };
        }),
      ),
    });
  });

  app.post(path, async (c) => {
    const db = c.env.APP_DB;
    const prepared = await prepareMember(db, await readInput(c.req.raw), now());
    const member = await insertMember(db, prepared).first<MemberRow>();
    if (!member) {
      const roleId = prepared.member.role_id;
      if (roleId !== null) {
        const role = await db
          .prepare("SELECT name FROM roles WHERE id = ?")
          .bind(roleId)
          .first<{ name: string }>();
        if (!role) return invalid("role_id", "not_found");
        return c.json({ error: "stale_state" }, 409);
      }
      throw new Error("Member insert returned no row");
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
            targetType: "ai_member",
            targetId: member.id,
            summary: { operation: "member.create", result: "ok" },
          },
          prepared.timestamp,
          budget,
        );
      } catch {
        // 監査記録の失敗で、確定済みの作成を失敗扱いにしない。
      }
    }
    return c.json(
      await memberView(member, prepared.connection, await getMemberRolePrompt(db, member.role_id)),
      201,
    );
  });

  app.get(`${path}/:id`, async (c) => {
    const db = c.env.APP_DB;
    const member = await getMember(db, c.req.param("id"));
    if (!member) {
      return c.json({ error: "not_found" }, 404);
    }
    const [connection, jobs] = await Promise.all([
      requireConnection(db, member.provider_id),
      countJobsForMember(db, member.id),
    ]);
    return c.json({
      ...(await memberView(member, connection, await getMemberRolePrompt(db, member.role_id))),
      jobs,
    });
  });

  app.patch(`${path}/:id`, async (c) => {
    const db = c.env.APP_DB;
    const member = await getMember(db, c.req.param("id"));
    if (!member) {
      return c.json({ error: "not_found" }, 404);
    }
    const input = await readInput(c.req.raw);
    if ("provider_id" in input) {
      return invalid("provider_id", "use_switch_provider");
    }
    const profile = await readProfile(db, input);
    const defaults = readDefaults(input);
    const connection = await requireConnection(db, member.provider_id);
    validateDefaults(connection, defaults, member.default_model);
    const fields = { ...profile, ...defaults };
    if (Object.values(fields).every((value) => value === undefined)) {
      return c.json(
        await memberView(member, connection, await getMemberRolePrompt(db, member.role_id)),
      );
    }
    const roleId = typeof profile.role_id === "string" ? profile.role_id : null;
    const roleWhere =
      roleId === null
        ? "id = ? AND updated_at = ?"
        : "id = ? AND updated_at = ? AND EXISTS (SELECT 1 FROM roles WHERE id = ? AND name = ?)";
    const roleArgs =
      roleId === null
        ? [member.id, member.updated_at]
        : [member.id, member.updated_at, roleId, profile.role_title ?? ""];
    const updated = await updateColumns(
      db,
      "ai_members",
      { ...fields, updated_at: nextTimestamp(now, member.updated_at) },
      roleWhere,
      roleArgs,
    )?.first<MemberRow>();
    if (updated) {
      const actorId = c.get("appUserId");
      const changedFields = (Object.keys(fields) as (keyof typeof fields)[]).filter(
        (field) => fields[field] !== undefined && member[field] !== updated[field],
      );
      if (actorId && changedFields.length > 0) {
        try {
          await recordAuditCounted(
            db,
            {
              actorType: "user",
              actorId,
              eventType: AUDIT_EVENT_TYPES.adminOperation,
              targetType: "ai_member",
              targetId: updated.id,
              summary: { operation: "member.update", result: "ok", changed_fields: changedFields },
            },
            new Date(now()).toISOString(),
            budget,
          );
        } catch {
          // 監査記録の失敗で、確定済みの更新を失敗扱いにしない。
        }
      }
      return c.json(
        await memberView(updated, connection, await getMemberRolePrompt(db, updated.role_id)),
      );
    }
    const latest = await getMember(db, member.id);
    if (latest && roleId !== null) {
      const role = await db
        .prepare("SELECT name FROM roles WHERE id = ?")
        .bind(roleId)
        .first<{ name: string }>();
      if (!role) return invalid("role_id", "not_found");
    }
    return latest
      ? c.json({ error: "stale_state", current: latest }, 409)
      : c.json({ error: "not_found" }, 404);
  });

  app.post(`${path}/:id/archive`, async (c) => {
    const transition = readTransition(
      await readInput(c.req.raw),
      "is_archived",
      isFlag,
      "expected_0_or_1",
    );
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const load = () =>
      db
        .prepare("SELECT is_archived, updated_at FROM ai_members WHERE id = ?")
        .bind(id)
        .first<Pick<MemberRow, "is_archived" | "updated_at">>();
    const current = await load();
    if (!current) {
      return c.json({ error: "not_found" }, 404);
    }
    if (transition.target === current.is_archived) {
      return c.json({ ...current, jobs: await countJobsForMember(db, id) });
    }
    if (transition.isStale(current.is_archived, current.updated_at)) {
      return c.json({ error: "stale_state", current }, 409);
    }
    const updated = await db
      .prepare(
        `UPDATE ai_members SET is_archived = ?, updated_at = ?
         WHERE id = ? AND is_archived = ? AND updated_at = ?
         RETURNING is_archived, updated_at`,
      )
      .bind(
        transition.target,
        nextTimestamp(now, current.updated_at),
        id,
        current.is_archived,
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
              targetType: "ai_member",
              targetId: id,
              summary: { operation: "member.archive", result: "ok" },
            },
            new Date(now()).toISOString(),
            budget,
          );
        } catch {
          // 監査記録の失敗で、確定済みの状態変更を失敗扱いにしない。
        }
      }
      return c.json({ ...updated, jobs: await countJobsForMember(db, id) });
    }
    const latest = await load();
    return latest
      ? c.json({ error: "stale_state", current: latest }, 409)
      : c.json({ error: "not_found" }, 404);
  });

  app.post(`${path}/:id/switch-provider`, async (c) => {
    const db = c.env.APP_DB;
    const id = c.req.param("id");
    const member = await getMember(db, id);
    if (!member) {
      return c.json({ error: "not_found" }, 404);
    }
    const input = await readInput(c.req.raw);
    const providerId = requiredString(input, "provider_id");
    const connection = await requireConnection(db, providerId);
    const defaults = completeDefaults(readDefaults(input));
    validateDefaults(connection, defaults, null);

    const { results: assignments } = await db
      .prepare("SELECT * FROM project_members WHERE member_id = ? ORDER BY project_id, id")
      .bind(id)
      .all<AssignmentRow>();
    const assignmentsById = new Map(assignments.map((assignment) => [assignment.id, assignment]));
    const patches = new Map<string, ReturnType<typeof readOverrides>>();
    const updates = input.assignment_updates === undefined ? [] : input.assignment_updates;
    if (!Array.isArray(updates)) {
      return invalid("assignment_updates", "expected_array");
    }
    for (const value of updates) {
      const item = asInput(value, "assignment_updates");
      const assignmentId = requiredString(item, "project_member_id");
      const assignment = assignmentsById.get(assignmentId);
      if (!assignment) {
        return invalid("project_member_id", "not_assigned_to_member");
      }
      if (patches.has(assignmentId)) {
        return invalid("project_member_id", "duplicate");
      }
      const patch = readOverrides(item);
      const combined = mergeOverrides(assignment, patch);
      validateOverridePatch(connection, patch, combined.override_model ?? defaults.default_model);
      patches.set(assignmentId, patch);
    }

    const previousConnection =
      member.provider_id === providerId
        ? connection
        : await requireConnection(db, member.provider_id);
    const rolePrompt = await getMemberRolePrompt(db, member.role_id);
    const resolveBefore = (assignment?: ProjectOverrides) =>
      resolveEffectiveSettings(
        previousConnection.provider,
        previousConnection.models,
        { ...member, role_prompt: rolePrompt },
        assignment,
      );
    const resolveAfter = (assignment?: ProjectOverrides) =>
      resolveEffectiveSettings(
        connection.provider,
        connection.models,
        { ...defaults, role_prompt: rolePrompt },
        assignment,
      );

    const [memberBefore, memberAfter] = await Promise.all([resolveBefore(), resolveAfter()]);
    const memberDropped = droppedSettings(memberBefore, memberAfter, connection.provider);

    const applied = input.confirm === true;
    let impactRows = assignments;
    if (applied) {
      const timestamp = new Date(now()).toISOString();
      const statements: D1PreparedStatement[] = [
        db
          .prepare(
            `UPDATE ai_members
             SET provider_id = ?, default_model = ?, default_effort = ?, default_custom_prompt = ?,
                 updated_at = max(?, strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds'))
             WHERE id = ?`,
          )
          .bind(
            providerId,
            defaults.default_model,
            defaults.default_effort,
            defaults.default_custom_prompt,
            timestamp,
            id,
          ),
      ];
      for (const [assignmentId, patch] of patches) {
        const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
        if (entries.length > 0) {
          statements.push(
            db
              .prepare(
                `UPDATE project_members
                 SET ${entries.map(([field]) => `${field} = ?`).join(", ")},
                     updated_at = max(?, strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds'))
                 WHERE id = ? AND member_id = ?`,
              )
              .bind(...entries.map(([, value]) => value), timestamp, assignmentId, id),
          );
        }
      }
      statements.push(
        db
          .prepare("SELECT * FROM project_members WHERE member_id = ? ORDER BY project_id, id")
          .bind(id),
      );
      const results = await db.batch<AssignmentRow>(statements);
      impactRows = results.at(-1)?.results ?? [];
      const actorId = c.get("appUserId");
      if (actorId && (results[0]?.meta.changes ?? 0) > 0) {
        const memberChanged =
          member.provider_id !== providerId ||
          member.default_model !== defaults.default_model ||
          member.default_effort !== defaults.default_effort ||
          member.default_custom_prompt !== defaults.default_custom_prompt;
        const assignmentChanged = impactRows.some((assignment) => {
          const before = assignmentsById.get(assignment.id);
          const patch = patches.get(assignment.id);
          return (
            before &&
            patch &&
            (Object.keys(patch) as (keyof ProjectOverrides)[]).some(
              (field) => patch[field] !== undefined && before[field] !== assignment[field],
            )
          );
        });
        if (memberChanged || assignmentChanged) {
          try {
            await recordAuditCounted(
              db,
              {
                actorType: "user",
                actorId,
                eventType: AUDIT_EVENT_TYPES.adminOperation,
                targetType: "ai_member",
                targetId: id,
                summary: {
                  operation: "member.switch_provider",
                  result: "ok",
                  changed_fields: ["provider_id"],
                },
              },
              timestamp,
              budget,
            );
          } catch {
            // 監査記録の失敗で、確定済みの差し替えを失敗扱いにしない。
          }
        }
      }
    }

    const impact = await Promise.all(
      impactRows.map(async (assignment) => {
        const previous = assignmentsById.get(assignment.id);
        const [before, after] = await Promise.all([
          previous ? resolveBefore(previous) : undefined,
          resolveAfter(
            applied ? assignment : mergeOverrides(assignment, patches.get(assignment.id) ?? {}),
          ),
        ]);
        return {
          project_member_id: assignment.id,
          project_id: assignment.project_id,
          is_active: assignment.is_active,
          effective_settings: after,
          dropped: droppedSettings(before, after, connection.provider),
        };
      }),
    );
    return c.json({ applied, impact, member_dropped: memberDropped });
  });
}
