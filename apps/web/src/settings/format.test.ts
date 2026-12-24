import { describe, expect, it } from "vitest";
import {
  buildProviderCapabilitySummary,
  formatAllowedEfforts,
  formatHistoryReconstructionLimit,
} from "./format";
import type { ProviderItem, ProviderModelItem } from "./types";

function makeModel(overrides: Partial<ProviderModelItem> = {}): ProviderModelItem {
  return {
    model_slug: "gpt-5",
    display_name: "GPT-5",
    allowed_efforts_json: ["low", "medium", "high"],
    is_default: 1,
    is_enabled: 1,
    sort_order: 1,
    ...overrides,
  };
}

function makeProvider(overrides: Partial<ProviderItem> = {}): ProviderItem {
  return {
    id: "prov-1",
    provider_key: "codex-cli",
    display_name: "Codex CLI",
    adapter_type: "codex_cli",
    is_enabled: 0,
    supports_model_selection: 1,
    supports_effort_selection: 1,
    supports_custom_prompt: 1,
    supports_usage_reporting: 1,
    supports_server_session: 1,
    supports_file_injection: 1,
    supports_streaming: 1,
    observed_model_only: 0,
    capabilities_meta_json: null,
    updated_at: "2026-12-14T10:00:00Z",
    member_count: 2,
    models: [
      makeModel({ model_slug: "gpt-5", is_enabled: 1 }),
      makeModel({ model_slug: "gpt-4o-mini", display_name: "GPT-4o mini", is_enabled: 0 }),
    ],
    jobs: { queued: 0, running: 0 },
    ...overrides,
  };
}

describe("formatHistoryReconstructionLimit", () => {
  it("formats utf8_bytes with ja-JP thousands separators", () => {
    expect(
      formatHistoryReconstructionLimit({
        history_reconstruction_limit: { max: 120000, unit: "utf8_bytes" },
      }),
    ).toBe("120,000 UTF-8 バイト");
    expect(
      formatHistoryReconstructionLimit({
        history_reconstruction_limit: { max: 0, unit: "utf8_bytes" },
      }),
    ).toBe("0 UTF-8 バイト");
  });

  it("formats input_tokens with ja-JP thousands separators", () => {
    expect(
      formatHistoryReconstructionLimit({
        history_reconstruction_limit: { max: 32768, unit: "input_tokens" },
      }),
    ).toBe("32,768 入力トークン");
  });

  it("returns null when missing or malformed", () => {
    expect(formatHistoryReconstructionLimit(null)).toBeNull();
    expect(formatHistoryReconstructionLimit(undefined)).toBeNull();
    expect(formatHistoryReconstructionLimit([])).toBeNull();
    expect(formatHistoryReconstructionLimit("120000")).toBeNull();
    expect(formatHistoryReconstructionLimit({})).toBeNull();
    expect(formatHistoryReconstructionLimit({ history_reconstruction_limit: null })).toBeNull();
    expect(formatHistoryReconstructionLimit({ history_reconstruction_limit: [] })).toBeNull();
    expect(
      formatHistoryReconstructionLimit({
        history_reconstruction_limit: { max: -1, unit: "utf8_bytes" },
      }),
    ).toBeNull();
    expect(
      formatHistoryReconstructionLimit({
        history_reconstruction_limit: { max: Number.NaN, unit: "utf8_bytes" },
      }),
    ).toBeNull();
    expect(
      formatHistoryReconstructionLimit({
        history_reconstruction_limit: { max: Number.POSITIVE_INFINITY, unit: "input_tokens" },
      }),
    ).toBeNull();
    expect(
      formatHistoryReconstructionLimit({
        history_reconstruction_limit: { max: "120000", unit: "utf8_bytes" },
      }),
    ).toBeNull();
    expect(
      formatHistoryReconstructionLimit({
        history_reconstruction_limit: { max: 1000, unit: "characters" },
      }),
    ).toBeNull();
    expect(
      formatHistoryReconstructionLimit({
        history_reconstruction_limit: { max: 1000 },
      }),
    ).toBeNull();
  });
});

describe("buildProviderCapabilitySummary", () => {
  it("builds capability summary with enabled model count and no observed-only note for standard providers", () => {
    const provider = makeProvider({
      supports_model_selection: 1,
      supports_effort_selection: 0,
      supports_custom_prompt: 1,
      supports_usage_reporting: 0,
      supports_server_session: 1,
      observed_model_only: 0,
      models: [
        makeModel({ model_slug: "m1", is_enabled: 1 }),
        makeModel({ model_slug: "m2", is_enabled: 0 }),
        makeModel({ model_slug: "m3", is_enabled: 1 }),
      ],
    });

    expect(buildProviderCapabilitySummary(provider)).toEqual({
      observedModelOnlyNote: null,
      items: [
        { label: "モデル選択", supported: true },
        { label: "推論レベル", supported: false },
        { label: "カスタムプロンプト", supported: true },
        { label: "使用量報告", supported: false },
        { label: "継続セッション", supported: true },
      ],
      enabledModelCount: 2,
    });
  });

  it("includes observedModelOnlyNote when observed_model_only is 1", () => {
    const museProvider = makeProvider({
      id: "prov-muse",
      provider_key: "muse-cli",
      display_name: "Muse",
      supports_model_selection: 0,
      supports_effort_selection: 0,
      supports_custom_prompt: 0,
      supports_usage_reporting: 0,
      supports_server_session: 1,
      observed_model_only: 1,
      models: [],
    });

    expect(buildProviderCapabilitySummary(museProvider)).toEqual({
      observedModelOnlyNote: "モデル・推論レベル・カスタムプロンプト：この接続は非対応",
      items: [
        { label: "モデル選択", supported: false },
        { label: "推論レベル", supported: false },
        { label: "カスタムプロンプト", supported: false },
        { label: "使用量報告", supported: false },
        { label: "継続セッション", supported: true },
      ],
      enabledModelCount: 0,
    });
  });
});

describe("formatAllowedEfforts", () => {
  it("returns 非対応 when provider does not support effort selection", () => {
    const provider = makeProvider({ supports_effort_selection: 0 });
    const model = makeModel({ allowed_efforts_json: ["low", "high"] });
    expect(formatAllowedEfforts(provider, model)).toBe("非対応");
  });

  it("returns 候補は未定義 when allowed_efforts_json is null", () => {
    const provider = makeProvider({ supports_effort_selection: 1 });
    expect(formatAllowedEfforts(provider, makeModel({ allowed_efforts_json: null }))).toBe(
      "候補は未定義",
    );
  });

  it("returns 候補なし when allowed_efforts_json is an empty array (N-1)", () => {
    const provider = makeProvider({ supports_effort_selection: 1 });
    expect(formatAllowedEfforts(provider, makeModel({ allowed_efforts_json: [] }))).toBe(
      "候補なし",
    );
  });

  it("joins allowed effort candidates with slash separators", () => {
    const provider = makeProvider({ supports_effort_selection: 1 });
    const model = makeModel({ allowed_efforts_json: ["low", "medium", "high"] });
    expect(formatAllowedEfforts(provider, model)).toBe("low / medium / high");
  });
});
