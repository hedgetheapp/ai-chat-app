import type { SettingsProvider } from "./resolve";

type Flag = 0 | 1;

export type ProviderState = {
  is_enabled: Flag;
  updated_at: string;
};

export type ProviderRow = SettingsProvider &
  ProviderState & {
    provider_key: string;
    display_name: string;
    adapter_type: string;
    supports_usage_reporting: Flag;
    supports_server_session: Flag;
    supports_file_injection: Flag;
    supports_streaming: Flag;
    observed_model_only: Flag;
    capabilities_meta_json: string | null;
  };
