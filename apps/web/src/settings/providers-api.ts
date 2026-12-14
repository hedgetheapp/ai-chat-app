import type {
  BinaryFlag,
  ConnectionCheckFailureReason,
  ConnectionCheckResponse,
  EnableProviderResponse,
  ProviderItem,
  ProviderModelItem,
} from "./types";

const CONNECTION_FAILURE_REASONS: ReadonlySet<string> = new Set<ConnectionCheckFailureReason>([
  "runner_unreachable",
  "cli_not_found",
  "auth_failed",
  "timeout",
  "internal_error",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBinaryFlag(value: unknown): value is BinaryFlag {
  return value === 0 || value === 1;
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseProviderModel(raw: unknown): ProviderModelItem | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.model_slug !== "string" ||
    typeof raw.display_name !== "string" ||
    !isBinaryFlag(raw.is_default) ||
    !isBinaryFlag(raw.is_enabled) ||
    typeof raw.sort_order !== "number" ||
    !Number.isFinite(raw.sort_order)
  ) {
    return null;
  }

  let allowedEfforts: readonly string[] | null;
  if (raw.allowed_efforts_json === null || raw.allowed_efforts_json === undefined) {
    allowedEfforts = null;
  } else if (
    Array.isArray(raw.allowed_efforts_json) &&
    raw.allowed_efforts_json.every((item) => typeof item === "string")
  ) {
    allowedEfforts = raw.allowed_efforts_json;
  } else {
    return null;
  }

  return {
    model_slug: raw.model_slug,
    display_name: raw.display_name,
    allowed_efforts_json: allowedEfforts,
    is_default: raw.is_default,
    is_enabled: raw.is_enabled,
    sort_order: raw.sort_order,
  };
}

function parseProviderItem(raw: unknown): ProviderItem | null {
  if (!isRecord(raw)) {
    return null;
  }

  if (
    typeof raw.id !== "string" ||
    typeof raw.provider_key !== "string" ||
    typeof raw.display_name !== "string" ||
    typeof raw.adapter_type !== "string" ||
    !isBinaryFlag(raw.is_enabled) ||
    !isBinaryFlag(raw.supports_model_selection) ||
    !isBinaryFlag(raw.supports_effort_selection) ||
    !isBinaryFlag(raw.supports_custom_prompt) ||
    !isBinaryFlag(raw.supports_usage_reporting) ||
    !isBinaryFlag(raw.supports_server_session) ||
    !isBinaryFlag(raw.supports_file_injection) ||
    !isBinaryFlag(raw.supports_streaming) ||
    !isBinaryFlag(raw.observed_model_only) ||
    typeof raw.updated_at !== "string" ||
    !isFiniteNonNegativeNumber(raw.member_count) ||
    !Array.isArray(raw.models) ||
    !isRecord(raw.jobs) ||
    !isFiniteNonNegativeNumber(raw.jobs.queued) ||
    !isFiniteNonNegativeNumber(raw.jobs.running)
  ) {
    return null;
  }

  const models: ProviderModelItem[] = [];
  for (const rawModel of raw.models) {
    const parsedModel = parseProviderModel(rawModel);
    if (!parsedModel) {
      return null;
    }
    models.push(parsedModel);
  }

  return {
    id: raw.id,
    provider_key: raw.provider_key,
    display_name: raw.display_name,
    adapter_type: raw.adapter_type,
    is_enabled: raw.is_enabled,
    supports_model_selection: raw.supports_model_selection,
    supports_effort_selection: raw.supports_effort_selection,
    supports_custom_prompt: raw.supports_custom_prompt,
    supports_usage_reporting: raw.supports_usage_reporting,
    supports_server_session: raw.supports_server_session,
    supports_file_injection: raw.supports_file_injection,
    supports_streaming: raw.supports_streaming,
    observed_model_only: raw.observed_model_only,
    capabilities_meta_json: raw.capabilities_meta_json ?? null,
    updated_at: raw.updated_at,
    member_count: raw.member_count,
    models,
    jobs: {
      queued: raw.jobs.queued,
      running: raw.jobs.running,
    },
  };
}

/**
 * `GET /api/v1/providers` の応答を厳格に検証して返す。形式不正時は null。
 */
export function parseProvidersListResponse(raw: unknown): ProviderItem[] | null {
  if (!isRecord(raw) || !Array.isArray(raw.providers)) {
    return null;
  }
  const providers: ProviderItem[] = [];
  for (const item of raw.providers) {
    const parsed = parseProviderItem(item);
    if (!parsed) {
      return null;
    }
    providers.push(parsed);
  }
  return providers;
}

/**
 * `POST /api/v1/providers/:id/enabled`（200）の応答を検証して返す。形式不正時は null。
 */
export function parseEnableProviderResponse(raw: unknown): EnableProviderResponse | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (!isBinaryFlag(raw.is_enabled) || typeof raw.updated_at !== "string") {
    return null;
  }
  return {
    is_enabled: raw.is_enabled,
    updated_at: raw.updated_at,
  };
}

