import type { RpgFrameTier } from "@ai-chat-app/shared";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { findMemberIconPreset } from "../components/member/member-icon-presets";
import { isMemberThemeColor } from "../components/member/member-theme-color";
import { validProjectImage } from "../frame/project-list-metadata";
import { fetchProvidersList, parseIsoDateTimeMs } from "./providers-api";
import type { BinaryFlag, MemberThemePreference, ProviderItem } from "./types";

export type Defaults = {
  default_model: string | null;
  default_effort: string | null;
  default_custom_prompt: string | null;
};
export type Profile = Defaults &
  MemberThemePreference & {
    name: string;
    role_title: string;
    // 役職は role_id で紐付け、サーバーが role_title を同期する。
    role_id: string | null;
    // 顔写真はデータ URL 文字列で保持する。
    avatar_image_data: string | null;
    icon_preset_id: string | null;
    provider_id: string;
  };
export const emptyProfile: Profile = {
  name: "",
  role_title: "",
  role_id: null,
  avatar_image_data: null,
  icon_preset_id: null,
  theme_color: null,
  provider_id: "",
  default_model: null,
  default_effort: null,
  default_custom_prompt: null,
};
export type Issue = { field: string; reason: string };
export type Effective = {
  model: string | null;
  effort: string | null;
  custom_prompt: string | null;
  adjustments: (Issue & { savedValue: string | null })[];
};
export type Member = Profile & {
  id: string;
  is_archived: BinaryFlag;
  provider_display_name: string;
  updated_at: string;
  effective_settings: Effective;
  observed_model?: string;
  rpg_level: number | null;
  rpg_exp: number | null;
  rpg_frame_tier: RpgFrameTier | null;
  total_active_sec: number | null;
  completed_tasks_count: number | null;
  created_docs_count: number | null;
};
export type Impact = {
  project_member_id: string;
  project_id: string;
  is_active: BinaryFlag;
  effective_settings: Effective;
  dropped: Issue[];
};
export const safeId = (id: string) => encodeURIComponent(id);
export class Problem extends Error {
  constructor(
    readonly kind:
      | "read"
      | "auth"
      | "forbidden"
      | "stale"
      | "conflict"
      | "rejected"
      | "unknown"
      | "creation",
    msg: string,
  ) {
    super(msg);
  }
}
const explanations: Record<string, string> = {
  model_unavailable: "このモデルは現在無効です",
  default_model_not_unique: "既定モデルを特定できません",
  no_explicit_efforts: "推論レベルの候補がありません",
  effort_unavailable: "選択中のモデルではこの推論レベルは選択できません",
  invalid_allowed_efforts: "推論レベルの候補を確認できません",
  unsupported: "この接続は非対応",
  not_set: "未設定",
  model_unresolved: "モデル未解決",
  expected_nonempty_string: "空欄にできない項目があります",
  member_archived: "名鑑で復帰後に再配属できます",
  project_archived: "アーカイブ済みプロジェクトのためメンバー編成は変更できません",
  not_assigned_to_member: "配属先が変更されました",
  not_found: "対象が見つかりません",
  duplicate: "同じ配属が重複しています",
  expected_string: "文字列を指定してください",
  use_switch_provider: "接続先の差し替えから変更してください",
};
export function explainValidation(code: string) {
  return Object.hasOwn(explanations, code)
    ? explanations[code]
    : "入力内容と最新の設定を確認してください";
}
export function failure(status: number, method: string, reason?: string): Problem {
  if (status === 403) return new Problem("forbidden", "このアカウントでは利用できません");
  if (status === 401) return new Problem("auth", "セッションの有効期限が切れました");
  if (method === "GET") return new Problem("read", "取得できませんでした");
  if (status === 409)
    return new Problem("stale", "別の操作で状態が変更されました。最新の内容を確認してください");
  if (status === 400 && reason === "expected_all_active_assignment_ids")
    return new Problem(
      "conflict",
      "編成が更新されたため、並び順を保存できませんでした。最新の一覧で並び直してください",
    );
  if (status === 400 || status === 404)
    return new Problem(
      "rejected",
      status === 404
        ? "対象が見つかりません"
        : "保存できませんでした：" +
            (reason ? explainValidation(reason) : "入力内容を確認してください"),
    );
  return method === "CREATE"
    ? new Problem("creation", "作成できたか確認できません。最新の一覧を確認してください")
    : new Problem("unknown", "変更が反映されたか確認できません。最新の状態を確認してください");
}
export function problem(e: unknown): Problem {
  return e instanceof Problem ? e : failure(0, "GET");
}
export function check(ok: unknown): asserts ok {
  if (!ok) throw Error("invalid response");
}
export function record(x: unknown): Record<string, unknown> {
  check(x && typeof x === "object" && !Array.isArray(x));
  return x as Record<string, unknown>;
}
export function str(x: unknown) {
  check(typeof x === "string");
  return x;
}
export function nonempty(x: unknown) {
  const s = str(x);
  check(s.trim() !== "");
  return s;
}
export function id(x: unknown) {
  const s = nonempty(x);
  check(s !== "." && s !== "..");
  return s;
}
export function date(x: unknown) {
  const s = str(x);
  check(parseIsoDateTimeMs(s) !== null);
  return s;
}
export function nullable(x: unknown) {
  return x === null ? null : str(x);
}
export function flag(x: unknown): BinaryFlag {
  check(x === 0 || x === 1);
  return x;
}
export function count(x: unknown) {
  check(typeof x === "number" && Number.isSafeInteger(x) && x >= 0);
  return x;
}
export function rows<T>(x: unknown, parse: (elt: unknown) => T) {
  check(Array.isArray(x));
  return x.map((v: unknown) => parse(v));
}
export function unique<T extends { id: string }>(list: T[]) {
  check(new Set(list.map((x) => x.id)).size === list.length);
  return list;
}
function issue(x: unknown) {
  const o = record(x);
  return { field: id(o.field), reason: id(o.reason) };
}
export function effective(x: unknown): Effective {
  const o = record(x);
  return {
    model: nullable(o.model),
    effort: nullable(o.effort),
    custom_prompt: nullable(o.custom_prompt),
    adjustments: rows(o.adjustments, (a) => ({
      ...issue(a),
      savedValue: nullable(record(a).savedValue),
    })),
  };
}
// 並列取得の一部が先に失敗しても、他の 403/401 を通常の更新失敗で隠さない。
export async function together<T extends readonly unknown[]>(reads: readonly [...T]) {
  const parts = await Promise.allSettled(reads);
  const errors = parts.flatMap((p) => (p.status === "rejected" ? [problem(p.reason)] : []));
  if (errors.length)
    throw errors.find((p) => p.kind === "forbidden") ?? errors.find(isAuth) ?? errors[0];
  return parts.map((p) => (p.status === "fulfilled" ? p.value : undefined)) as {
    -readonly [K in keyof T]: Awaited<T[K]>;
  };
}
export async function request<T>(
  path: string,
  parse: (data: Record<string, unknown>) => T,
  signal: AbortSignal,
  method: "GET" | "POST" | "CREATE" | "ASSIGN" | "PATCH" | "PREVIEW" = "GET",
  body?: object,
): Promise<T> {
  const action = method === "PREVIEW" ? "GET" : method;
  try {
    const res = await fetch("/api/v1/" + path, {
      method: method === "CREATE" || method === "PREVIEW" || method === "ASSIGN" ? "POST" : method,
      credentials: "same-origin",
      signal,
      headers: body
        ? { "Content-Type": "application/json", Accept: "application/json" }
        : { Accept: "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (
      res.status !== (method === "CREATE" ? 201 : 200) &&
      !(method === "ASSIGN" && res.status === 201)
    ) {
      let reason: string | undefined;
      if (res.status === 400)
        try {
          const raw = record(await res.json());
          if (raw.error === "validation_error" && Array.isArray(raw.details))
            reason = str(record(raw.details[0]).reason);
        } catch {
          /* 確定拒否 */
        }
      throw failure(
        res.status,
        method === "PREVIEW" && res.status === 400 ? "POST" : action,
        reason,
      );
    }
    const data: unknown = await res.json();
    signal.throwIfAborted();
    return parse(record(data));
  } catch (e) {
    if (e instanceof Problem) throw e;
    throw failure(0, action);
  }
}
const stat = (x: unknown) => (x == null ? null : count(x));
export function parseMember(x: unknown): Member {
  const o = record(x),
    t = o.rpg_frame_tier;
  return {
    id: id(o.id),
    name: nonempty(o.name),
    role_title: str(o.role_title),
    // 旧応答では欠落しうるため、欠落・不正値は null として扱う。
    role_id: typeof o.role_id === "string" ? o.role_id : null,
    avatar_image_data: validProjectImage(o.avatar_image_data) ? o.avatar_image_data : null,
    icon_preset_id: nullable(o.icon_preset_id),
    // Preserve absence in legacy responses, never accept arbitrary CSS strings.
    theme_color: isMemberThemeColor(o.theme_color)
      ? o.theme_color
      : o.theme_color === null
        ? null
        : undefined,
    provider_id: id(o.provider_id),
    provider_display_name: nonempty(o.provider_display_name),
    default_model: nullable(o.default_model),
    default_effort: nullable(o.default_effort),
    default_custom_prompt: nullable(o.default_custom_prompt),
    is_archived: flag(o.is_archived),
    updated_at: date(o.updated_at),
    effective_settings: effective(o.effective_settings),
    observed_model: typeof o.observed_model === "string" ? o.observed_model : undefined,
    rpg_level: stat(o.rpg_level),
    rpg_exp: stat(o.rpg_exp),
    rpg_frame_tier: t === "bronze" || t === "silver" || t === "gold" || t === "epic" ? t : null,
    total_active_sec: stat(o.total_active_sec),
    completed_tasks_count: stat(o.completed_tasks_count),
    created_docs_count: stat(o.created_docs_count),
  };
}
export async function providers(s: AbortSignal) {
  const data = await fetchProvidersList(s);
  if (!data.ok) throw failure(data.status ?? 0, "GET");
  return unique(data.providers);
}
export const members = (s: AbortSignal, q = "", archived = false) =>
  request(
    "members?q=" + encodeURIComponent(q) + (archived ? "&include_archived=1" : ""),
    (o) => unique(rows(o.members, parseMember)),
    s,
  );
export const member = (key: string, s: AbortSignal) =>
  request(
    "members/" + safeId(key),
    (o) => {
      const m = parseMember(o);
      check(m.id === key);
      return m;
    },
    s,
  );
export function toProfile(m: Member): Profile {
  return {
    name: m.name,
    role_title: m.role_title,
    role_id: m.role_id,
    avatar_image_data: m.avatar_image_data,
    provider_id: m.provider_id,
    // Preserve unknown separately from explicitly confirmed automatic mode.
    theme_color: m.theme_color,
    icon_preset_id: findMemberIconPreset(m.icon_preset_id)?.id ?? null,
    default_model: m.default_model,
    default_effort: m.default_effort,
    default_custom_prompt: m.default_custom_prompt,
  };
}
export function modelOptions(p: ProviderItem) {
  return p.supports_model_selection ? p.models.filter((m) => m.is_enabled === 1) : [];
}
export function efforts(p: ProviderItem, model: string | null) {
  const candidates = modelOptions(p).filter((m) =>
    model === null ? m.is_default === 1 : m.model_slug === model,
  );
  const values =
    p.supports_effort_selection && candidates.length === 1
      ? (candidates[0]?.allowed_efforts_json ?? [])
      : [];
  return values.every((x) => x.trim().length > 0) && new Set(values).size === values.length
    ? values
    : [];
}
export function verifyValues(
  p: ProviderItem,
  model: string | null,
  effort: string | null,
  prompt: string | null,
  selected = model,
) {
  if (model !== null && !modelOptions(p).some((m) => m.model_slug === model))
    throw new Problem("rejected", "有効なモデルを選択してください");
  if (effort !== null && !efforts(p, selected).includes(effort))
    throw new Problem("rejected", "要調整：選択中のモデルではこの推論レベルは選択できません");
  if (prompt !== null && !p.supports_custom_prompt)
    throw new Problem("rejected", "この接続は非対応");
}
export function profilePatch(v: Profile, p: ProviderItem, saved?: Member) {
  if (!v.name.trim()) throw new Problem("rejected", "名前を入力してください");
  check(v.provider_id === p.id && (!saved || p.id === saved.provider_id));
  const patch: Partial<Profile> = {};
  if (!saved) patch.provider_id = p.id;
  if (v.name.trim() !== saved?.name) patch.name = v.name.trim();
  if (v.role_title !== saved?.role_title) patch.role_title = v.role_title;
  if (v.role_id !== saved?.role_id) patch.role_id = v.role_id;
  if (v.avatar_image_data !== saved?.avatar_image_data)
    patch.avatar_image_data = v.avatar_image_data;
  if (v.icon_preset_id !== saved?.icon_preset_id) patch.icon_preset_id = v.icon_preset_id;
  const theme = v.theme_color;
  if (theme !== undefined && theme !== null && !isMemberThemeColor(theme))
    throw new Problem("rejected", "有効なテーマカラーを選択してください");
  // Null is sent only for an intentional reset of a confirmed saved key.
  // Unknown/automatic legacy rows and new forms do not write an artificial null.
  if (theme === null) {
    if (isMemberThemeColor(saved?.theme_color)) patch.theme_color = null;
  } else if (theme !== undefined && theme !== saved?.theme_color) {
    patch.theme_color = theme;
  }
  for (const k of ["default_model", "default_effort", "default_custom_prompt"] as const)
    if (v[k] !== saved?.[k]) patch[k] = v[k];
  verifyValues(
    p,
    patch.default_model ?? null,
    patch.default_effort ?? null,
    patch.default_custom_prompt ?? null,
    v.default_model,
  );
  return patch;
}
export function saveMember(patch: Partial<Profile>, s: AbortSignal, saved?: Member) {
  return request(
    saved ? "members/" + safeId(saved.id) : "members",
    (o) => {
      const m = parseMember(o);
      check(
        saved
          ? m.id === saved.id && m.provider_id === saved.provider_id
          : m.provider_id === patch.provider_id,
      );
      // Old servers may ignore unknown fields: a 2xx without an explicit echo
      // (including null on clear) is not proof that the preference was saved.
      if (patch.theme_color !== undefined) check(o.theme_color === patch.theme_color);
      return m;
    },
    s,
    saved ? "PATCH" : "CREATE",
    patch,
  );
}
export function archiveBody(m: Member, target: BinaryFlag) {
  return {
    is_archived: target,
    expected_is_archived: m.is_archived,
    expected_updated_at: m.updated_at,
  };
}
export function setArchive(m: Member, target: BinaryFlag, s: AbortSignal) {
  return request(
    "members/" + safeId(m.id) + "/archive",
    (o) => {
      check(flag(o.is_archived) === target);
      date(o.updated_at);
    },
    s,
    "POST",
    archiveBody(m, target),
  );
}
function parseDropped(raw: unknown) {
  const found = rows(raw, issue);
  check(new Set(found.map((item) => item.field)).size === found.length);
  return found;
}
export function switchProvider(m: Member, payload: object, s: AbortSignal, confirm = false) {
  return request(
    "members/" + safeId(m.id) + "/switch-provider",
    (o) => {
      check(o.applied === confirm);
      const impact: Impact[] = rows(o.impact, (x) => {
        const r = record(x);
        return {
          project_member_id: id(r.project_member_id),
          project_id: id(r.project_id),
          is_active: flag(r.is_active),
          effective_settings: effective(r.effective_settings),
          dropped: parseDropped(r.dropped),
        };
      });
      check(new Set(impact.map((a) => a.project_member_id)).size === impact.length);
      return { impact, dropped: parseDropped(o.member_dropped) };
    },
    s,
    confirm ? "POST" : "PREVIEW",
    confirm ? { ...payload, confirm: true } : payload,
  );
}

// 更新失敗では前回の取得時刻・表示を保持する。先行リクエストの遅着は採用しない。
export function useSnapshot<T>(fetcher: (s: AbortSignal) => Promise<T>, resetOnChange = true) {
  const [data, setData] = useState<T>(),
    [at, setAt] = useState(0),
    [error, setError] = useState<Problem>(),
    [loading, setLoading] = useState(true);
  const current = useRef<AbortController | null>(null);
  const refresh = useCallback(
    async (clear = false) => {
      current.current?.abort();
      const c = new AbortController();
      current.current = c;
      if (clear) {
        setData(undefined);
        setAt(0);
      }
      setLoading(true);
      try {
        const next = await fetcher(c.signal);
        if (!c.signal.aborted) {
          setData(next);
          setAt(Date.now());
          setError(undefined);
          return next;
        }
      } catch (e) {
        if (!c.signal.aborted) setError(problem(e));
      } finally {
        if (!c.signal.aborted) setLoading(false);
      }
      return undefined;
    },
    [fetcher],
  );
  useEffect(() => {
    void refresh(resetOnChange);
    return () => current.current?.abort();
  }, [refresh, resetOnChange]);
  return { data, at, error, loading, refresh };
}
export function useWrite() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<Problem>();
  const current = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      current.current?.abort();
      current.current = null;
    },
    [],
  );
  const run = async (job: (s: AbortSignal) => Promise<void>, reject?: (error: Problem) => void) => {
    if (current.current) return;
    const c = new AbortController();
    current.current = c;
    setBusy(true);
    setError(undefined);
    try {
      await job(c.signal);
    } catch (e) {
      if (!c.signal.aborted) {
        const p = problem(e);
        setError(p);
        reject?.(p);
      }
    } finally {
      if (!c.signal.aborted) {
        current.current = null;
        setBusy(false);
      }
    }
  };
  return { busy, error, run, setError };
}
export function isAuth(p?: Problem) {
  return p?.kind === "auth" || p?.kind === "forbidden";
}
export function isUncertain(p?: Problem) {
  return p?.kind === "unknown" || p?.kind === "creation";
}

