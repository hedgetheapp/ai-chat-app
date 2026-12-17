import { afterEach, expect, it, vi } from "vitest";
import { position } from "../tasks/store";
import {
  addMember,
  editAssignment,
  emptyOverrides,
  newOrder,
  overridePatch,
  parseAssignment,
  parseTransition,
  reactivate,
  reorder,
  stateFor,
} from "./project-members-api";
import type { ProviderItem } from "./types";

const updated_at = "2026-12-17T00:01:02.000Z",
  effective_settings = { model: null, effort: null, custom_prompt: null, adjustments: [] };
const a = parseAssignment(
  {
    ...emptyOverrides,
    id: "a",
    member_id: "m",
    member: {
      name: "甲",
      role_title: "",
      icon_preset_id: null,
      provider_id: "p",
      provider_display_name: "接続",
      is_archived: 0,
    },
    project_id: "p",
    sort_order: 0,
    is_active: 0,
    updated_at,
    override_model: "keep",
    project_prompt_append: "保持",
    effective_settings,
  },
  "p",
);
const b = { ...a, id: "b", member_id: "n", is_active: 1 as const, title: "乙" },
  c = { ...b, id: "c", member_id: "o", title: "丙" };
const s = new AbortController().signal;
afterEach(() => {
  vi.unstubAllGlobals();
});
it("配属の3状態", () => {
  expect(["m", "n", "x"].map((k) => stateFor([a, b], k))).toEqual([
    "解除済み（設定保持あり）",
    "配属済み",
    "未配属",
  ]);
});
it("非対応項目を送らない。継承に戻す時だけNULL", () => {
  const p = {
    supports_model_selection: 0,
    supports_effort_selection: 0,
    supports_custom_prompt: 0,
  } as ProviderItem;
  const defaults = { default_model: null, default_effort: null, default_custom_prompt: null };
  expect(overridePatch(a, p, defaults, a)).toEqual({});
  expect(overridePatch({ ...a, override_model: null }, p, defaults, a)).toEqual({
    override_model: null,
  });
  expect(() => overridePatch({ ...a, project_prompt_append: "新" }, p, defaults, a)).toThrow();
});
it("blocked は成功にならず未配属と要調整を返す", () => {
  const adjustments = [{ field: "model", reason: "model_unavailable", savedValue: "old" }];
  expect(
    parseTransition(a, 1, {
      ...a,
      reactivated: false,
      effective_settings: { ...effective_settings, adjustments },
    })?.effective_settings.adjustments,
  ).toEqual(adjustments);
});
it("PATCH 後の版で再有効化し、不明応答を自動再送しない", async () => {
  const t = "2026-12-17T00:02:00.000Z";
  const fn = vi.fn(async (url: string, _init: RequestInit) =>
    url.endsWith("/active")
      ? Response.json({}, { status: 503 })
      : Response.json({ ...a, updated_at: t }),
  );
  vi.stubGlobal("fetch", fn);
  await expect(reactivate(a, { override_model: null }, s)).rejects.toMatchObject({
    kind: "unknown",
  });
  expect(fn).toHaveBeenCalledTimes(2);
  expect(fn.mock.calls[0]?.[1].method).toBe("PATCH");
  expect(JSON.parse(String(fn.mock.calls[1]?.[1].body))).toEqual({
    expected_is_active: 0,
    is_active: 1,
    expected_updated_at: t,
  });
});
it("既存配属への同時操作では200の現状・blockedを区別する", async () => {
  vi.stubGlobal("fetch", async () => Response.json(b));
  await expect(addMember("p", "n", {}, s)).resolves.toEqual(expect.objectContaining({ id: "b" }));
  vi.stubGlobal("fetch", async () => Response.json({ ...a, reactivated: false }));
  await expect(addMember("p", "m", {}, s)).rejects.toMatchObject({ kind: "stale" });
});
it("PATCH 確定をケース別に保持し、古い blocked 応答で上書きしない", async () => {
  const t = "2026-12-17T00:04:00.000Z";
  const seen: string[] = [];
  const mock = vi.fn(async (url: string) => {
    if (url.endsWith("/active")) {
      seen.push("active");
      return Response.json({ ...a, reactivated: false });
    }
    return Response.json({ ...a, override_model: null, updated_at: t });
  });
  vi.stubGlobal("fetch", mock);
  const saved = vi.fn((row: typeof a) => {
    seen.push(row.updated_at);
  });
  await expect(reactivate(a, { override_model: null }, s, saved)).rejects.toMatchObject({
    kind: "unknown",
  });
  expect(seen).toEqual([t, "active"]);
  expect(saved).toHaveBeenCalledWith(
    expect.objectContaining({ override_model: null, updated_at: t }),
  );
  expect(mock).toHaveBeenCalledTimes(2);
});
it("別IDへの更新応答は未知扱い", async () => {
  vi.stubGlobal("fetch", async () => Response.json(b));
  await expect(editAssignment(a, {}, s)).rejects.toMatchObject({ kind: "unknown" });
});
it("有効配属の全IDで並べ替え、集合不一致は競合", async () => {
  const list = [b, c],
    move = position(list, "c", 0);
  if (!move) throw Error("missing move");
  const sorted = newOrder(list, move);
  expect(sorted.map((v) => v.id)).toEqual(["c", "b"]);
  const fn = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json(
      {
        error: "validation_error",
        details: [{ field: "order", reason: "expected_all_active_assignment_ids" }],
      },
      { status: 400 },
    ),
  );
  vi.stubGlobal("fetch", fn);
  await expect(reorder("p", [...sorted, a], s)).rejects.toMatchObject({ kind: "conflict" });
  expect(JSON.parse(String(fn.mock.calls[0]?.[1].body))).toEqual({ order: ["c", "b"] });
  expect(list.map((x) => x.id)).toEqual(["b", "c"]);
});