/**
 * `POST /api/v1/providers/:id/connection-check`（200）の応答を検証して返す。形式不正時は null。
 */
export function parseConnectionCheckResponse(raw: unknown): ConnectionCheckResponse | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (typeof raw.provider_id !== "string" || typeof raw.checked_at !== "string") {
    return null;
  }
  if (raw.outcome === "ok") {
    if (raw.reason !== "ok") {
      return null;
    }
    return {
      provider_id: raw.provider_id,
      outcome: "ok",
      reason: "ok",
      checked_at: raw.checked_at,
    };
  }
  if (
    raw.outcome === "failed" &&
    typeof raw.reason === "string" &&
    CONNECTION_FAILURE_REASONS.has(raw.reason)
  ) {
    return {
      provider_id: raw.provider_id,
      outcome: "failed",
      reason: raw.reason as ConnectionCheckFailureReason,
      checked_at: raw.checked_at,
    };
  }
  return null;
}

export interface FetchProvidersListResult {
  readonly ok: boolean;
  readonly providers: ProviderItem[];
  readonly status?: number;
}

export async function fetchProvidersList(
  signal: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<FetchProvidersListResult> {
  try {
    const response = await fetchFn("/api/v1/providers", {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    });
    if (signal.aborted) {
      return { ok: false, providers: [] };
    }
    if (!response.ok) {
      return { ok: false, providers: [], status: response.status };
    }
    const json: unknown = await response.json();
    if (signal.aborted) {
      return { ok: false, providers: [] };
    }
    const parsed = parseProvidersListResponse(json);
    if (!parsed) {
      return { ok: false, providers: [], status: response.status };
    }
    return { ok: true, providers: parsed, status: response.status };
  } catch {
    return { ok: false, providers: [] };
  }
}

export type EnableProviderApiResult =
  | { readonly kind: "ok"; readonly data: EnableProviderResponse }
  | { readonly kind: "stale" }
  | { readonly kind: "unknown" };

export async function postEnableProvider(
  provider: Pick<ProviderItem, "id" | "updated_at">,
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<EnableProviderApiResult> {
  try {
    const response = await fetchFn(`/api/v1/providers/${encodeURIComponent(provider.id)}/enabled`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        is_enabled: 1,
        expected_is_enabled: 0,
        expected_updated_at: provider.updated_at,
      }),
      signal,
    });

    if (response.status === 409) {
      return { kind: "stale" };
    }

    if (!response.ok) {
      return { kind: "unknown" };
    }

    const json: unknown = await response.json();
    const parsed = parseEnableProviderResponse(json);
    if (!parsed) {
      return { kind: "unknown" };
    }
    return { kind: "ok", data: parsed };
  } catch {
    return { kind: "unknown" };
  }
}

export async function postConnectionCheck(
  providerId: string,
  signal?: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<ConnectionCheckResponse | null> {
  try {
    const response = await fetchFn(
      `/api/v1/providers/${encodeURIComponent(providerId)}/connection-check`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: {
          Accept: "application/json",
        },
        signal,
      },
    );
    if (!response.ok) {
      return null;
    }
    const json: unknown = await response.json();
    return parseConnectionCheckResponse(json);
  } catch {
    return null;
  }
}
