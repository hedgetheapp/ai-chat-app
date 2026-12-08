import { z } from "zod";
import {
  allowedEffortsSchema,
  type ProviderDefinition,
  providerDefinitionSchema,
  requiredProviderKeys,
} from "./provider-definitions.js";

export interface SeedStatement {
  sql: string;
  params: readonly (string | number | null)[];
}

export interface ProviderSeedIds {
  providerId: string;
  modelIds: ReadonlyMap<string, string>;
}

const upsertProvider = `
INSERT INTO ai_providers (
  id, provider_key, display_name, adapter_type, is_enabled,
  supports_model_selection, supports_effort_selection, supports_custom_prompt,
  supports_usage_reporting, supports_server_session, supports_file_injection,
  supports_streaming, observed_model_only, capabilities_meta_json, created_at, updated_at
) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(provider_key) DO UPDATE SET
  display_name = excluded.display_name,
  adapter_type = excluded.adapter_type,
  supports_model_selection = excluded.supports_model_selection,
  supports_effort_selection = excluded.supports_effort_selection,
  supports_custom_prompt = excluded.supports_custom_prompt,
  supports_usage_reporting = excluded.supports_usage_reporting,
  supports_server_session = excluded.supports_server_session,
  supports_file_injection = excluded.supports_file_injection,
  supports_streaming = excluded.supports_streaming,
  observed_model_only = excluded.observed_model_only,
  capabilities_meta_json = excluded.capabilities_meta_json,
  updated_at = excluded.updated_at
WHERE (
  ai_providers.display_name, ai_providers.adapter_type,
  ai_providers.supports_model_selection, ai_providers.supports_effort_selection,
  ai_providers.supports_custom_prompt, ai_providers.supports_usage_reporting,
  ai_providers.supports_server_session, ai_providers.supports_file_injection,
  ai_providers.supports_streaming, ai_providers.observed_model_only,
  ai_providers.capabilities_meta_json
) IS NOT (
  excluded.display_name, excluded.adapter_type,
  excluded.supports_model_selection, excluded.supports_effort_selection,
  excluded.supports_custom_prompt, excluded.supports_usage_reporting,
  excluded.supports_server_session, excluded.supports_file_injection,
  excluded.supports_streaming, excluded.observed_model_only,
  excluded.capabilities_meta_json
)
`;

const upsertModel = `
INSERT INTO ai_provider_models (
  id, provider_id, model_slug, display_name, allowed_efforts_json,
  is_default, is_enabled, sort_order
)
SELECT ?, id, ?, ?, ?, ?, 1, ?
FROM ai_providers
WHERE provider_key = ?
ON CONFLICT(provider_id, model_slug) DO UPDATE SET
  display_name = excluded.display_name,
  allowed_efforts_json = excluded.allowed_efforts_json,
  is_default = excluded.is_default,
  sort_order = excluded.sort_order
WHERE (
  ai_provider_models.display_name, ai_provider_models.allowed_efforts_json,
  ai_provider_models.is_default, ai_provider_models.sort_order
) IS NOT (
  excluded.display_name, excluded.allowed_efforts_json,
  excluded.is_default, excluded.sort_order
)
`;

const disableRemovedModels = `
UPDATE ai_provider_models
SET is_enabled = 0
WHERE provider_id = (SELECT id FROM ai_providers WHERE provider_key = ?)
  AND is_enabled <> 0
  AND model_slug NOT IN (SELECT value FROM json_each(?))
`;