// 401/403 は編集フォームではなく現在のアプリセッションに属する。
// ログイン画面へは通常遷移（文書の再読込）。新しいセッションは既存の認証・取得経路を通る。
type SessionStop = { error?: Problem; listeners: Set<() => void> };
const sessionStops = new WeakMap<object, SessionStop>();
export function useSessionStop(session: object) {
  let state = sessionStops.get(session);
  if (!state) {
    state = { listeners: new Set() };
    sessionStops.set(session, state);
  }
  const stop = state;
  const subscribe = useCallback(
    (listener: () => void) => {
      stop.listeners.add(listener);
      return () => {
        stop.listeners.delete(listener);
      };
    },
    [stop],
  );
  const error = useSyncExternalStore(
    subscribe,
    () => stop.error,
    () => undefined,
  );
  const observe = useCallback(
    (p?: Problem) => {
      if (!p || !isAuth(p) || stop.error?.kind === p.kind || stop.error?.kind === "forbidden")
        return;
      stop.error = p;
      for (const notify of stop.listeners) notify();
    },
    [stop],
  );
  return { error, observe };
}

// 手動の確認用取得。前回の取得時刻は保持するが、今回が失敗・取得中なら再操作を許可しない。
export function useVerification<T>() {
  const [state, set] = useState<{
    state: "idle" | "loading" | "failed" | "ready";
    data?: T;
    at?: number;
    error?: Problem;
  }>({ state: "idle" });
  const pending = useRef<AbortController | null>(null);
  const reset = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    set({ state: "idle" });
  }, []);
  useEffect(() => () => pending.current?.abort(), []);
  const verify = async (
    fetcher: (signal: AbortSignal) => Promise<T>,
    reject: (p: Problem) => void,
  ) => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    set((prev) => ({ state: "loading", data: prev.data, at: prev.at }));
    try {
      const data = await fetcher(controller.signal);
      if (!controller.signal.aborted) set({ state: "ready", data, at: Date.now() });
    } catch (e) {
      if (!controller.signal.aborted) {
        const error = problem(e);
        reject(error);
        set((prev) => ({ state: "failed", at: prev.at, data: prev.data, error }));
      }
    }
  };
  return { ...state, reset, verify };
}
