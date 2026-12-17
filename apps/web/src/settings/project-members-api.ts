import { type Adjacent, position } from "../tasks/store";
import {
  check,
  type Defaults,
  date,
  type Effective,
  effective,
  failure,
  flag,
  id,
  isAuth,
  type Member,
  nonempty,
  nullable,
  Problem,
  problem,
  record,
  request,
  rows,
  safeId,
  str,
  unique,
  verifyValues,
} from "./members-api";
import type { BinaryFlag, ProviderItem } from "./types";

export type Overrides = {
  override_model: string | null;
  override_effort: string | null;
  override_custom_prompt: string | null;
  project_prompt_append: string | null;
};
export const emptyOverrides: Overrides = {
  override_model: null,
  override_effort: null,
  override_custom_prompt: null,
  project_prompt_append: null,
};
export type Assignment = Overrides & {
  id: string;
  project_id: string;
  member_id: string;
  sort_order: number;
  is_active: BinaryFlag;
  updated_at: string;
  member: Pick<
    Member,
    | "name"
    | "role_title"
    | "icon_preset_id"
    | "provider_id"
    | "provider_display_name"
    | "is_archived"
  >;
  effective_settings: Effective;
};
type Project = { id: string; name: string; status: "active" | "archived" };
export type Membership = { project: Project; row: Assignment };
export function parseAssignment(data: unknown, project: string): Assignment {
  const o = record(data),
    m = record(o.member);
  check(
    o.project_id === project &&
      typeof o.sort_order === "number" &&
      Number.isSafeInteger(o.sort_order),
  );
  return {
    id: id(o.id),
    member_id: id(o.member_id),
    project_id: project,
    sort_order: o.sort_order,
    is_active: flag(o.is_active),
    updated_at: date(o.updated_at),
    override_model: nullable(o.override_model),
    override_effort: nullable(o.override_effort),
    override_custom_prompt: nullable(o.override_custom_prompt),
    project_prompt_append: nullable(o.project_prompt_append),
    member: {
      name: nonempty(m.name),
      role_title: str(m.role_title),
      icon_preset_id: nullable(m.icon_preset_id),
      provider_id: id(m.provider_id),
      provider_display_name: nonempty(m.provider_display_name),
      is_archived: flag(m.is_archived),
    },
    effective_settings: effective(o.effective_settings),
  };
}
const path = (project: string) => "projects/" + safeId(project) + "/members";
export function assignments(project: string, s: AbortSignal) {
  return request(
    path(project),
    (o) => {
      const list = unique(rows(o.assignments, (x) => parseAssignment(x, project)));
      check(new Set(list.map((a) => a.member_id)).size === list.length);
      return list;
    },
    s,
  );
}
export async function allAssignments(s: AbortSignal): Promise<Membership[] | null> {
  try {
    const projects = await request(
      "projects?include_archived=1",
      (o) =>
        unique(
          rows(o.projects, (x): Project => {
            const p = record(x);
            check(p.status === "active" || p.status === "archived");
            return { id: id(p.id), name: nonempty(p.name), status: p.status };
          }),
        ),
      s,
    );
    const parts = await Promise.allSettled(
      projects.map(async (project) =>
        (await assignments(project.id, s)).map((row) => ({ project, row })),
      ),
    );
    const errors = parts.flatMap((r) => (r.status === "rejected" ? [problem(r.reason)] : []));
    const auth = errors.find((p) => p.kind === "forbidden") ?? errors.find(isAuth);
    if (auth) throw auth;
    return errors.length ? null : parts.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  } catch (e) {
    if (isAuth(problem(e))) throw e;
    return null;
  }
}
export function activeFor(list: Membership[] | null, member: string) {
  return list?.filter((a) => a.row.member_id === member && a.row.is_active === 1) ?? null;
}
export function affected(list: Membership[] | null, member: string) {
  return (
    activeFor(list, member)?.filter((a) => a.row.effective_settings.adjustments.length > 0) ?? null
  );
}
export function stateFor(list: Assignment[], member: string) {
  const a = list.find((r) => r.member_id === member);
  return !a ? "未配属" : a.is_active ? "配属済み" : "解除済み（設定保持あり）";
}
export function overrides(a: Overrides): Overrides {
  return {
    override_model: a.override_model,
    override_effort: a.override_effort,
    override_custom_prompt: a.override_custom_prompt,
    project_prompt_append: a.project_prompt_append,
  };
}
export function overridePatch(
  o: Overrides,
  p: ProviderItem,
  d: Defaults,
  saved: Overrides = emptyOverrides,
) {
  const patch: Partial<Overrides> = {};
  for (const key of Object.keys(emptyOverrides) as (keyof Overrides)[])
    if (o[key] !== saved[key]) patch[key] = o[key];
  verifyValues(
    p,
    patch.override_model ?? null,
    patch.override_effort ?? null,
    patch.override_custom_prompt ?? patch.project_prompt_append ?? null,
    o.override_model ?? d.default_model,
  );
  return patch;
}
export const addMember = (project: string, memberId: string | null, body: object, s: AbortSignal) =>
  request(
    path(project) + (memberId === null ? "/new" : ""),
    (o) => {
      const a = parseAssignment(o, project);
      check(!memberId || a.member_id === memberId);
      if (o.reactivated === false) throw failure(409, "ASSIGN");
      check(a.is_active === 1);
      return a;
    },
    s,
    memberId === null ? "CREATE" : "ASSIGN",
    memberId === null ? body : { ...body, member_id: memberId },
  );
