import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OutboxEngine, OutboxSnapshot, PendingCountState } from "../lib/outbox";
import { createAppRouter } from "../router";
import type { ProviderItem } from "./types";

function createOutboxEngineDouble(): OutboxEngine {
  const snapshot: OutboxSnapshot = {
    snapshotSeq: 1,
    updatedAt: 0,
    storageStatus: "ready",
    lockStatus: "available",
    isLeader: true,
    readOnly: false,
    pendingAckCommitCount: 0,
    meta: {
      key: "state",
      next_enqueue_seq: 1,
      auth_paused: false,
      auth_generation: 0,
      logged_out: false,
      rate_limit_until: null,
      prolonged_failure_paused: false,
      prolonged_failure_paused_at: null,
      prolonged_failure_entry_id: null,
      schema_version: 1,
      initialized_at: 0,
    },
    entries: [],
  };

  return {
    getSnapshot: () => snapshot,
    getPendingCount: (): PendingCountState => ({ available: true, count: 0 }),
    subscribeSnapshot: () => () => {},
    subscribePendingCount: () => () => {},
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    notifyReloginSuccess: vi.fn(async () => true),
    notifyLogout: vi.fn(async () => true),
  } as unknown as OutboxEngine;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeProvider(overrides: Partial<ProviderItem> = {}): ProviderItem {
  return {
    id: "prov-a",
    provider_key: "codex-cli",
    display_name: "Codex CLI",
    adapter_type: "codex_cli",
    is_enabled: 0,
    supports_model_selection: 1,
    supports_effort_selection: 1,
    supports_custom_prompt: 1,
    supports_usage_reporting: 1,
    supports_server_session: 1,
    supports_file_injection: 1,
    supports_streaming: 1,
    observed_model_only: 0,
    capabilities_meta_json: null,
    updated_at: "2026-12-14T10:00:00Z",
    member_count: 0,
    models: [],
    jobs: { queued: 0, running: 0 },
    ...overrides,
  };
}

interface SetupApiHandlers {
  readonly getProviders?: () => Promise<Response>;
  readonly enableProvider?: (providerId: string, init?: RequestInit) => Promise<Response>;
  readonly connectionCheck?: (providerId: string) => Promise<Response>;
}

function mockSetupApis(handlers: SetupApiHandlers) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    if (url.includes("/api/v1/runner/status")) {
      return jsonResponse({
        judged_at: new Date().toISOString(),
        online_window_sec: 150,
        runners: [],
      });
    }
    if (url.includes("/api/v1/projects")) {
      return jsonResponse({ projects: [] });
    }

    const enableMatch = url.match(/\/api\/v1\/providers\/([^/]+)\/enabled/);
    if (enableMatch && handlers.enableProvider) {
      return handlers.enableProvider(decodeURIComponent(enableMatch[1] ?? ""), init);
    }

    const checkMatch = url.match(/\/api\/v1\/providers\/([^/]+)\/connection-check/);
    if (checkMatch && handlers.connectionCheck) {
      return handlers.connectionCheck(decodeURIComponent(checkMatch[1] ?? ""));
    }

    if (url.includes("/api/v1/providers")) {
      return handlers.getProviders
        ? handlers.getProviders()
        : jsonResponse({ providers: [makeProvider()] });
    }

    return new Response("Not Found", { status: 404 });
  });
}

function renderSetup() {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ["/settings/setup"] }),
    outboxEngine: createOutboxEngineDouble(),
  });
  render(<RouterProvider router={router} />);
  return { router };
}

