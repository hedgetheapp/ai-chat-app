import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { describe, expect, test } from "vitest";
import type { MemberDefaults, ProjectOverrides, SettingsModel, SettingsProvider } from "./resolve";
import { resolveEffectiveSettings, validateMemberSettings } from "./resolve";

const provider: SettingsProvider = {
  id: "provider",
  supports_model_selection: 1,
  supports_effort_selection: 1,
  supports_custom_prompt: 1,
};

const unsupported: SettingsProvider = {
  ...provider,
  supports_model_selection: 0,
  supports_effort_selection: 0,
  supports_custom_prompt: 0,
};

const models: readonly SettingsModel[] = [
  {
    model_slug: "base",
    is_default: 1,
    is_enabled: 1,
    allowed_efforts_json: '["low","high"]',
  },
  {
    model_slug: "alternative",
    is_default: 0,
    is_enabled: 1,
    allowed_efforts_json: '["high"]',
  },
  {
    model_slug: "retired",
    is_default: 0,
    is_enabled: 0,
    allowed_efforts_json: '["low"]',
  },
  {
    model_slug: "automatic",
    is_default: 0,
    is_enabled: 1,
    allowed_efforts_json: null,
  },
];

const defaults: MemberDefaults = {
  default_model: "base",
  default_effort: "low",
  default_custom_prompt: "Member instructions",
};

const assignment: ProjectOverrides = {
  override_model: null,
  override_effort: null,
  override_custom_prompt: null,
  project_prompt_append: "Project instructions",
};

describe("resolveEffectiveSettings", () => {
  test("配属なしではメンバーの既定値を使う", async () => {
    expect(await resolveEffectiveSettings(provider, models, defaults)).toMatchObject({
      model: "base",
      effort: "low",
      custom_prompt: "Member instructions",
      adjustments: [],
    });
  });

  test("項目を継承し、配属の追加指示を連結する", async () => {
    expect(await resolveEffectiveSettings(provider, models, defaults, assignment)).toMatchObject({
      model: "base",
      effort: "low",
      custom_prompt: "Member instructions\n\nProject instructions",
      adjustments: [],
    });
  });

  test("配属の上書きを採用してから追加指示を連結する", async () => {
    const result = await resolveEffectiveSettings(provider, models, defaults, {
      ...assignment,
      override_model: "alternative",
      override_effort: "high",
      override_custom_prompt: "Override",
    });
    expect(result).toMatchObject({
      model: "alternative",
      effort: "high",
      custom_prompt: "Override\n\nProject instructions",
      adjustments: [],
    });
  });

  test("基底プロンプトが NULL なら追加指示だけを使う", async () => {
    const result = await resolveEffectiveSettings(
      provider,
      models,
      { ...defaults, default_custom_prompt: null },
      assignment,
    );
    expect(result.custom_prompt).toBe("Project instructions");
  });

  test("非対応項目は配属の追加指示も含めて NULL にする", async () => {
    const result = await resolveEffectiveSettings(unsupported, models, defaults, assignment);
    expect(result).toMatchObject({
      model: null,
      effort: null,
      custom_prompt: null,
      adjustments: [],
    });
  });

  test("モデルに対応し effort に非対応ならモデルだけを解決する", async () => {
    const result = await resolveEffectiveSettings(
      { ...provider, supports_effort_selection: 0 },
      models,
      defaults,
    );
    expect(result).toMatchObject({ model: "base", effort: null, adjustments: [] });
  });

  test("モデル未指定時は有効な既定モデルを選ぶ", async () => {
    const result = await resolveEffectiveSettings(provider, models, {
      ...defaults,
      default_model: null,
    });
    expect(result).toMatchObject({ model: "base", effort: "low", adjustments: [] });
  });

  test("有効な既定モデルが 0 件または複数件なら要調整にする", async () => {
    for (const candidates of [
      models.map((model) => ({ ...model, is_default: 0 as const })),
      models.map((model) => ({ ...model, is_default: 1 as const })),
    ]) {
      const result = await resolveEffectiveSettings(provider, candidates, {
        ...defaults,
        default_model: null,
      });
      expect(result).toMatchObject({
        model: null,
        effort: null,
        adjustments: [{ field: "model", reason: "default_model_not_unique", savedValue: null }],
      });
    }
  });

  test.each(["retired", "missing"])("使えないモデル %s は要調整にする", async (model) => {
    const result = await resolveEffectiveSettings(provider, models, {
      ...defaults,
      default_model: model,
    });
    expect(result).toMatchObject({
      model: null,
      effort: null,
      adjustments: [{ field: "model", reason: "model_unavailable", savedValue: model }],
    });
  });

  test("範囲外の effort は要調整にする", async () => {
    const result = await resolveEffectiveSettings(provider, models, {
      ...defaults,
      default_effort: "medium",
    });
    expect(result).toMatchObject({
      model: "base",
      effort: null,
      adjustments: [{ field: "effort", reason: "effort_unavailable", savedValue: "medium" }],
    });
  });

  test("候補が SQL NULL のモデルでは effort の非 NULL 値だけを要調整にする", async () => {
    const automatic = { ...defaults, default_model: "automatic" };
    expect(await resolveEffectiveSettings(provider, models, automatic)).toMatchObject({
      model: "automatic",
      effort: null,
      adjustments: [{ field: "effort", reason: "no_explicit_efforts", savedValue: "low" }],
    });
    expect(
      await resolveEffectiveSettings(provider, models, { ...automatic, default_effort: null }),
    ).toMatchObject({ model: "automatic", effort: null, adjustments: [] });
  });

  test("役割プロンプトは先頭に合成され、ハッシュにも効く", async () => {
    const withRole = await resolveEffectiveSettings(
      provider,
      models,
      { ...defaults, role_prompt: "Role instructions" },
      assignment,
    );
    expect(withRole.custom_prompt).toBe(
      "Role instructions\n\nMember instructions\n\nProject instructions",
    );
    const withoutRole = await resolveEffectiveSettings(provider, models, defaults, assignment);
    expect(withRole.config_hash).not.toBe(withoutRole.config_hash);

    const roleOnly = await resolveEffectiveSettings(provider, models, {
      default_model: "base",
      default_effort: "low",
      default_custom_prompt: null,
      role_prompt: "Role instructions",
    });
    expect(roleOnly.custom_prompt).toBe("Role instructions");

    const emptyRole = await resolveEffectiveSettings(
      provider,
      models,
      { ...defaults, role_prompt: "" },
      assignment,
    );
    expect(emptyRole.custom_prompt).toBe(withoutRole.custom_prompt);
    expect(emptyRole.config_hash).toBe(withoutRole.config_hash);

    const unsupportedResult = await resolveEffectiveSettings(
      unsupported,
      models,
      { ...defaults, role_prompt: "Role instructions" },
      assignment,
    );
    expect(unsupportedResult.custom_prompt).toBeNull();
  });

  test("固定キー順で実効プロンプトまでハッシュに含める", async () => {
    const first = await resolveEffectiveSettings(provider, models, defaults, assignment);
    const same = await resolveEffectiveSettings(provider, models, defaults, assignment);
    const changed = await resolveEffectiveSettings(provider, models, defaults, {
      ...assignment,
      project_prompt_append: "Different instructions",
    });
    const expected = await defaultWebCryptoSha256Hex(
      '{"provider_id":"provider","model":"base","effort":"low",' +
        '"custom_prompt":"Member instructions\\n\\nProject instructions"}',
    );

    expect(first.config_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.config_hash).toBe(expected);
    expect(same.config_hash).toBe(first.config_hash);
    expect(changed.config_hash).not.toBe(first.config_hash);
  });
});

