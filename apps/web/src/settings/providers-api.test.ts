import { describe, expect, it, vi } from "vitest";
import {
  compareUpdatedAt,
  fetchProvidersList,
  parseConnectionCheckResponse,
  parseEnableProviderResponse,
  parseProvidersListResponse,
  postConnectionCheck,
  postEnableProvider,
} from "./providers-api";
import type { ConnectionCheckFailureReason } from "./types";

function makeRawModel(overrides: Record<string, unknown> = {}) {
  return {
    model_slug: "claude-sonnet-4",
    display_name: "Claude Sonnet 4",
    allowed_efforts_json: ["low", "medium", "high"],
    is_default: 1,
    is_enabled: 1,
    sort_order: 1,
    ...overrides,
  };
}

function makeRawProvider(overrides: Record<string, unknown> = {}) {
  return {
    id: "prov-claude",
    provider_key: "claude-code",
    display_name: "Claude Code",
    adapter_type: "claude_code_cli",
    is_enabled: 1,
    supports_model_selection: 1,
    supports_effort_selection: 1,
    supports_custom_prompt: 1,
    supports_usage_reporting: 1,
    supports_server_session: 1,
    supports_file_injection: 1,
    supports_streaming: 1,
    observed_model_only: 0,
    capabilities_meta_json: {
      history_reconstruction_limit: { max: 120000, unit: "utf8_bytes" },
    },
    updated_at: "2026-12-14T10:00:00Z",
    member_count: 3,
    models: [makeRawModel()],
    jobs: { queued: 1, running: 0 },
    ...overrides,
  };
}