describe("S2 SetupScreen review fixes (round 2)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // レビュアー指定の追加テスト①-A：有効 0 件からの結果不明では完了にせず、
  // 再取得で有効を確認した時のみ完了とする。POST は 1 回だけ
  it("does not complete on an unknown enable outcome from zero enabled, and completes only after a refetch confirms enabled (required test 1-A)", async () => {
    let serverProviders: ProviderItem[] = [makeProvider({ id: "prov-a", is_enabled: 0 })];
    const enableSpy = vi.fn(async () => jsonResponse({ error: "internal" }, 500));
    const listSpy = vi.fn(async () => jsonResponse({ providers: serverProviders }));

    mockSetupApis({ getProviders: listSpy, enableProvider: enableSpy });
    renderSetup();

    const row = () => screen.getByTestId("setup-provider-row-prov-a");
    fireEvent.click(await screen.findByTestId("setup-enable-button-prov-a"));

    await waitFor(() => {
      expect(within(row()).getByRole("alert")).toHaveTextContent(
        "変更が反映されたか確認できません。最新の状態を確認してください",
      );
    });
    // 結果不明の時点では完了にしない
    expect(screen.queryByTestId("setup-complete-banner")).not.toBeInTheDocument();
    expect(enableSpy).toHaveBeenCalledTimes(1);

    // サーバー側では有効化されていた。再取得で有効を確認した時のみ完了になる
    serverProviders = [
      makeProvider({ id: "prov-a", is_enabled: 1, updated_at: "2026-12-14T10:06:00Z" }),
    ];
    fireEvent.click(within(row()).getByRole("button", { name: "最新状態を確認する" }));

    const banner = await screen.findByTestId("setup-complete-banner");
    expect(banner).toHaveTextContent("有効な接続があります。セットアップは完了です");
    // 再取得は POST を再送しない
    expect(enableSpy).toHaveBeenCalledTimes(1);
  });

  // レビュアー指定の追加テスト①-B：409 で他操作の結果が返っても自操作成功と取り違えない。
  // 完了は一覧の状態から示し、POST は 1 回だけ
  it("does not mistake a 409 (another operation's result) for its own success (required test 1-B)", async () => {
    let serverProviders: ProviderItem[] = [makeProvider({ id: "prov-a", is_enabled: 0 })];
    const enableSpy = vi.fn(async () => {
      // 他の操作で既に有効化された状態を模擬
      serverProviders = [
        makeProvider({ id: "prov-a", is_enabled: 1, updated_at: "2026-12-14T10:05:00Z" }),
      ];
      return jsonResponse({ error: "stale_state", current: serverProviders[0] }, 409);
    });
    const listSpy = vi.fn(async () => jsonResponse({ providers: serverProviders }));

    mockSetupApis({ getProviders: listSpy, enableProvider: enableSpy });
    renderSetup();

    const row = () => screen.getByTestId("setup-provider-row-prov-a");
    fireEvent.click(await screen.findByTestId("setup-enable-button-prov-a"));

    // 409 の案内（自操作は成功していない）が出る
    await waitFor(() => {
      expect(within(row()).getByRole("alert")).toHaveTextContent(
        "別の操作で状態が変更されました。最新の内容を確認してください",
      );
    });
    // 完了は「自分の保存成功」ではなく「有効な接続がある」という状態で示される
    const banner = await screen.findByTestId("setup-complete-banner");
    expect(banner).toHaveTextContent("有効な接続があります。セットアップは完了です");
    expect(banner).not.toHaveTextContent("接続を有効にしました");
    // POST の自動再送はない
    expect(enableSpy).toHaveBeenCalledTimes(1);
  });

  // レビュアー指定の追加テスト②：更新失敗バナーの共通表形式シナリオ（S3 と同じフェーズ表）
  it("preserves list, check results, and last-fetched time across failed reloads, then updates on success (refresh-failure table, S2)", async () => {
    let mode: "ok" | "fail" = "ok";
    let currentProviders: ProviderItem[] = [makeProvider({ id: "prov-a", is_enabled: 0 })];
    const listSpy = vi.fn(async () => {
      if (mode === "fail") {
        return jsonResponse({ error: "internal" }, 500);
      }
      return jsonResponse({ providers: currentProviders });
    });
    mockSetupApis({
      getProviders: listSpy,
      connectionCheck: async () =>
        jsonResponse({
          provider_id: "prov-a",
          outcome: "ok",
          reason: "ok",
          checked_at: "2026-12-14T10:15:00Z",
        }),
    });
    renderSetup();

    await screen.findByTestId("setup-provider-row-prov-a");
    fireEvent.click(screen.getByTestId("setup-check-button-prov-a"));
    await waitFor(() => {
      expect(screen.getByTestId("setup-connection-check-prov-a")).toHaveTextContent("接続確認済み");
    });

    const bannerTime = () =>
      screen.getByTestId("setup-refresh-error").querySelector("time")?.getAttribute("dateTime");

    // フェーズ1：再読込失敗 → 一覧・確認結果を保持し、警告に最終成功時刻が出る。
    // 初回失敗表示には戻らない
    mode = "fail";
    fireEvent.click(screen.getByRole("button", { name: "一覧を再読み込み" }));
    const banner = await screen.findByTestId("setup-refresh-error");
    expect(screen.getByTestId("setup-provider-row-prov-a")).toBeInTheDocument();
    expect(screen.getByTestId("setup-connection-check-prov-a")).toHaveTextContent("接続確認済み");
    expect(screen.queryByTestId("setup-initial-error")).not.toBeInTheDocument();
    const firstFetchedAt = bannerTime();
    expect(firstFetchedAt).toBeTruthy();

    // フェーズ2：再び失敗 → 最終成功時刻は保持されたまま
    fireEvent.click(within(banner).getByRole("button", { name: "再取得" }));
    await waitFor(() => {
      expect(within(banner).getByRole("button", { name: "再取得" })).toBeEnabled();
    });
    expect(bannerTime()).toBe(firstFetchedAt);
    expect(screen.getByTestId("setup-connection-check-prov-a")).toHaveTextContent("接続確認済み");

    // フェーズ3：再取得成功 → 警告が解除され、一覧が更新される
    mode = "ok";
    currentProviders = [
      makeProvider({ id: "prov-a", is_enabled: 0 }),
      makeProvider({ id: "prov-b", is_enabled: 1 }),
    ];
    fireEvent.click(within(banner).getByRole("button", { name: "再取得" }));
    await waitFor(() => {
      expect(screen.queryByTestId("setup-refresh-error")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("setup-provider-row-prov-b")).toBeInTheDocument();

    // フェーズ4：成功後に失敗 → 最終成功時刻はフェーズ3 の取得時刻に更新されている
    mode = "fail";
    fireEvent.click(screen.getByRole("button", { name: "一覧を再読み込み" }));
    await screen.findByTestId("setup-refresh-error");
    expect(bannerTime()).not.toBe(firstFetchedAt);
  });
});
