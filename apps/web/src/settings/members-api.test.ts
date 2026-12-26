import { afterEach, expect, it, vi } from "vitest";
import { nextIcon } from "./member-icon-picker";
import {
  efforts,
  emptyProfile,
  type Impact,
  members,
  parseMember,
  profilePatch,
  saveMember,
  switchProvider,
  toProfile,
} from "./members-api";
import {
  affected,
  allAssignments,
  emptyOverrides,
  type Membership,
  parseAssignment,
} from "./project-members-api";
import { resolved } from "./switch-provider-dialog";
import type { ProviderItem } from "./types";

const provider = {
  id: "p",
  supports_model_selection: 1,
  supports_effort_selection: 1,
  supports_custom_prompt: 1,
  models: [{ model_slug: "test", is_enabled: 1, is_default: 1, allowed_efforts_json: ["low"] }],
} as unknown as ProviderItem;
const disabled = {
  ...provider,
  supports_model_selection: 0,
  supports_effort_selection: 0,
  supports_custom_prompt: 0,
} as const;
const updated_at = "2026-12-17T00:00:00.000Z";
const effective_settings = { model: "test", effort: null, custom_prompt: null, adjustments: [] };
const m = parseMember({
  id: "m",
  name: "名",
  provider_id: "p",
  provider_display_name: "接続",
  role_title: "",
  icon_preset_id: null,
  is_archived: 0,
  updated_at,
  default_model: "test",
  default_effort: "low",
  default_custom_prompt: "旧",
  effective_settings,
  rpg_exp: 0,
});
const v = toProfile(m);
const row = parseAssignment(
  {
    ...emptyOverrides,
    id: "a",
    project_id: "p",
    member_id: "m",
    is_active: 0,
    sort_order: 1,
    member: m,
    effective_settings,
    updated_at,
    project_prompt_append: "以降",
  },
  "p",
);
const project = { id: "p", name: "開発", status: "active" } as const;
const list: Membership[] = [{ project, row }];
const impact: Impact = {
  project_id: "p",
  project_member_id: "a",
  is_active: 0,
  dropped: [],
  effective_settings,
};
afterEach(() => {
  vi.unstubAllGlobals();
});
it("名前だけの編集と保存値の明示クリアを分ける", () => {
  expect(profilePatch({ ...v, name: "新" }, disabled, m)).toEqual({ name: "新" });
  expect(profilePatch({ ...v, default_effort: null }, disabled, m)).toEqual({
    default_effort: null,
  });
  expect(() => profilePatch({ ...v, default_custom_prompt: "変更" }, disabled, m)).toThrow();
  expect(() => profilePatch({ ...v, default_model: "廃止" }, provider, m)).toThrow();
  expect(() => profilePatch({ ...v, default_effort: "max" }, provider, m)).toThrow();
  expect(profilePatch({ ...v, role_title: "肩書き" }, provider, m)).not.toHaveProperty(
    "provider_id",
  );
});
it("許容レベルと未指定時の既定モデル", () => {
  expect(efforts(provider, null)).toEqual(["low"]);
  expect(efforts(provider, "unknown")).toEqual([]);
  expect(efforts(disabled, "test")).toEqual([]);
});
it("廃止アイコンは既定として表示、保存は明示的にNULLへ", () => {
  const retired = { ...m, icon_preset_id: "removed" };
  expect(toProfile(retired).icon_preset_id).toBeNull();
  expect(profilePatch(toProfile(retired), provider, retired)).toEqual({ icon_preset_id: null });
  expect(nextIcon(0, "ArrowLeft")).toBe(12);
  expect(nextIcon(12, "ArrowDown")).toBe(0);
});
it("NULL と戦歴の 0 は異なる", () => {
  expect(m.rpg_exp).toBe(0);
  expect(m.rpg_level).toBeNull();
});
it("検索語を符号化してアーカイブ済みを要求", async () => {
  const fn = vi.fn(async (_url: string) => Response.json({ members: [m] }));
  vi.stubGlobal("fetch", fn);
  await members(new AbortController().signal, "A &", true);
  expect(fn.mock.calls[0]?.[0]).toBe("/api/v1/members?q=A%20%26&include_archived=1");
});
it("一部プロジェクト失敗を影響なしにしない", async () => {
  vi.stubGlobal("fetch", async (url: string) =>
    url.includes("?")
      ? Response.json({ projects: [project, { ...project, id: "q" }] })
      : url.endsWith("/q/members")
        ? Response.json({}, { status: 503 })
        : Response.json({ assignments: [row] }),
  );
  expect(affected(await allAssignments(new AbortController().signal), "m")).toBeNull();
  expect(affected(list, "m")).toEqual([]);
  expect(
    affected(
      [
        {
          project,
          row: {
            ...row,
            is_active: 1,
            effective_settings: {
              ...effective_settings,
              adjustments: [{ field: "model", reason: "model_unavailable", savedValue: "old" }],
            },
          },
        },
      ],
      "m",
    ),
  ).toHaveLength(1);
});
it("解除済みも照合。非対応は選択済みかつ再検証OKでのみ確定可能", () => {
  const clear = { a: { project_prompt_append: null } };
  expect(resolved([], list, disabled, clear)).toBe(false);
  expect(resolved([impact], list, disabled, {})).toBe(false);
  expect(resolved([impact], list, disabled, clear)).toBe(true);
  expect(
    resolved(
      [
        {
          ...impact,
          effective_settings: {
            ...effective_settings,
            adjustments: [{ field: "effort", reason: "effort_unavailable", savedValue: "old" }],
          },
        },
      ],
      list,
      disabled,
      clear,
    ),
  ).toBe(false);
});
it("同じ脱落項目が重複するプレビューを確定根拠にしない", async () => {
  const dup = [
    { field: "effort", reason: "unsupported" },
    { field: "effort", reason: "not_set" },
  ];
  vi.stubGlobal("fetch", async () =>
    Response.json({ applied: false, impact: [{ ...impact, dropped: dup }], member_dropped: [] }),
  );
  await expect(
    switchProvider(m, { provider_id: "new" }, new AbortController().signal),
  ).rejects.toMatchObject({ kind: "read" });
});
it("差し替えのプレビューは confirm を送らず、一括確定のみ true", async () => {
  const calls: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body)) as { confirm?: boolean };
    calls.push(b);
    return Response.json({ impact: [impact], member_dropped: [], applied: !!b.confirm });
  });
  const payload = { provider_id: "new" },
    s = new AbortController().signal;
  await switchProvider(m, payload, s);
  await switchProvider(m, payload, s, true);
  expect(calls).toEqual([payload, { ...payload, confirm: true }]);
});
it("old/missing public colors stay automatic; only actual preference changes are sent", () => {
  expect(toProfile(m).theme_color).toBeUndefined();
  expect(profilePatch(v, provider, m)).not.toHaveProperty("theme_color");
  expect(profilePatch({ ...v, theme_color: "rose" }, provider, m)).toEqual({ theme_color: "rose" });
  const saved = parseMember({ ...m, theme_color: "rose" });
  expect(toProfile(saved).theme_color).toBe("rose");
  expect(profilePatch({ ...toProfile(saved), theme_color: null }, provider, saved)).toEqual({
    theme_color: null,
  });
  expect(toProfile(parseMember({ ...m, theme_color: "invalid" })).theme_color).toBeUndefined();
  expect(toProfile(parseMember({ ...m, theme_color: null })).theme_color).toBeNull();
});
it("treats ignored theme edits and unconfirmed resets as uncertain, not success", async () => {
  const signal = new AbortController().signal;
  vi.stubGlobal("fetch", async () => Response.json(m));
  await expect(saveMember({ theme_color: "purple" }, signal, m)).rejects.toBeDefined();
  await expect(saveMember({ theme_color: null }, signal, m)).rejects.toBeDefined();
  vi.stubGlobal("fetch", async () => Response.json({ ...m, theme_color: "purple" }));
  await expect(saveMember({ theme_color: "purple" }, signal, m)).resolves.toMatchObject({
    theme_color: "purple",
  });
});