/** Bind params and submit the returned statements, in order, in one D1 batch. */
export function buildSeedStatements(
  definitions: readonly ProviderDefinition[],
  ids: ReadonlyMap<string, ProviderSeedIds>,
  timestamp: string,
): SeedStatement[] {
  z.iso.datetime().parse(timestamp);
  const providers = z.array(providerDefinitionSchema).parse(definitions);
  const providerKeys = new Set(providers.map(({ provider_key }) => provider_key));

  if (providerKeys.size !== providers.length) {
    throw new Error("Provider keys must be unique");
  }

  const missingKeys = requiredProviderKeys.filter((key) => !providerKeys.has(key));
  if (missingKeys.length > 0) {
    throw new Error(`Missing required provider keys: ${missingKeys.join(", ")}`);
  }

  const statements: SeedStatement[] = [];
  const uuidv7 = z.uuidv7();

  for (const provider of providers) {
    const { provider_key, display_name, adapter_type, capabilities, metadata, models } = provider;
    const providerIds = ids.get(provider_key);
    if (!providerIds) {
      throw new Error(`Missing seed IDs for ${provider_key}`);
    }

    const modelInputBudgets = models.flatMap(({ model_slug, input_budget }) => {
      return input_budget ? [{ model_slug, ...input_budget }] : [];
    });

    statements.push({
      sql: upsertProvider,
      params: [
        uuidv7.parse(providerIds.providerId),
        provider_key,
        display_name,
        adapter_type,
        capabilities.supports_model_selection,
        capabilities.supports_effort_selection,
        capabilities.supports_custom_prompt,
        capabilities.supports_usage_reporting,
        capabilities.supports_server_session,
        capabilities.supports_file_injection,
        capabilities.supports_streaming,
        capabilities.observed_model_only,
        JSON.stringify({ ...metadata, model_input_budgets: modelInputBudgets }),
        timestamp,
        timestamp,
      ],
    });

    for (const model of models) {
      statements.push({
        sql: upsertModel,
        params: [
          uuidv7.parse(providerIds.modelIds.get(model.model_slug)),
          model.model_slug,
          model.display_name,
          model.allowed_efforts === null ? null : JSON.stringify(model.allowed_efforts),
          model.is_default,
          model.sort_order,
          provider_key,
        ],
      });
    }

    statements.push({
      sql: disableRemovedModels,
      params: [provider_key, JSON.stringify(models.map(({ model_slug }) => model_slug))],
    });
  }

  return statements;
}

interface ModelRow {
  model_slug: string;
  allowed_efforts_json: string | null;
  is_default: 0 | 1;
  is_enabled: 0 | 1;
}

interface ModelSettings {
  model?: string | null;
  effort?: string | null;
}

/**
 * Resolve the model and effort using one provider's current catalog.
 * Callers check provider enablement and reject unsupported input on settings writes.
 */
export function resolveModelSettings(
  capabilities: Pick<
    ProviderDefinition["capabilities"],
    "supports_model_selection" | "supports_effort_selection"
  >,
  models: readonly ModelRow[],
  memberDefaults: ModelSettings,
  projectOverrides: ModelSettings = {},
): { model: string | null; effort: string | null } {
  if (capabilities.supports_model_selection === 0) {
    return { model: null, effort: null };
  }

  const requestedModel = projectOverrides.model ?? memberDefaults.model ?? null;
  const enabled = models.filter((model) => model.is_enabled === 1);
  const matches = enabled.filter((model) => {
    return requestedModel === null ? model.is_default === 1 : model.model_slug === requestedModel;
  });
  const model = matches[0];

  if (matches.length !== 1 || !model) {
    throw new Error(
      requestedModel === null
        ? "Expected exactly one enabled default model"
        : `Model is unavailable: ${requestedModel}`,
    );
  }

  const effort =
    capabilities.supports_effort_selection === 1
      ? (projectOverrides.effort ?? memberDefaults.effort ?? null)
      : null;

  if (effort !== null) {
    // SQL NULL declares no explicit effort choices. Omission lets the adapter use its default.
    const allowed =
      model.allowed_efforts_json === null
        ? []
        : allowedEffortsSchema.parse(JSON.parse(model.allowed_efforts_json));

    if (!allowed.includes(effort)) {
      throw new Error(`Effort is unavailable for ${model.model_slug}: ${effort}`);
    }
  }

  return { model: model.model_slug, effort };
}