describe("validateMemberSettings", () => {
  test("非対応項目の非 NULL 値を拒否し、明示した NULL を保存できる", () => {
    expect(
      validateMemberSettings(unsupported, models, {
        model: "base",
        effort: "low",
        customPrompt: "",
        projectPromptAppend: "Project instructions",
      }),
    ).toEqual({
      ok: false,
      error: "validation_error",
      details: [
        { field: "model", reason: "unsupported" },
        { field: "effort", reason: "unsupported" },
        { field: "customPrompt", reason: "unsupported" },
        { field: "projectPromptAppend", reason: "unsupported" },
      ],
    });
    expect(validateMemberSettings(unsupported, models, { customPrompt: null })).toEqual({
      ok: true,
      settings: { customPrompt: null },
    });
  });

  test("effort だけの保存では対象モデルを参照し、effort だけを返す", () => {
    expect(
      validateMemberSettings(provider, models, { modelForEffort: "alternative", effort: "high" }),
    ).toEqual({ ok: true, settings: { effort: "high" } });
    expect(
      validateMemberSettings(provider, models, { modelForEffort: "alternative", effort: "low" }),
    ).toMatchObject({
      ok: false,
      details: [{ field: "effort", reason: "effort_unavailable" }],
    });
  });

  test("無効モデルと明示候補のないモデルへの非 NULL effort を拒否する", () => {
    expect(validateMemberSettings(provider, models, { model: "retired" })).toMatchObject({
      ok: false,
      details: [{ field: "model", reason: "model_unavailable" }],
    });
    expect(
      validateMemberSettings(provider, models, { model: "automatic", effort: "low" }),
    ).toMatchObject({
      ok: false,
      details: [{ field: "effort", reason: "no_explicit_efforts" }],
    });
    expect(validateMemberSettings(provider, models, { model: "automatic", effort: null })).toEqual({
      ok: true,
      settings: { model: "automatic", effort: null },
    });
  });
});