it("R3: missing is not confirmed null, and old/name-only/new forms never invent a reset", () => {
  const old = toProfile(m);
  expect(old.theme_color).toBeUndefined();
  expect(profilePatch({ ...old, name: "変更" }, provider, m)).toEqual({ name: "変更" });
  expect(profilePatch({ ...old, theme_color: null }, provider, m)).not.toHaveProperty(
    "theme_color",
  );
  expect(
    profilePatch({ ...emptyProfile, name: "新", provider_id: provider.id }, provider),
  ).not.toHaveProperty("theme_color");
  const auto = parseMember({ ...m, theme_color: null });
  expect(profilePatch(toProfile(auto), provider, auto)).not.toHaveProperty("theme_color");
});

it("drops invalid avatar_image_data to null using validProjectImage rules without failing member parsing", () => {
  const validPng = "data:image/png;base64,AAAA";
  const validWebp = "data:image/webp;base64,AAAA";
  expect(parseMember({ ...m, avatar_image_data: validPng }).avatar_image_data).toBe(validPng);
  expect(parseMember({ ...m, avatar_image_data: validWebp }).avatar_image_data).toBe(validWebp);
  for (const invalid of [
    "https://example.invalid/avatar.png",
    "data:image/svg+xml;base64,AAAA",
    "data:image/png;base64,AAA",
    "data:image/webp;base64,AAAA\n",
    "data:image/png;base64," + "A".repeat(262144),
    123,
  ]) {
    const parsed = parseMember({ ...m, avatar_image_data: invalid });
    expect(parsed.avatar_image_data).toBeNull();
    expect(parsed.id).toBe(m.id);
    expect(parsed.name).toBe(m.name);
  }
});