describe("parseProvidersListResponse", () => {
  it("parses valid provider lists including nullable optional fields", () => {
    const parsed = parseProvidersListResponse({
      providers: [
        makeRawProvider(),
        makeRawProvider({
          id: "prov-muse",
          provider_key: "muse-cli",
          is_enabled: 0,
          observed_model_only: 1,
          capabilities_meta_json: undefined,
          models: [
            makeRawModel({
              model_slug: "m-null",
              allowed_efforts_json: null,
              is_default: 0,
              is_enabled: 0,
            }),
            makeRawModel({
              model_slug: "m-undef",
              allowed_efforts_json: undefined,
              is_default: 0,
              is_enabled: 1,
            }),
          ],
        }),
      ],
    });

    expect(parsed).not.toBeNull();
    expect(parsed).toHaveLength(2);
    expect(parsed?.[0]?.id).toBe("prov-claude");
    expect(parsed?.[1]?.capabilities_meta_json).toBeNull();
    expect(parsed?.[1]?.models[0]?.allowed_efforts_json).toBeNull();
    expect(parsed?.[1]?.models[1]?.allowed_efforts_json).toBeNull();
  });

  it("accepts an empty providers array", () => {
    expect(parseProvidersListResponse({ providers: [] })).toEqual([]);
  });

  it("returns null when root shape or required provider fields are missing or invalid", () => {
    expect(parseProvidersListResponse(null)).toBeNull();
    expect(parseProvidersListResponse([])).toBeNull();
    expect(parseProvidersListResponse({})).toBeNull();
    expect(parseProvidersListResponse({ providers: "invalid" })).toBeNull();
    expect(parseProvidersListResponse({ providers: [null] })).toBeNull();

    const missingId = makeRawProvider();
    delete (missingId as Record<string, unknown>).id;
    expect(parseProvidersListResponse({ providers: [missingId] })).toBeNull();

    const missingUpdatedAt = makeRawProvider();
    delete (missingUpdatedAt as Record<string, unknown>).updated_at;
    expect(parseProvidersListResponse({ providers: [missingUpdatedAt] })).toBeNull();

    expect(
      parseProvidersListResponse({ providers: [makeRawProvider({ is_enabled: 2 })] }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({ providers: [makeRawProvider({ supports_streaming: true })] }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({ providers: [makeRawProvider({ member_count: -1 })] }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({
        providers: [makeRawProvider({ jobs: { queued: 0 } })],
      }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({
        providers: [makeRawProvider({ jobs: { queued: 0, running: -1 } })],
      }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({
        providers: [makeRawProvider({ models: "not-array" })],
      }),
    ).toBeNull();
  });

  it("returns null for empty or duplicate ids, empty updated_at, and non-integer counts (N-2)", () => {
    expect(parseProvidersListResponse({ providers: [makeRawProvider({ id: "" })] })).toBeNull();
    expect(
      parseProvidersListResponse({
        providers: [makeRawProvider(), makeRawProvider({ provider_key: "other" })],
      }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({ providers: [makeRawProvider({ updated_at: "" })] }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({ providers: [makeRawProvider({ member_count: 1.5 })] }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({
        providers: [makeRawProvider({ jobs: { queued: 0.5, running: 0 } })],
      }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({
        providers: [makeRawProvider({ jobs: { queued: 0, running: 2.5 } })],
      }),
    ).toBeNull();
  });

  it("returns null when a nested model entry is invalid", () => {
    expect(
      parseProvidersListResponse({
        providers: [makeRawProvider({ models: [makeRawModel({ model_slug: 123 })] })],
      }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({
        providers: [makeRawProvider({ models: [makeRawModel({ is_enabled: 2 })] })],
      }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({
        providers: [
          makeRawProvider({ models: [makeRawModel({ allowed_efforts_json: ["low", 1] })] }),
        ],
      }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({
        providers: [makeRawProvider({ models: [makeRawModel({ allowed_efforts_json: "low" })] })],
      }),
    ).toBeNull();
    expect(
      parseProvidersListResponse({
        providers: [makeRawProvider({ models: [makeRawModel({ sort_order: Number.NaN })] })],
      }),
    ).toBeNull();
  });
});

describe("parseEnableProviderResponse", () => {
  it("parses valid enabled responses", () => {
    expect(
      parseEnableProviderResponse({ is_enabled: 1, updated_at: "2026-12-14T10:05:00Z" }),
    ).toEqual({
      is_enabled: 1,
      updated_at: "2026-12-14T10:05:00Z",
    });
    expect(
      parseEnableProviderResponse({ is_enabled: 0, updated_at: "2026-12-14T10:06:00Z" }),
    ).toEqual({
      is_enabled: 0,
      updated_at: "2026-12-14T10:06:00Z",
    });
  });

  it("returns null for invalid enabled responses", () => {
    expect(parseEnableProviderResponse(null)).toBeNull();
    expect(parseEnableProviderResponse([])).toBeNull();
    expect(
      parseEnableProviderResponse({ is_enabled: true, updated_at: "2026-12-14T10:05:00Z" }),
    ).toBeNull();
    expect(
      parseEnableProviderResponse({ is_enabled: 2, updated_at: "2026-12-14T10:05:00Z" }),
    ).toBeNull();
    expect(parseEnableProviderResponse({ is_enabled: 1 })).toBeNull();
    expect(parseEnableProviderResponse({ is_enabled: 1, updated_at: 12345 })).toBeNull();
    // 空の updated_at は次回の期待値として使えないため成功応答として認めない（I-6）
    expect(parseEnableProviderResponse({ is_enabled: 1, updated_at: "" })).toBeNull();
  });
});

describe("parseConnectionCheckResponse", () => {
  it("parses ok response when reason is ok", () => {
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "ok",
        reason: "ok",
        checked_at: "2026-12-14T10:10:00Z",
      }),
    ).toEqual({
      provider_id: "prov-1",
      outcome: "ok",
      reason: "ok",
      checked_at: "2026-12-14T10:10:00Z",
    });
  });

  it("parses failed response for all allowed failure reasons", () => {
    const reasons: readonly ConnectionCheckFailureReason[] = [
      "runner_unreachable",
      "cli_not_found",
      "auth_failed",
      "timeout",
      "internal_error",
    ];
    for (const reason of reasons) {
      expect(
        parseConnectionCheckResponse({
          provider_id: "prov-1",
          outcome: "failed",
          reason,
          checked_at: "2026-12-14T10:10:00Z",
        }),
      ).toEqual({
        provider_id: "prov-1",
        outcome: "failed",
        reason,
        checked_at: "2026-12-14T10:10:00Z",
      });
    }
  });

  it("returns null when outcome/reason combination or required fields are invalid", () => {
    expect(parseConnectionCheckResponse(null)).toBeNull();
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "ok",
        reason: "timeout",
        checked_at: "2026-12-14T10:10:00Z",
      }),
    ).toBeNull();
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "failed",
        reason: "ok",
        checked_at: "2026-12-14T10:10:00Z",
      }),
    ).toBeNull();
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "failed",
        reason: "unknown_reason",
        checked_at: "2026-12-14T10:10:00Z",
      }),
    ).toBeNull();
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "pending",
        reason: "ok",
        checked_at: "2026-12-14T10:10:00Z",
      }),
    ).toBeNull();
    expect(
      parseConnectionCheckResponse({
        outcome: "ok",
        reason: "ok",
        checked_at: "2026-12-14T10:10:00Z",
      }),
    ).toBeNull();
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "ok",
        reason: "ok",
      }),
    ).toBeNull();
  });

  it("returns null for empty provider_id or unparseable checked_at (I-2)", () => {
    expect(
      parseConnectionCheckResponse({
        provider_id: "",
        outcome: "ok",
        reason: "ok",
        checked_at: "2026-12-14T10:10:00Z",
      }),
    ).toBeNull();
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "ok",
        reason: "ok",
        checked_at: "not-a-date",
      }),
    ).toBeNull();
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "failed",
        reason: "timeout",
        checked_at: "",
      }),
    ).toBeNull();
  });

  it("returns null for date-only or zone-less checked_at that cannot serve as a check time (R2-4)", () => {
    // 日付だけの値は Date.parse では解釈できてしまうが、確認時刻としては使えない。
    // worker の checked_at は toISOString()（時刻＋タイムゾーン付き）が実契約
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "ok",
        reason: "ok",
        checked_at: "2026-12-14",
      }),
    ).toBeNull();
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "ok",
        reason: "ok",
        checked_at: "2026-12-14T10:10:00",
      }),
    ).toBeNull();
    expect(
      parseConnectionCheckResponse({
        provider_id: "prov-1",
        outcome: "failed",
        reason: "internal_error",
        checked_at: "2026-12-14 10:10:00",
      }),
    ).toBeNull();
  });
});

