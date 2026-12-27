export type OpenAiHttpErrorKind =
  | "rate_limited"
  | "auth_invalid"
  | "client_restricted"
  | "model_not_found"
  | "free_tier_changed"
  | "bad_request"
  | "server_error"
  | "network"
  | "timeout"
  | "unknown";

export type OpenAiHttpErrorClassification = {
  kind: OpenAiHttpErrorKind;
  errorCode: string;
  providerStatus: string;
  retryAfterSec?: number;
};

type Input = {
  status: number | null;
  bodyText?: string;
  retryAfterHeader?: string | null;
  networkErrorName?: string;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function bodyRecord(text?: string) {
  if (!text) return undefined;
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

// Do not let Date.parse interpret malformed delay-seconds (e.g. "1.5") as a date.
const httpDates = [
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/,
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT$/,
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/,
];

function headerDelay(header?: string | null): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  const format = httpDates.findIndex((pattern) => pattern.test(value));
  if (format < 0) return undefined;
  // asctime has no explicit timezone; HTTP dates are always UTC.
  const epoch = Date.parse(format === 2 ? `${value} GMT` : value);
  return Number.isFinite(epoch) ? Math.max(0, Math.ceil((epoch - Date.now()) / 1000)) : undefined;
}

function bodyDelay(text?: string): number | undefined {
  const root = bodyRecord(text);
  for (const obj of [record(root?.error), root]) {
    for (const field of ["retry_after", "retry_after_sec", "retry_after_seconds"]) {
      const n = obj?.[field];
      if (
        typeof n === "number" &&
        Number.isFinite(n) &&
        n >= 0 &&
        Number.isSafeInteger(Math.ceil(n))
      ) {
        return Math.ceil(n);
      }
    }
  }
  return undefined;
}

// This function owns the complete initial mapping. Diagnostics are constants, never upstream text.
export function classifyOpenAiHttpError(input: Input): OpenAiHttpErrorClassification {
  const result = (kind: OpenAiHttpErrorKind, errorCode: string, providerStatus: string) => ({
    kind,
    errorCode,
    providerStatus,
  });
  const auth = "PROVIDER_AUTH_REQUIRED";
  const temp = "PROVIDER_TEMPORARILY_UNAVAILABLE";
  const config = "PROVIDER_CONFIG_INVALID";
  if (input.networkErrorName === "AbortError") return result("timeout", temp, "TIMEOUT");
  if (input.status === null) return result("network", temp, "NETWORK_ERROR");
  switch (input.status) {
    case 429: {
      const seconds = headerDelay(input.retryAfterHeader) ?? bodyDelay(input.bodyText);
      const limited = result("rate_limited", "PROVIDER_RATE_LIMITED", "RATE_LIMITED");
      return seconds === undefined ? limited : { ...limited, retryAfterSec: seconds };
    }
    case 401:
      return result("auth_invalid", auth, "AUTH_REQUIRED");
    case 403: {
      const err = record(bodyRecord(input.bodyText)?.error);
      const codes = [err?.code, err?.type]
        .filter((x): x is string => typeof x === "string" && /^[a-z0-9_.-]{1,64}$/i.test(x))
        .map((x) => x.toLowerCase());
      const restricted = result("client_restricted", auth, "CLIENT_RESTRICTED");
      if (codes.some((x) => x.includes("grant_client_restricted"))) return restricted;
      if (codes.some((x) => /pricing|pass|payment|subscription/.test(x)))
        return result("free_tier_changed", auth, "FREE_TIER_CHANGED");
      return restricted;
    }
    case 404:
      return result("model_not_found", config, "MODEL_NOT_FOUND");
    case 400:
      return result("bad_request", config, "HTTP_400");
    default:
      if (input.status >= 500 && input.status <= 599)
        return result("server_error", temp, "TEMPORARILY_UNAVAILABLE");
      return result("unknown", "PROVIDER_RESPONSE_INVALID", "UNKNOWN");
  }
}
