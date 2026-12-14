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

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * 日時文字列として解釈できるか（I-2：checked_at の検証）。
 * worker は `Date#toISOString()` 形式で返す。解釈できない文字列は確定結果として扱わない。
 */
function isValidDateTimeString(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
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
    !isNonEmptyString(raw.id) ||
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
    !isNonEmptyString(raw.updated_at) ||
    !isNonNegativeInteger(raw.member_count) ||
    !Array.isArray(raw.models) ||
    !isRecord(raw.jobs) ||
    !isNonNegativeInteger(raw.jobs.queued) ||
    !isNonNegativeInteger(raw.jobs.running)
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
  const seenIds = new Set<string>();
  for (const item of raw.providers) {
    const parsed = parseProviderItem(item);
    if (!parsed) {
      return null;
    }
    // 行のキーと操作先の一意性（N-2）：重複 ID は形式不正として扱う
    if (seenIds.has(parsed.id)) {
      return null;
    }
    seenIds.add(parsed.id);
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
  // updated_at は次回の期待値として使うため、空文字列は成功応答として認めない（I-6／N-2）
  if (!isBinaryFlag(raw.is_enabled) || !isNonEmptyString(raw.updated_at)) {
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
  // 対象 ID が空、または確認時刻として解釈できない応答は確定結果として扱わない（I-2）
  if (!isNonEmptyString(raw.provider_id) || !isValidDateTimeString(raw.checked_at)) {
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
    // 成功条件は 200 のみ（I-6）。他の 2xx は成功として扱わない
    if (response.status !== 200) {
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

    // worker の本エンドポイントで 409 は stale_state のみ（実物確認済み）。
    // 400 validation_error／404 not_found／401・403（認証層）は stale と混同せず unknown とする
    if (response.status === 409) {
      return { kind: "stale" };
    }

    // 成功条件は 200 のみ（I-6）。他の 2xx は成功として扱わない
    if (response.status !== 200) {
      return { kind: "unknown" };
    }

    const json: unknown = await response.json();
    const parsed = parseEnableProviderResponse(json);
    if (!parsed) {
      return { kind: "unknown" };
    }
    // 目標状態（is_enabled: 1）と一致しない応答は成功として確定しない（I-6）。
    // 汎用パーサーが 0 を読めることと、目標 1 の操作成功を認めることは別。
    if (parsed.is_enabled !== 1) {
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
    // 成功条件は 200 のみ（I-6）。それ以外は「結果を取得できなかった」として null
    if (response.status !== 200) {
      return null;
    }
    const json: unknown = await response.json();
    return parseConnectionCheckResponse(json);
  } catch {
    return null;
  }
}
