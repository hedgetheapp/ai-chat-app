import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ProviderDefinition, providerDefinitions } from "./provider-definitions.js";
import { buildSeedStatements, type ProviderSeedIds, resolveModelSettings } from "./seed.js";

const initialMigration = readFileSync(
  new URL("../../../migrations/app/0001_phase1_initial.sql", import.meta.url),
  "utf8",
);

function seedIds(definitions: readonly ProviderDefinition[], firstId: number) {
  let nextId = firstId;
  const allocate = () => `019ba000-0000-7000-8000-${String(nextId++).padStart(12, "0")}`;
  return new Map<string, ProviderSeedIds>(
    definitions.map((provider) => [
      provider.provider_key,
      {
        providerId: allocate(),
        modelIds: new Map(provider.models.map((model) => [model.model_slug, allocate()])),
      },
    ]),
  );
}

describe("provider seed against APP_DB 0001", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
    db.exec(initialMigration);
  });

  afterEach(() => {
    db.close();
  });

  function apply(
    definitions = providerDefinitions,
    firstId = 1,
    timestamp = "2026-12-08T00:00:00.000Z",
  ) {
    const statements = buildSeedStatements(definitions, seedIds(definitions, firstId), timestamp);
    db.exec("BEGIN");
    try {
      for (const { sql, params } of statements) {
        db.prepare(sql).run(...params);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function snapshot() {
    return {
      providers: db.prepare("SELECT * FROM ai_providers ORDER BY provider_key").all(),
      models: db.prepare("SELECT * FROM ai_provider_models ORDER BY provider_id, model_slug").all(),
    };
  }

  it("inserts all four providers disabled and reapplies without changing rows or timestamps", () => {
    apply();
    const first = snapshot();

    expect(
      first.providers.map(({ provider_key, is_enabled, supports_streaming }) => [
        provider_key,
        is_enabled,
        supports_streaming,
      ]),
    ).toEqual([
      ["chatgpt_plan", 0, 0],
      ["codex_exec", 0, 0],
      ["gemini_agy", 0, 0],
      ["muse_gadget", 0, 0],
    ]);
    expect(first.models.map(({ model_slug }) => model_slug)).toEqual([
      "gemini-4-neon",
      "gpt-6.1-terra",
    ]);

    apply(providerDefinitions, 100, "2026-12-09T00:00:00.000Z");
    expect(snapshot()).toEqual(first);
  });

  it("updates declared fields while preserving provider and model operational state and IDs", () => {
    apply();
    db.exec(`
      UPDATE ai_providers SET is_enabled = 1 WHERE provider_key = 'gemini_agy';
      UPDATE ai_provider_models SET is_enabled = 0 WHERE model_slug = 'gemini-4-neon';
    `);
    const previous = snapshot();
    const changed = providerDefinitions.map((provider) =>
      provider.provider_key === "gemini_agy"
        ? { ...provider, display_name: "Gemini test" }
        : provider,
    );
    const timestamp = "2026-12-09T00:00:00.000Z";

    apply(changed, 100, timestamp);
    expect(snapshot()).toEqual({
      providers: previous.providers.map((provider) =>
        provider.provider_key === "gemini_agy"
          ? { ...provider, display_name: "Gemini test", updated_at: timestamp }
          : provider,
      ),
      models: previous.models,
    });
  });

  it("disables an omitted model in place and leaves it disabled if it is listed again", () => {
    apply();
    const previous = snapshot();
    const changed = providerDefinitions.map((provider) =>
      provider.provider_key === "gemini_agy" ? { ...provider, models: [] } : provider,
    );
    const expected = previous.models.map((model) =>
      model.model_slug === "gemini-4-neon" ? { ...model, is_enabled: 0 } : model,
    );

    apply(changed);
    apply(changed);
    expect(snapshot().models).toEqual(expected);
    apply();
    expect(snapshot().models).toEqual(expected);
  });

  it("stores a NULL effort declaration as SQL NULL", () => {
    const changed = providerDefinitions.map((provider) => ({
      ...provider,
      models: provider.models.map((model) => ({ ...model, allowed_efforts: null })),
    }));

    apply(changed);
    expect(snapshot().models.map(({ allowed_efforts_json }) => allowed_efforts_json)).toEqual([
      null,
      null,
    ]);
  });
  it("rejects an omitted built-in provider before changing seeded rows", () => {
    apply();
    const previous = snapshot();
    expect(previous.models).toContainEqual(
      expect.objectContaining({ model_slug: "gpt-6.1-terra", is_enabled: 1 }),
    );

    const changed = providerDefinitions.filter(({ provider_key }) => provider_key !== "codex_exec");

    expect(() => apply(changed, 100, "2026-12-09T00:00:00.000Z")).toThrow(
      "Missing required provider keys: codex_exec",
    );
    expect(snapshot()).toEqual(previous);
  });
});

describe("model and effort resolution", () => {
  const supportsSelection = {
    supports_model_selection: 1,
    supports_effort_selection: 1,
  } as const;
  const defaultModel = {
    model_slug: "default",
    allowed_efforts_json: '["low"]',
    is_default: 1,
    is_enabled: 1,
  } as const;
  const alternate = {
    model_slug: "alternate",
    allowed_efforts_json: '["high"]',
    is_default: 0,
    is_enabled: 1,
  } as const;
  const models = [alternate, defaultModel];

  it("resolves project override, member default, then the enabled catalog default", () => {
    expect(
      resolveModelSettings(
        supportsSelection,
        models,
        { model: "default", effort: "low" },
        { model: "alternate", effort: "high" },
      ),
    ).toEqual({ model: "alternate", effort: "high" });
    expect(
      resolveModelSettings(supportsSelection, models, { model: "alternate" }, { model: null }),
    ).toEqual({ model: "alternate", effort: null });
    expect(resolveModelSettings(supportsSelection, models, {})).toEqual({
      model: "default",
      effort: null,
    });
    expect(() =>
      resolveModelSettings(supportsSelection, models, { effort: "low" }, { model: "alternate" }),
    ).toThrow("Effort is unavailable for alternate");
  });

  it("rejects an unavailable explicit model and a missing or ambiguous enabled default", () => {
    const disabledDefault = { ...defaultModel, is_enabled: 0 as const };
    expect(() =>
      resolveModelSettings(
        supportsSelection,
        [...models, { ...disabledDefault, model_slug: "old" }],
        {
          model: "old",
        },
      ),
    ).toThrow("Model is unavailable: old");
    expect(() => resolveModelSettings(supportsSelection, [alternate, disabledDefault], {})).toThrow(
      "Expected exactly one enabled default model",
    );
    expect(() =>
      resolveModelSettings(supportsSelection, [defaultModel, { ...alternate, is_default: 1 }], {}),
    ).toThrow("Expected exactly one enabled default model");
  });

  it("accepts omitted effort with SQL NULL and rejects an explicit effort", () => {
    const catalog = [{ ...defaultModel, allowed_efforts_json: null }];
    expect(resolveModelSettings(supportsSelection, catalog, { effort: null })).toEqual({
      model: "default",
      effort: null,
    });
    expect(() => resolveModelSettings(supportsSelection, catalog, { effort: "low" })).toThrow(
      "Effort is unavailable for default",
    );
  });

  it("resolves non-supported saved values to NULL", () => {
    expect(
      resolveModelSettings({ supports_model_selection: 0, supports_effort_selection: 0 }, [], {
        model: "old",
        effort: "low",
      }),
    ).toEqual({ model: null, effort: null });
    expect(
      resolveModelSettings({ supports_model_selection: 1, supports_effort_selection: 0 }, models, {
        effort: "old",
      }),
    ).toEqual({ model: "default", effort: null });
  });
});