describe("compareUpdatedAt", () => {
  it("compares versions by parsed time value, not string order (R2-1)", () => {
    expect(compareUpdatedAt("2026-12-14T10:06:00Z", "2026-12-14T10:00:00Z")).toBe("newer");
    expect(compareUpdatedAt("2026-12-14T09:55:00Z", "2026-12-14T10:00:00Z")).toBe("older");
    expect(compareUpdatedAt("2026-12-14T10:00:00Z", "2026-12-14T10:00:00Z")).toBe("equal");
    // 表記が違っても時刻値が同じなら同版として扱う
    expect(compareUpdatedAt("2026-12-14T10:00:00.000Z", "2026-12-14T10:00:00Z")).toBe("equal");
    expect(compareUpdatedAt("2026-12-14T19:00:00+09:00", "2026-12-14T10:00:00Z")).toBe("equal");
  });

  it("returns incomparable for values that are not full date-times (R2-1)", () => {
    expect(compareUpdatedAt("2026-12-14", "2026-12-14T10:00:00Z")).toBe("incomparable");
    expect(compareUpdatedAt("2026-12-14T10:06:00Z", "2026-12-14 10:00:00")).toBe("incomparable");
    expect(compareUpdatedAt("not-a-date", "2026-12-14T10:00:00Z")).toBe("incomparable");
    expect(compareUpdatedAt("", "")).toBe("incomparable");
  });
});

