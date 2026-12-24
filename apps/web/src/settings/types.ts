import type { MemberThemeColor } from "../components/member/member-theme-color";

// Legacy readers may omit this field. null explicitly selects automatic color.
export interface MemberThemePreference {
  theme_color?: MemberThemeColor | null;
}

export type BinaryFlag = 0 | 1;

export type CapabilityFlagKey =
  | "supports_model_selection"
  | "supports_effort_selection"
  | "supports_custom_prompt"
  | "supports_usage_reporting"
  | "supports_server_session"
  | "supports_file_injection"
  | "supports_streaming"
  | "observed_model_only";

export interface ProviderModelItem {
  readonly model_slug: string;
  readonly display_name: string;
  readonly allowed_efforts_json: readonly string[] | null;
  readonly is_default: BinaryFlag;
  readonly is_enabled: BinaryFlag;
  readonly sort_order: number;
}

export interface ProviderJobsSummary {
  readonly queued: number;
  readonly running: number;
}

export interface ProviderItem {
  readonly id: string;
  readonly provider_key: string;
  readonly display_name: string;
  readonly adapter_type: string;
  readonly is_enabled: BinaryFlag;
  readonly supports_model_selection: BinaryFlag;
  readonly supports_effort_selection: BinaryFlag;
  readonly supports_custom_prompt: BinaryFlag;
  readonly supports_usage_reporting: BinaryFlag;
  readonly supports_server_session: BinaryFlag;
  readonly supports_file_injection: BinaryFlag;
  readonly supports_streaming: BinaryFlag;
  readonly observed_model_only: BinaryFlag;
  readonly capabilities_meta_json: unknown;
  readonly updated_at: string;
  readonly member_count: number;
  readonly models: readonly ProviderModelItem[];
  readonly jobs: ProviderJobsSummary;
}

export type ConnectionCheckFailureReason =
  | "runner_unreachable"
  | "cli_not_found"
  | "auth_failed"
  | "timeout"
  | "internal_error";

/** サーバーが実際に検査して確定した接続確認結果（成功／失敗） */
export type ConnectionCheckConfirmedState =
  | { readonly status: "ok"; readonly checkedAt: string }
  | {
      readonly status: "failed";
      readonly reason: ConnectionCheckFailureReason;
      readonly checkedAt: string;
    };

export type ConnectionCheckState =
  | { readonly status: "unchecked" }
  | { readonly status: "checking" }
  | ConnectionCheckConfirmedState
  | {
      /**
       * 応答を取得できなかった／対象 ID 不一致などで結果を確定できない状態（I-2）。
       * サーバー側の確認失敗とは表示を分け、端末時刻を確認時刻にしない。
       * 前回の確定結果があれば previous として「前回」と明示して併記する。
       */
      readonly status: "unavailable";
      readonly previous?: ConnectionCheckConfirmedState;
    };

export interface ConnectionCheckResponse {
  readonly provider_id: string;
  readonly outcome: "ok" | "failed";
  readonly reason: "ok" | ConnectionCheckFailureReason;
  readonly checked_at: string;
}

export interface EnableProviderResponse {
  readonly is_enabled: BinaryFlag;
  readonly updated_at: string;
}

export type EnableActionFeedback =
  | { readonly status: "idle" }
  | { readonly status: "submitting" }
  | { readonly status: "stale"; readonly message: string }
  | { readonly status: "unknown"; readonly message: string }
  /**
   * 認証切れ・認可拒否（401／403）への案内（R2-3）。
   * 成否不明とは分け、状態確認ではなく再ログインを案内する。
   */
  | { readonly status: "auth"; readonly message: string }
  /**
   * 入力・対象に対する確定拒否（400／404）への案内（R2-3）。
   * 変更は受け付けられていないことが確定しているため、成否不明とは分ける。
   */
  | { readonly status: "rejected"; readonly message: string };
