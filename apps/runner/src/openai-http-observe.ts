import type { OpenAiHttpStateEvent } from "./openai-http-state";

type Obj = Record<string, unknown>;
type Options = {
  baseUrl: string;
  modelId: string;
  apiKeySource: () => Promise<string | null>;
  fetchFn?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
};
export type OpenAiHttpObservation = { events: OpenAiHttpStateEvent[]; usageRawMasked: Obj | null };

function isObject(x: unknown): x is Obj {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

const redacted = "[REDACTED]";
export function maskSensitiveText(text: string): string {
  return text
    .replace(/(\bBearer\s+)[^\s"',;<>]+/gi, `$1${redacted}`)
    .replace(/sk-[a-z0-9._~+/=-]+/gi, redacted)
    .replace(/[a-z0-9._~+/=-]{32,}/gi, redacted);
}

function maskedCopy(body: Obj, key: string): Obj {
  const mask = (value: string) => maskSensitiveText(value.split(key).join(redacted));
  // A path containing a credential has no safe children, even for non-string values.
  const sensitiveName = (name: string) => {
    const s = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    return (
      s === "key" ||
      s === "token" ||
      s.endsWith("apikey") ||
      s.endsWith("authorization") ||
      s.endsWith("apitoken") ||
      s.endsWith("accesskey") ||
      s.endsWith("signingkey") ||
      s.endsWith("authtoken") ||
      s.endsWith("accesstoken") ||
      s.endsWith("refreshtoken") ||
      s.endsWith("idtoken") ||
      s.endsWith("bearertoken") ||
      s.endsWith("sessiontoken") ||
      s.includes("password") ||
      s.includes("secret") ||
      s.includes("credential") ||
      s.endsWith("privatekey") ||
      s.endsWith("cookie")
    );
  };
  function walk(value: unknown, depth: number): unknown {
    if (depth > 48) return redacted;
    if (typeof value === "string") return mask(value);
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
    if (isObject(value)) return objectCopy(value, depth);
    return value;
  }
  function objectCopy(obj: Obj, depth: number): Obj {
    return Object.fromEntries(
      Object.entries(obj).map(([name, val]) => [
        mask(name),
        sensitiveName(name) ? redacted : walk(val, depth + 1),
      ]),
    );
  }
  return objectCopy(body, 0);
}

const num = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
function pricing(model: Obj): boolean | null {
  const signals = new Set<boolean>();
  for (const raw of [model["pricing-status"], model.pricing_status]) {
    if (typeof raw !== "string") continue;
    const status = raw.trim().toLowerCase();
    if (status === "free" || status === "paid") signals.add(status === "free");
  }
  const nested = isObject(model.pricing) ? model.pricing : {};
  for (const obj of [model, nested]) {
    for (const field of ["unit_price", "unitPrice", "price_per_token"]) {
      const n = obj[field];
      if (num(n)) signals.add(n === 0);
    }
  }
  // One non-zero side is enough to disprove free; one zero side alone proves nothing.
  const pair = (input: unknown, output: unknown) => {
    if ((num(input) && input > 0) || (num(output) && output > 0)) signals.add(false);
    else if (input === 0 && output === 0) signals.add(true);
  };
  for (const obj of [model, nested]) {
    pair(obj.input_price, obj.output_price);
    pair(obj.input_price_per_token, obj.output_price_per_token);
  }
  pair(nested.input, nested.output);
  pair(nested.prompt, nested.completion);
  if (signals.size !== 1) return null;
  return signals.has(true);
}

// The pure public projection has a boolean "present". Only emit a *negative* observation
// when this is a complete, well-formed inventory. Missing/partial data is not a missing model.
function modelEvidence(
  body: unknown,
  modelId: string,
): { present: boolean; pricingFree: boolean | null } | null {
  if (!isObject(body) || body.error != null || !Array.isArray(body.data)) return null;
  const rows = body.data.filter(
    (x): x is Obj => isObject(x) && typeof x.id === "string" && x.id.trim().length > 0,
  );
  const matching = rows.filter((x) => x.id === modelId);
  if (matching.length > 1) return null;
  if (matching[0]) return { present: true, pricingFree: pricing(matching[0]) };
  if (
    rows.length !== body.data.length ||
    (body.has_more !== undefined && body.has_more !== false) ||
    body.next_cursor != null ||
    body.next_page != null
  )
    return null;
  return { present: false, pricingFree: null };
}

export function parseModelsList(
  body: unknown,
  modelId: string,
): { present: boolean; pricingFree: boolean | null } {
  return modelEvidence(body, modelId) ?? { present: false, pricingFree: null };
}

type ParsedUsage = {
  quotaExhausted: boolean | null;
  window: "rolling_5h" | "weekly" | "unknown" | null;
};
// Stage 1 has not established a schema. Accept only explicit top-level evidence.
// A remaining count, successful HTTP request or recognized window alone is not a quota signal.
export function parseUsage(body: unknown): ParsedUsage {
  const data = isObject(body) ? body : {};
  const w = data.window;
  const a = data.quota_exhausted;
  const b = data.quotaExhausted;
  const marker = a === undefined ? b : b === undefined || a === b ? a : null;
  return {
    quotaExhausted: data.error == null && typeof marker === "boolean" ? marker : null,
    window: w === "rolling_5h" || w === "weekly" || w === "unknown" ? w : null,
  };
}

type Failure = { type: "key_load_failed" | "observation_unavailable"; at: string };
type ReadResult =
  | { ok: false; event: Failure }
  | { ok: true; body: unknown; key: string; at: string };

export class OpenAiHttpObserver {
  constructor(private readonly options: Options) {}
  private time(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }
  private async read(path: "models" | "usage"): Promise<ReadResult> {
    let key: string | null;
    try {
      key = await this.options.apiKeySource();
    } catch {
      key = null;
    }
    if (!key?.trim()) return { ok: false, event: { type: "key_load_failed", at: this.time() } };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 15_000);
    try {
      const url = `${this.options.baseUrl.replace(/\/+$/, "")}/${path}`;
      const response = await (this.options.fetchFn ?? fetch)(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, event: { type: "observation_unavailable", at: this.time() } };
      }
      const body: unknown = await response.json();
      return { ok: true, body, key, at: this.time() };
    } catch {
      return { ok: false, event: { type: "observation_unavailable", at: this.time() } };
    } finally {
      clearTimeout(timer);
    }
  }
  async observeModels(): Promise<OpenAiHttpStateEvent[]> {
    const res = await this.read("models");
    if (!res.ok) return [res.event];
    const seen = modelEvidence(res.body, this.options.modelId);
    if (!seen) return [{ type: "observation_unavailable", at: res.at }];
    return [
      {
        type: "models_observed",
        modelPresent: seen.present,
        pricingFree: seen.pricingFree,
        at: res.at,
      },
    ];
  }
  async observeUsage(): Promise<OpenAiHttpObservation> {
    const res = await this.read("usage");
    if (!res.ok) return { events: [res.event], usageRawMasked: null };
    const parsed = parseUsage(res.body);
    const events: OpenAiHttpStateEvent[] = [];
    if (parsed.quotaExhausted !== null)
      events.push({
        type: "usage_observed",
        quotaExhausted: parsed.quotaExhausted,
        ...(parsed.window === null ? {} : { window: parsed.window }),
        at: res.at,
      });
    return { events, usageRawMasked: isObject(res.body) ? maskedCopy(res.body, res.key) : null };
  }
}