describe("postEnableProvider", () => {
  it("sends explicit target and expected state in JSON body and returns ok on 200", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ is_enabled: 1, updated_at: "2026-12-14T10:20:00Z" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await postEnableProvider(
      { id: "prov/a b", updated_at: "2026-12-14T10:00:00Z" },
      undefined,
      fetchMock,
    );

    expect(result).toEqual({
      kind: "ok",
      data: { is_enabled: 1, updated_at: "2026-12-14T10:20:00Z" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("/api/v1/providers/prov%2Fa%20b/enabled");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("same-origin");
    expect(JSON.parse(String(init?.body))).toEqual({
      is_enabled: 1,
      expected_is_enabled: 0,
      expected_updated_at: "2026-12-14T10:00:00Z",
    });
  });

  it("maps 409 conflict to stale", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: "stale_state" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await postEnableProvider(
      { id: "prov-1", updated_at: "2026-12-14T10:00:00Z" },
      undefined,
      fetchMock,
    );

    expect(result).toEqual({ kind: "stale" });
  });

  it("maps target-mismatched 200 bodies and non-200 2xx to unknown (I-6)", async () => {
    // 目標（is_enabled: 1）と一致しない 200 応答は成功として確定しない
    const mismatchFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ is_enabled: 0, updated_at: "2026-12-14T10:20:00Z" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(
      await postEnableProvider(
        { id: "prov-1", updated_at: "2026-12-14T10:00:00Z" },
        undefined,
        mismatchFetch,
      ),
    ).toEqual({ kind: "unknown" });

    // 更新値が空の 200 応答も成功として確定しない
    const emptyUpdatedFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ is_enabled: 1, updated_at: "" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(
      await postEnableProvider(
        { id: "prov-1", updated_at: "2026-12-14T10:00:00Z" },
        undefined,
        emptyUpdatedFetch,
      ),
    ).toEqual({ kind: "unknown" });

    // 200 以外の 2xx は、形が合っていても成功として扱わない
    const createdFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ is_enabled: 1, updated_at: "2026-12-14T10:20:00Z" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(
      await postEnableProvider(
        { id: "prov-1", updated_at: "2026-12-14T10:00:00Z" },
        undefined,
        createdFetch,
      ),
    ).toEqual({ kind: "unknown" });
  });

  it("maps 401/403 to auth and 400/404 to rejected, distinct from unknown (R2-3)", async () => {
    const provider = { id: "prov-1", updated_at: "2026-12-14T10:00:00Z" };
    const withStatus = (status: number) =>
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ error: "some_error" }), {
          status,
          headers: { "Content-Type": "application/json" },
        }),
      );

    // 認証切れ・認可拒否は、成否不明（unknown）と混同しない
    expect(await postEnableProvider(provider, undefined, withStatus(401))).toEqual({
      kind: "auth",
      status: 401,
    });
    expect(await postEnableProvider(provider, undefined, withStatus(403))).toEqual({
      kind: "auth",
      status: 403,
    });
    // 入力・対象に対する確定拒否も、成否不明と分ける
    expect(await postEnableProvider(provider, undefined, withStatus(400))).toEqual({
      kind: "rejected",
      status: 400,
    });
    expect(await postEnableProvider(provider, undefined, withStatus(404))).toEqual({
      kind: "rejected",
      status: 404,
    });
  });

  it("maps 5xx, malformed 200 body, and network errors to unknown", async () => {
    const serverErrFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Internal Server Error", { status: 500 }));
    expect(
      await postEnableProvider(
        { id: "prov-1", updated_at: "2026-12-14T10:00:00Z" },
        undefined,
        serverErrFetch,
      ),
    ).toEqual({ kind: "unknown" });

    const invalidBodyFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ is_enabled: "yes" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(
      await postEnableProvider(
        { id: "prov-1", updated_at: "2026-12-14T10:00:00Z" },
        undefined,
        invalidBodyFetch,
      ),
    ).toEqual({ kind: "unknown" });

    const networkErrFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError("Failed to fetch"));
    expect(
      await postEnableProvider(
        { id: "prov-1", updated_at: "2026-12-14T10:00:00Z" },
        undefined,
        networkErrFetch,
      ),
    ).toEqual({ kind: "unknown" });
  });
});

describe("fetchProvidersList and postConnectionCheck", () => {
  it("returns ok=false when fetchProvidersList receives non-200 or malformed JSON", async () => {
    const controller = new AbortController();
    const errFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response("err", { status: 503 }));
    expect(await fetchProvidersList(controller.signal, errFetch)).toEqual({
      ok: false,
      providers: [],
      status: 503,
    });

    const malformedFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ providers: [{ id: "incomplete" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(await fetchProvidersList(controller.signal, malformedFetch)).toEqual({
      ok: false,
      providers: [],
      status: 200,
    });

    // 200 以外の 2xx は成功として扱わない（I-6）
    const createdFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ providers: [] }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(await fetchProvidersList(controller.signal, createdFetch)).toEqual({
      ok: false,
      providers: [],
      status: 201,
    });
  });

  it("posts to connection-check endpoint and returns null on failure", async () => {
    const okFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          provider_id: "prov-1",
          outcome: "ok",
          reason: "ok",
          checked_at: "2026-12-14T10:30:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    expect(await postConnectionCheck("prov-1", undefined, okFetch)).toEqual({
      provider_id: "prov-1",
      outcome: "ok",
      reason: "ok",
      checked_at: "2026-12-14T10:30:00Z",
    });

    const errFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response("err", { status: 500 }));
    expect(await postConnectionCheck("prov-1", undefined, errFetch)).toBeNull();

    // 200 以外の 2xx は確定結果として扱わない（I-6）
    const createdFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          provider_id: "prov-1",
          outcome: "ok",
          reason: "ok",
          checked_at: "2026-12-14T10:30:00Z",
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    );
    expect(await postConnectionCheck("prov-1", undefined, createdFetch)).toBeNull();
  });
});