export const editAssignment = (a: Assignment, body: Partial<Overrides>, s: AbortSignal) =>
  request(
    path(a.project_id) + "/" + safeId(a.id),
    (o) => {
      const latest = parseAssignment(o, a.project_id);
      check(latest.id === a.id && latest.member_id === a.member_id);
      return latest;
    },
    s,
    "PATCH",
    body,
  );
export function parseTransition(a: Assignment, target: BinaryFlag, o: Record<string, unknown>) {
  if (target === 1 && o.reactivated === false) {
    const blocked = parseAssignment(o, a.project_id);
    check(
      blocked.id === a.id &&
        blocked.member_id === a.member_id &&
        blocked.is_active === 0 &&
        Date.parse(blocked.updated_at) >= Date.parse(a.updated_at),
    );
    return blocked;
  }
  check(flag(o.is_active) === target);
  date(o.updated_at);
  return null;
}
export const transition = (
  a: Assignment,
  target: BinaryFlag,
  s: AbortSignal,
  onActive?: (row: Assignment) => void,
) =>
  request(
    path(a.project_id) + "/" + safeId(a.id) + "/active",
    (o) => {
      const blocked = parseTransition(a, target, o);
      if (!blocked) {
        const updated = date(o.updated_at);
        check(Date.parse(updated) >= Date.parse(a.updated_at));
        if (!s.aborted) onActive?.({ ...a, is_active: target, updated_at: updated });
      }
      return blocked;
    },
    s,
    "POST",
    { is_active: target, expected_is_active: a.is_active, expected_updated_at: a.updated_at },
  );
export async function reactivate(
  a: Assignment,
  patch: Partial<Overrides>,
  s: AbortSignal,
  onSettingsSaved?: (saved: Assignment) => void,
  onActive?: (row: Assignment) => void,
) {
  const changed = Object.keys(patch).length > 0;
  const latest = changed ? await editAssignment(a, patch, s) : a;
  if (changed && !s.aborted) onSettingsSaved?.(latest);
  if (latest.is_active !== 0 || s.aborted) throw failure(0, "POST");
  try {
    return await transition(latest, 1, s, onActive);
  } catch (e) {
    if (changed && !isAuth(problem(e)) && problem(e).kind !== "stale") throw failure(0, "POST");
    throw e;
  }
}

// position と同じ変換で移動を照合。タスク固有の隣接 ID のキー名や API に依存しない。
export function newOrder<T extends { id: string; title: string }>(list: T[], move: Adjacent) {
  const key = JSON.stringify(move);
  for (const row of list) {
    const others = list.filter((r) => r.id !== row.id);
    for (let i = 0; i < list.length; i++) {
      const candidate = position(list, row.id, i);
      if (candidate && JSON.stringify(candidate) === key) {
        others.splice(i, 0, row);
        return others;
      }
    }
  }
  throw new Problem("rejected", "並び順を確認してください");
}
export const reorder = (project: string, rows: Assignment[], s: AbortSignal) => {
  const order = rows.filter((r) => r.is_active === 1).map((r) => r.id);
  return request(
    path(project) + "/reorder",
    (o) => {
      check(Array.isArray(o.order) && JSON.stringify(o.order) === JSON.stringify(order));
    },
    s,
    "POST",
    { order },
  );
};
