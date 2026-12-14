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

export type ConnectionCheckState =
  | { readonly status: "unchecked" }
  | { readonly status: "checking" }
  | { readonly status: "ok"; readonly checkedAt: string }
  | {
      readonly status: "failed";
      readonly reason: ConnectionCheckFailureReason;
      readonly checkedAt: string;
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
  | { readonly status: "unknown"; readonly message: string };
