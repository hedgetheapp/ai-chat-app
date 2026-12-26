import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";

export type SettingsProvider = {
  id: string;
  supports_model_selection: 0 | 1;
  supports_effort_selection: 0 | 1;
  supports_custom_prompt: 0 | 1;
};

// 呼び出し側は対象接続のモデル行を渡す。
export type SettingsModel = {
  model_slug: string;
  is_default: 0 | 1;
  is_enabled: 0 | 1;
  allowed_efforts_json: string | null;
};

export type MemberDefaults = {
  default_model: string | null;
  default_effort: string | null;
  default_custom_prompt: string | null;
  // 役割マスタの役割プロンプト。未指定・null・空文字は「役割なし」と同じ扱い。
  role_prompt?: string | null;
};

export type ProjectOverrides = {
  override_model: string | null;
  override_effort: string | null;
  override_custom_prompt: string | null;
  project_prompt_append: string | null;
};

type ModelIssue = "default_model_not_unique" | "model_unavailable";
type EffortIssue = "no_explicit_efforts" | "effort_unavailable" | "invalid_allowed_efforts";

export type Adjustment =
  | { field: "model"; reason: ModelIssue; savedValue: string | null }
  | { field: "effort"; reason: EffortIssue; savedValue: string };

export type EffectiveSettings = {
  model: string | null;
  effort: string | null;
  custom_prompt: string | null;
  config_hash: string;
  adjustments: Adjustment[];
};

function selectModel(
  models: readonly SettingsModel[],
  requestedModel: string | null,
): { model: SettingsModel; reason?: never } | { model: null; reason: ModelIssue } {
  const matches = models.filter(
    (model) =>
      model.is_enabled === 1 &&
      (requestedModel === null ? model.is_default === 1 : model.model_slug === requestedModel),
  );
  const [model] = matches;
  if (matches.length === 1 && model) {
    return { model };
  }

  return {
    model: null,
    reason: requestedModel === null ? "default_model_not_unique" : "model_unavailable",
  };
}

function validateEffort(model: SettingsModel, effort: string): EffortIssue | null {
  if (model.allowed_efforts_json === null) {
    return "no_explicit_efforts";
  }

  let allowed: unknown;
  try {
    allowed = JSON.parse(model.allowed_efforts_json);
  } catch {
    return "invalid_allowed_efforts";
  }

  if (
    !Array.isArray(allowed) ||
    !allowed.every((value) => typeof value === "string" && value.trim().length > 0) ||
    new Set(allowed).size !== allowed.length
  ) {
    return "invalid_allowed_efforts";
  }

  return allowed.includes(effort) ? null : "effort_unavailable";
}

function combinePrompts(base: string | null, append: string | null): string | null {
  if (base === null || append === null) {
    return base ?? append;
  }
  return `${base}\n\n${append}`;
}

export async function resolveEffectiveSettings(
  provider: SettingsProvider,
  models: readonly SettingsModel[],
  defaults: MemberDefaults,
  assignment?: ProjectOverrides | null,
): Promise<EffectiveSettings> {
  const adjustments: Adjustment[] = [];
  let model: string | null = null;
  let effort: string | null = null;

  if (provider.supports_model_selection === 1) {
    const requestedModel = assignment?.override_model ?? defaults.default_model;
    const selected = selectModel(models, requestedModel);
    if (selected.model === null) {
      adjustments.push({ field: "model", reason: selected.reason, savedValue: requestedModel });
    } else {
      model = selected.model.model_slug;
      const requestedEffort = assignment?.override_effort ?? defaults.default_effort;
      if (provider.supports_effort_selection === 1 && requestedEffort !== null) {
        const reason = validateEffort(selected.model, requestedEffort);
        if (reason === null) {
          effort = requestedEffort;
        } else {
          adjustments.push({ field: "effort", reason, savedValue: requestedEffort });
        }
      }
    }
  }

  // 合成順は「役割プロンプト → メンバー側プロンプト → project_prompt_append」。
  // 役割プロンプトが無い場合は従来と完全に同じ結果になる。
  const rolePrompt = defaults.role_prompt ?? null;
  const memberPrompt = combinePrompts(
    assignment?.override_custom_prompt ?? defaults.default_custom_prompt,
    assignment?.project_prompt_append ?? null,
  );
  const composedPrompt =
    rolePrompt !== null && rolePrompt !== ""
      ? memberPrompt
        ? `${rolePrompt}\n\n${memberPrompt}`
        : rolePrompt
      : memberPrompt;
  const customPrompt = provider.supports_custom_prompt === 1 ? composedPrompt : null;

  const configHash = await defaultWebCryptoSha256Hex(
    JSON.stringify({
      provider_id: provider.id,
      model,
      effort,
      custom_prompt: customPrompt,
    }),
  );

  return { model, effort, custom_prompt: customPrompt, config_hash: configHash, adjustments };
}

export type MemberSettingsPatch = {
  model?: string | null;
  effort?: string | null;
  customPrompt?: string | null;
  projectPromptAppend?: string | null;
};

export type MemberSettingsValidationInput = MemberSettingsPatch & {
  // model を保存しない場合は現在の継承・上書き反映後の要求モデルを渡す。
  // model を NULL で保存する場合は呼び出し元で effort の検証対象モデルを指定する。
  // NULL または省略時は接続の既定モデルを使う。
  modelForEffort?: string | null;
};

type ValidationDetail = {
  field: keyof MemberSettingsPatch;
  reason: ModelIssue | EffortIssue | "unsupported";
};

export type MemberSettingsValidationResult =
  | { ok: true; settings: MemberSettingsPatch }
  | { ok: false; error: "validation_error"; details: ValidationDetail[] };

export function validateMemberSettings(
  provider: SettingsProvider,
  models: readonly SettingsModel[],
  input: MemberSettingsValidationInput,
): MemberSettingsValidationResult {
  const settings: MemberSettingsPatch = {};
  const details: ValidationDetail[] = [];

  if (input.model !== undefined) {
    if (input.model === null) {
      settings.model = null;
    } else if (provider.supports_model_selection === 0) {
      details.push({ field: "model", reason: "unsupported" });
    } else {
      const selected = selectModel(models, input.model);
      if (selected.model === null) {
        details.push({ field: "model", reason: selected.reason });
      } else {
        settings.model = input.model;
      }
    }
  }

  if (input.effort !== undefined) {
    if (input.effort === null) {
      settings.effort = null;
    } else if (
      provider.supports_effort_selection === 0 ||
      provider.supports_model_selection === 0
    ) {
      details.push({ field: "effort", reason: "unsupported" });
    } else {
      const selected = selectModel(models, input.model ?? input.modelForEffort ?? null);
      const reason =
        selected.model === null ? selected.reason : validateEffort(selected.model, input.effort);
      if (reason === null) {
        settings.effort = input.effort;
      } else {
        details.push({ field: "effort", reason });
      }
    }
  }

  for (const field of ["customPrompt", "projectPromptAppend"] as const) {
    const value = input[field];
    if (value !== undefined) {
      if (value !== null && provider.supports_custom_prompt === 0) {
        details.push({ field, reason: "unsupported" });
      } else {
        settings[field] = value;
      }
    }
  }

  return details.length === 0
    ? { ok: true, settings }
    : { ok: false, error: "validation_error", details };
}
