import {
  check,
  date,
  failure,
  id,
  nonempty,
  Problem,
  record,
  rows,
  safeId,
  str,
  unique,
} from "./members-api";

export interface Role {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly sort_order: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export type RoleCreateInput = {
  name: string;
  description?: string;
  prompt?: string;
};

export type RoleUpdateInput = {
  name?: string;
  description?: string;
  prompt?: string;
  sort_order?: number;
};

function integer(value: unknown): number {
  check(typeof value === "number" && Number.isSafeInteger(value));
  return value;
}

export function parseRole(value: unknown): Role {
  const o = record(value);
  return {
    id: id(o.id),
    name: nonempty(o.name),
    description: str(o.description),
    prompt: str(o.prompt),
    sort_order: integer(o.sort_order),
    created_at: date(o.created_at),
    updated_at: date(o.updated_at),
  };
}

function parseRoles(value: unknown): Role[] {
  const result = unique(rows(value, parseRole));
  check(result.every((r, i) => i === 0 || result[i - 1]!.sort_order <= r.sort_order));
  return result;
}

function rolePath(value: string): string {
  try {
    return "roles/" + safeId(id(value));
  } catch {
    throw new Problem("rejected", "対象の役割を確認できません");
  }
}

function nameForWrite(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new Problem("rejected", "役割名を入力してください");
  return value.trim();
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Problem("rejected", "文字列を入力してください");
  return value;
}

function createBody(input: RoleCreateInput): RoleCreateInput {
  const name = nameForWrite(input.name);
  const description = optionalText(input.description);
  const prompt = optionalText(input.prompt);
  return {
    name,
    ...(description === undefined ? {} : { description }),
    ...(prompt === undefined ? {} : { prompt }),
  };
}

function updateBody(input: RoleUpdateInput): RoleUpdateInput {
  const patch: RoleUpdateInput = {};
  if (input.name !== undefined) patch.name = nameForWrite(input.name);
  const description = optionalText(input.description);
  if (description !== undefined) patch.description = description;
  const prompt = optionalText(input.prompt);
  if (prompt !== undefined) patch.prompt = prompt;
  if (input.sort_order !== undefined) {
    if (!Number.isSafeInteger(input.sort_order))
      throw new Problem("rejected", "並び順は整数を指定してください");
    patch.sort_order = input.sort_order;
  }
  if (!Object.keys(patch).length) throw new Problem("rejected", "変更する項目を指定してください");
  return patch;
}

type Method = "GET" | "CREATE" | "PATCH" | "DELETE";

// members-api の既存 Problem／failure と同じ分類を使う。
// DELETE は既存 request() の method 契約外なので役割専用の薄いラッパに限定する。
// HTTP応答・JSON・対象/入力との照合が不足した変更は、反映済みとしない。
async function roleRequest<T>(
  path: string,
  method: Method,
  parse: (data: Record<string, unknown>) => T,
  signal?: AbortSignal,
  body?: RoleCreateInput | RoleUpdateInput,
): Promise<T> {
  try {
    const res = await fetch("/api/v1/" + path, {
      method: method === "CREATE" ? "POST" : method,
      credentials: "same-origin",
      ...(signal ? { signal } : {}),
      headers: body
        ? { Accept: "application/json", "Content-Type": "application/json" }
        : { Accept: "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    // 成否不明を再送しない。サーバーの任意エラー本文は表示に流さない。
    if (res.status !== (method === "CREATE" ? 201 : 200)) throw failure(res.status, method);

    const value: unknown = await res.json();
    signal?.throwIfAborted();
    return parse(record(value));
  } catch (error) {
    if (error instanceof Problem) throw error;
    throw failure(0, method);
  }
}

function echoed(role: Role, patch: RoleUpdateInput): boolean {
  return (
    (patch.name === undefined || role.name === patch.name) &&
    (patch.description === undefined || role.description === patch.description) &&
    (patch.prompt === undefined || role.prompt === patch.prompt) &&
    (patch.sort_order === undefined || role.sort_order === patch.sort_order)
  );
}

export function fetchRoles(signal?: AbortSignal): Promise<Role[]> {
  return roleRequest("roles", "GET", (data) => parseRoles(data.roles), signal);
}

export async function createRole(input: RoleCreateInput, signal?: AbortSignal): Promise<Role> {
  const body = createBody(input);
  return roleRequest(
    "roles",
    "CREATE",
    (data) => {
      const role = parseRole(data.role);
      check(echoed(role, body));
      return role;
    },
    signal,
    body,
  );
}

export async function updateRole(
  roleId: string,
  input: RoleUpdateInput,
  signal?: AbortSignal,
): Promise<Role> {
  const path = rolePath(roleId);
  const body = updateBody(input);
  return roleRequest(
    path,
    "PATCH",
    (data) => {
      const role = parseRole(data.role);
      check(role.id === roleId && echoed(role, body));
      return role;
    },
    signal,
    body,
  );
}

export async function deleteRole(roleId: string, signal?: AbortSignal): Promise<{ ok: true }> {
  return roleRequest<{ ok: true }>(
    rolePath(roleId),
    "DELETE",
    (data) => {
      check(data.ok === true);
      return { ok: true };
    },
    signal,
  );
}
