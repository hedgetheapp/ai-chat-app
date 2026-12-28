-- 登録形のみ。プロバイダの有効化はこの migration では行わない。
INSERT OR IGNORE INTO ai_providers (
  id, provider_key, display_name, adapter_type, is_enabled,
  supports_model_selection, supports_effort_selection, supports_custom_prompt,
  supports_usage_reporting, supports_server_session, supports_file_injection,
  supports_streaming, observed_model_only, capabilities_meta_json, created_at, updated_at
) VALUES (
  'prov-stencil-glimmer', 'stencil_glimmer', 'Stencil Cloud (Glimmer)', 'openai_http', 0,
  1, 1, 1,
  1, 0, 0,
  0, 0,
  '{"connection_type":"openai_http","wake":"on_assignment","progress_reporting":"tool_steps","result_fixation":"app_persistence"}',
  '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.000Z'
);

INSERT OR IGNORE INTO ai_provider_models (
  id, provider_id, model_slug, display_name, allowed_efforts_json,
  is_default, is_enabled, sort_order
) VALUES (
  'provmodel-stencil-glimmer-1', 'prov-stencil-glimmer', 'meta/muse-glimmer-1.5',
  'Muse Glimmer 1.5', '["low","medium","high","xhigh"]', 1, 1, 0
);
