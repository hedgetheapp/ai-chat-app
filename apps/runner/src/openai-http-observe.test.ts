import { afterEach, describe, expect, it, vi } from "vitest";
import {
  maskSensitiveText,
  OpenAiHttpObserver,
  parseModelsList,
  parseUsage,
} from "./openai-http-observe";

const at = "2026-01-01T01:02:03.000Z";
const dummy = "fake-fixture-key";
const id = "example/model";
const base = "https://provider.invalid/v1/";
const observer = (
  fetchFn: typeof fetch,
  apiKeySource: () => Promise<string | null> = async () => dummy,
  timeoutMs = 1000,
) =>
  new OpenAiHttpObserver({
    baseUrl: base,
    modelId: id,
    now: () => new Date(at),
    fetchFn,
    apiKeySource,
    timeoutMs,
  });
const reply = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
const row = (fields: Record<string, unknown>) => ({ data: [{ id, ...fields }] });
afterEach(() => vi.useRealTimers());

describe("interpret observations without guessing", () => {
  it.each([
    [{ "pricing-status": "free" }, true],
    [{ pricing_status: "paid" }, false],
    [{}, null],
    [{ pricing_status: "future-value" }, null],
    [{ unit_price: 0 }, true],
    [{ unit_price: 0.2 }, false],
    [{ input_price: 0 }, null],
    [{ input_price: 0, output_price: 0 }, true],
    [{ input_price: 0, output_price: 0.01 }, false],
    [{ unit_price: "0" }, null],
    [{ unit_price: -1 }, null],
    [{ pricing_status: "free", unit_price: 1 }, null],
  ] as const)("price evidence %#", (fields, pricingFree) => {
    expect(parseModelsList(row(fields), id)).toEqual({ present: true, pricingFree });
  });
  it("missing requested model has unknown pricing, including an empty valid list", () => {
    expect(parseModelsList({ data: [{ id: "another", pricing_status: "free" }] }, id)).toEqual({
      present: false,
      pricingFree: null,
    });
    expect(parseModelsList({ data: [] }, id)).toEqual({ present: false, pricingFree: null });
  });
  it("usage requires explicit boolean; missing fields are null, not false or zero", () => {
    for (const body of [
      null,
      {},
      [],
      { quota_exhausted: "false", window: 5 },
      { remaining: 0 },
      { quota_exhausted: 0 },
    ]) {
      expect(parseUsage(body)).toEqual({ quotaExhausted: null, window: null });
    }
    expect(parseUsage({ quota_exhausted: false })).toEqual({ quotaExhausted: false, window: null });
    expect(parseUsage({ quota_exhausted: true, window: "weekly" })).toEqual({
      quotaExhausted: true,
      window: "weekly",
    });
    expect(parseUsage({ window: "rolling_5h" })).toEqual({
      quotaExhausted: null,
      window: "rolling_5h",
    });
  });
  it("conflicting quota markers or an error envelope do not prove quota state", () => {
    expect(parseUsage({ quotaExhausted: true }).quotaExhausted).toBe(true);
    expect(parseUsage({ quota_exhausted: false, quotaExhausted: true }).quotaExhausted).toBeNull();
    expect(parseUsage({ error: {}, quota_exhausted: false }).quotaExhausted).toBeNull();
  });
  it("masks sk prefixes, bearer credential and opaque token-like strings", () => {
    const opaque = "ABCD1234".repeat(6);
    const masked = maskSensitiveText(`ok sk-FAKE_123 bEaReR low.fake-4 ${opaque} ok`);
    for (const secret of ["sk-FAKE_123", "low.fake-4", opaque])
      expect(masked).not.toContain(secret);
    expect(masked).toContain("ok");
  });
});

