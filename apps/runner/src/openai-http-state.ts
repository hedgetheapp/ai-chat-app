import type { OpenAiHttpErrorKind } from "./openai-http-errors";

export type OpenAiHttpInterventionReason =
  | "auth_invalid"
  | "key_unavailable"
  | "client_restricted"
  | "model_missing"
  | "free_tier_changed";

type Window = "rolling_5h" | "weekly" | "unknown";
export type OpenAiHttpProviderState =
  | { name: "unobserved"; observedAt: string | null }
  | { name: "connected_unverified"; observedAt: string }
  | { name: "active"; observedAt: string }
  | { name: "suspended_quota"; observedAt: string; window: Window; retryAfterSec?: number }
  | { name: "stopped_intervention"; observedAt: string; reason: OpenAiHttpInterventionReason };

export type OpenAiHttpStateEvent =
  | { type: "models_observed"; modelPresent: boolean; pricingFree: boolean | null; at: string }
  | { type: "inference_succeeded"; at: string }
  | { type: "inference_failed"; kind: OpenAiHttpErrorKind; retryAfterSec?: number; at: string }
  | { type: "key_load_failed"; at: string }
  | { type: "usage_observed"; quotaExhausted: boolean; window?: Window; at: string }
  | { type: "manual_revalidate_succeeded"; at: string }
  | { type: "observation_unavailable"; at: string };

export function initialOpenAiHttpState(): OpenAiHttpProviderState {
  return { name: "unobserved", observedAt: null };
}

// No persistence or eligibility: lifecycle owner holds the returned value in memory.
export function transitionOpenAiHttpState(
  state: OpenAiHttpProviderState,
  event: OpenAiHttpStateEvent,
): OpenAiHttpProviderState {
  const observedAt = event.at;
  const stop = (reason: OpenAiHttpInterventionReason): OpenAiHttpProviderState => ({
    name: "stopped_intervention",
    reason,
    observedAt,
  });
  if (state.name === "stopped_intervention") {
    return event.type === "manual_revalidate_succeeded" ? { name: "active", observedAt } : state;
  }
  switch (event.type) {
    case "models_observed":
      if (!event.modelPresent) return stop("model_missing");
      if (event.pricingFree === false) return stop("free_tier_changed");
      return state.name === "unobserved" ? { name: "connected_unverified", observedAt } : state;
    case "key_load_failed":
      return stop("key_unavailable");
    case "inference_failed": {
      switch (event.kind) {
        case "auth_invalid":
        case "client_restricted":
        case "free_tier_changed":
          return stop(event.kind);
        case "model_not_found":
          return stop("model_missing");
        case "rate_limited":
          return {
            name: "suspended_quota",
            window: "unknown",
            observedAt,
            ...(event.retryAfterSec === undefined ? {} : { retryAfterSec: event.retryAfterSec }),
          };
        case "bad_request":
        case "server_error":
        case "network":
        case "timeout":
        case "unknown":
          return state;
      }
      break;
    }
    case "inference_succeeded":
      return { name: "active", observedAt };
    case "usage_observed":
      if (event.quotaExhausted) {
        const prior = state.name === "suspended_quota" ? state : undefined;
        const window = event.window ?? prior?.window ?? "unknown";
        // Retry-After is relative to the observation that set it, not this one.
        if (prior && prior.retryAfterSec !== undefined) {
          const expiresAt = Date.parse(prior.observedAt) + prior.retryAfterSec * 1000;
          const now = Date.parse(observedAt);
          // An unusable observation time cannot prove expiry. Keep the old anchor.
          if (!Number.isFinite(now)) return { ...prior, window };
          if (expiresAt > now)
            return {
              name: "suspended_quota",
              window,
              observedAt,
              retryAfterSec: (expiresAt - now) / 1000,
            };
        }
        return { name: "suspended_quota", window, observedAt };
      }
      return state.name === "suspended_quota"
        ? { name: "connected_unverified", observedAt }
        : state;
    case "observation_unavailable":
    case "manual_revalidate_succeeded":
      return state;
  }
  return state;
}

export function openAiHttpHealthSnapshot(state: OpenAiHttpProviderState): Record<string, unknown> {
  const base = { state: state.name, observed_at: state.observedAt };
  if (state.name === "stopped_intervention") return { ...base, reason: state.reason };
  if (state.name === "suspended_quota")
    return {
      ...base,
      window: state.window,
      ...(state.retryAfterSec === undefined ? {} : { retry_after_sec: state.retryAfterSec }),
    };
  return base;
}

// Integration-side addition (stage2-contracts.md fixes this shape; the U3 candidate
// delivered the pure functions only). Thin holder over the functions above.
export class OpenAiHttpStateStore {
  #current: OpenAiHttpProviderState = initialOpenAiHttpState();
  get state(): OpenAiHttpProviderState {
    return this.#current;
  }
  apply(event: OpenAiHttpStateEvent): OpenAiHttpProviderState {
    this.#current = transitionOpenAiHttpState(this.#current, event);
    return this.#current;
  }
  snapshot(): Record<string, unknown> {
    return openAiHttpHealthSnapshot(this.#current);
  }
}
