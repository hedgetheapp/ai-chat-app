import type {
  CapabilityFlagKey,
  ConnectionCheckFailureReason,
  ProviderItem,
  ProviderModelItem,
} from "./types";

/**
 * 接続確認の公開用失敗理由文言（T-21 設計判断 5）。
 */
export const CONNECTION_CHECK_FAILURE_LABELS: Readonly<
  Record<ConnectionCheckFailureReason, string>
> = {
  runner_unreachable: "実行環境に接続できませんでした",
  cli_not_found: "接続先のプログラムが見つかりません",
  auth_failed: "接続先の認証に失敗しました",
  timeout: "接続確認がタイムアウトしました",
  internal_error: "接続確認でエラーが発生しました",
};

/**
 * 能力 8 フラグの日本語ラベルと表示順（T-21 設計判断 10、設定 §4）。
 */
export const CAPABILITY_FLAG_ENTRIES: ReadonlyArray<{
  readonly key: CapabilityFlagKey;
  readonly label: string;
}> = [
  { key: "supports_model_selection", label: "モデル選択" },
  { key: "supports_effort_selection", label: "推論レベル選択" },
  { key: "supports_custom_prompt", label: "カスタムプロンプト" },
  { key: "supports_usage_reporting", label: "使用量報告" },
  { key: "supports_server_session", label: "サーバー側継続セッション" },
  { key: "supports_file_injection", label: "ファイル投入" },
  { key: "supports_streaming", label: "逐次応答配信" },
  { key: "observed_model_only", label: "観測専用モデル" },
];

const NUMBER_FORMATTER = new Intl.NumberFormat("ja-JP");

/**
 * `capabilities_meta_json.history_reconstruction_limit` を読み取り専用表示用に整形する（T-21 設計判断 9）。
 * 欠落・形式不正時は null を返し、表示を省略する。
 */
export function formatHistoryReconstructionLimit(meta: unknown): string | null {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    return null;
  }
  const limit = (meta as Record<string, unknown>).history_reconstruction_limit;
  if (typeof limit !== "object" || limit === null || Array.isArray(limit)) {
    return null;
  }
  const { max, unit } = limit as Record<string, unknown>;
  if (typeof max !== "number" || !Number.isFinite(max) || max < 0) {
    return null;
  }
  const formattedMax = NUMBER_FORMATTER.format(max);
  if (unit === "utf8_bytes") {
    return `${formattedMax} UTF-8 バイト`;
  }
  if (unit === "input_tokens") {
    return `${formattedMax} 入力トークン`;
  }
  return null;
}

export interface ProviderCapabilitySummaryItem {
  readonly label: string;
  readonly supported: boolean;
}

export interface ProviderCapabilitySummary {
  readonly observedModelOnlyNote: string | null;
  readonly items: readonly ProviderCapabilitySummaryItem[];
  readonly enabledModelCount: number;
}

/**
 * S2 初回セットアップ向けの対応範囲要約を組み立てる（T-21 設計判断 10、設定 §3）。
 */
export function buildProviderCapabilitySummary(provider: ProviderItem): ProviderCapabilitySummary {
  const enabledModelCount = provider.models.filter((model) => model.is_enabled === 1).length;

  return {
    observedModelOnlyNote:
      provider.observed_model_only === 1
        ? "モデル・推論レベル・カスタムプロンプト：この接続は非対応"
        : null,
    items: [
      { label: "モデル選択", supported: provider.supports_model_selection === 1 },
      { label: "推論レベル", supported: provider.supports_effort_selection === 1 },
      { label: "カスタムプロンプト", supported: provider.supports_custom_prompt === 1 },
      { label: "使用量報告", supported: provider.supports_usage_reporting === 1 },
      { label: "継続セッション", supported: provider.supports_server_session === 1 },
    ],
    enabledModelCount,
  };
}

/**
 * S3 モデル一覧の許容推論レベル表記（T-21 設計判断 10、設定 §4）。
 * worker は DB の JSON をそのまま返すため、NULL（未定義）と空配列（定義済みで候補なし）は
 * 契約上区別できる。表示も分ける（N-1）。
 */
export function formatAllowedEfforts(provider: ProviderItem, model: ProviderModelItem): string {
  if (provider.supports_effort_selection === 0) {
    return "非対応";
  }
  if (model.allowed_efforts_json === null) {
    return "候補は未定義";
  }
  if (model.allowed_efforts_json.length === 0) {
    return "候補なし";
  }
  return model.allowed_efforts_json.join(" / ");
}