describe("mocked HTTP observation", () => {
  it("GETs versioned models once, with bearer auth and redirection disabled", async () => {
    const get = reply(row({ pricing_status: "free" }));
    expect(await observer(get).observeModels()).toEqual([
      { type: "models_observed", modelPresent: true, pricingFree: true, at },
    ]);
    expect(get).toHaveBeenCalledTimes(1);
    const call = get.mock.calls[0];
    expect(String(call?.[0])).toBe(`${base}models`);
    expect(call?.[1]?.method).toBe("GET");
    expect(call?.[1]?.redirect).toBe("error");
    expect(new Headers(call?.[1]?.headers).get("authorization")).toBe(`Bearer ${dummy}`);
  });
  it("distinguishes a real empty list from an unreadable or incomplete inventory", async () => {
    expect(await observer(reply({ data: [] })).observeModels()).toEqual([
      { type: "models_observed", modelPresent: false, pricingFree: null, at },
    ]);
    for (const body of [
      {},
      null,
      { data: "invalid" },
      { data: [{}] },
      { data: [], has_more: true },
    ]) {
      expect(await observer(reply(body)).observeModels()).toEqual([
        { type: "observation_unavailable", at },
      ]);
    }
  });
  it("returns masked usage copy including nested fields, keys and matching actual key", async () => {
    const token = "TEST".repeat(12);
    const get = reply({
      quota_exhausted: true,
      window: "weekly",
      prompt_tokens: 12,
      nested: [
        {
          Authorization: "private-short",
          api_key: "other-short",
          secret_key: "secret-value",
          note: "Bearer hi.there",
          label: `copied-${dummy}`,
          sk: "sk-test-dummy",
        },
      ],
      [token]: token,
      [dummy]: "normal",
    });
    const res = await observer(get).observeUsage();
    expect(res.events).toEqual([
      { type: "usage_observed", quotaExhausted: true, window: "weekly", at },
    ]);
    expect(res.usageRawMasked).toMatchObject({ prompt_tokens: 12 });
    const s = JSON.stringify(res);
    for (const value of [
      "hi.there",
      dummy,
      token,
      "private-short",
      "other-short",
      "secret-value",
      "sk-test-dummy",
    ])
      expect(s).not.toContain(value);
    expect(String(get.mock.calls[0]?.[0])).toBe(`${base}usage`);
  });
  it("unknown usage shape yields no event, preserves safely masked object only", async () => {
    expect(await observer(reply({ x: 1 })).observeUsage()).toEqual({
      events: [],
      usageRawMasked: { x: 1 },
    });
    expect(await observer(reply([])).observeUsage()).toEqual({ events: [], usageRawMasked: null });
    expect((await observer(reply({ quota_exhausted: false })).observeUsage()).events).toEqual([
      { type: "usage_observed", quotaExhausted: false, at },
    ]);
  });
  it("missing/unreadable key never sends a request, leaks no error", async () => {
    const get = reply({});
    for (const key of [
      async () => null,
      async () => "",
      async () => {
        throw new Error(dummy);
      },
    ]) {
      const o = observer(get, key);
      expect(await o.observeModels()).toEqual([{ type: "key_load_failed", at }]);
      expect(await o.observeUsage()).toEqual({
        events: [{ type: "key_load_failed", at }],
        usageRawMasked: null,
      });
    }
    expect(get).not.toHaveBeenCalled();
  });
  it("bad HTTP, invalid JSON and connection failures never leak response/exception or retry", async () => {
    for (const get of [
      reply({ message: dummy }, 403),
      vi.fn<typeof fetch>(async () => new Response("{")),
      vi.fn<typeof fetch>(async () => {
        throw new Error(dummy);
      }),
    ]) {
      const o = observer(get);
      expect(await o.observeModels()).toEqual([{ type: "observation_unavailable", at }]);
      expect(await o.observeUsage()).toEqual({
        events: [{ type: "observation_unavailable", at }],
        usageRawMasked: null,
      });
      expect(get).toHaveBeenCalledTimes(2);
    }
  });
  it("aborts an in-flight request at the injected deadline", async () => {
    vi.useFakeTimers();
    const get = vi.fn<typeof fetch>(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("fixture timeout")), {
            once: true,
          });
        }),
    );
    const pending = observer(get, async () => dummy, 10).observeUsage();
    await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toEqual({
      events: [{ type: "observation_unavailable", at }],
      usageRawMasked: null,
    });
    expect(get).toHaveBeenCalledTimes(1);
  });
});
