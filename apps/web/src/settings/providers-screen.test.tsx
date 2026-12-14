import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OutboxEngine, OutboxSnapshot, PendingCountState } from "../lib/outbox";
import { createAppRouter } from "../router";
import type { ProviderItem } from "./types";

interface OutboxEngineDouble {
  readonly engine: OutboxEngine;
  readonly notifyLogout: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
}

function createOutboxEngineDouble(
  pendingState: PendingCountState = { available: true, count: 0 },
): OutboxEngineDouble {
  const notifyLogout = vi.fn<() => Promise<boolean>>(async () => true);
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

  const engine = {
    getSnapshot: () => snapshot,
    getPendingCount: () => pendingState,
    subscribeSnapshot: () => () => {},
    subscribePendingCount: () => () => {},
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    notifyReloginSuccess: vi.fn(async () => true),
    notifyLogout,
  } as unknown as OutboxEngine;

  return { engine, notifyLogout };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeProvider(overrides: Partial<ProviderItem> = {}): ProviderItem {
  return {
    id: "prov-codex",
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
    capabilities_meta_json: {
      history_reconstruction_limit: { max: 120000, unit: "utf8_bytes" },
    },
    updated_at: "2026-12-14T10:00:00Z",
    member_count: 1,
    models: [
      {
        model_slug: "gpt-5",
        display_name: "GPT-5",
        allowed_efforts_json: ["low", "medium", "high"],
        is_default: 1,
        is_enabled: 1,
        sort_order: 1,
      },
    ],
    jobs: { queued: 0, running: 0 },
    ...overrides,
  };
}

interface SettingsApiHandlers {
  readonly getProviders?: () => Promise<Response>;
  readonly enableProvider?: (providerId: string, init?: RequestInit) => Promise<Response>;
  readonly connectionCheck?: (providerId: string) => Promise<Response>;
  readonly signOut?: () => Promise<Response>;
}

function mockSettingsApis(handlers: SettingsApiHandlers) {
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
    if (url.includes("/api/auth/sign-out")) {
      return handlers.signOut ? handlers.signOut() : jsonResponse({ success: true });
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

function renderSettings(pendingState?: PendingCountState) {
  const outboxDouble = createOutboxEngineDouble(pendingState);
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ["/settings"] }),
    outboxEngine: outboxDouble.engine,
  });
  render(<RouterProvider router={router} />);
  return { router, outboxDouble };
}

describe("S3 ProvidersScreen key branches", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows stale-state alert and refetches the latest providers list on 409 without retrying POST", async () => {
    let providerState: ProviderItem = makeProvider({
      id: "prov-1",
      is_enabled: 0,
      updated_at: "2026-12-14T10:00:00Z",
    });
    const enableSpy = vi.fn(async () => {
      // 他操作で既に有効化済みになった状況を模擬
      providerState = makeProvider({
        id: "prov-1",
        is_enabled: 1,
        updated_at: "2026-12-14T10:05:00Z",
      });
      return jsonResponse({ error: "stale_state" }, 409);
    });
    const listSpy = vi.fn(async () => jsonResponse({ providers: [providerState] }));

    mockSettingsApis({
      getProviders: listSpy,
      enableProvider: enableSpy,
    });

    renderSettings();

    const enableBtn = await screen.findByTestId("provider-enable-button-prov-1");
    const listCallsBeforeEnable = listSpy.mock.calls.length;

    fireEvent.click(enableBtn);

    const row = screen.getByTestId("provider-row-prov-1");
    await waitFor(() => {
      expect(within(row).getByRole("alert")).toHaveTextContent(
        "別の操作で状態が変更されました。最新の内容を確認してください",
      );
    });
    // 再取得により最新状態（有効・無効にするリンク）へ更新され、POST は自動再送されない
    await waitFor(() => {
      expect(screen.getByTestId("provider-disable-link-prov-1")).toBeInTheDocument();
    });
    expect(listSpy.mock.calls.length).toBeGreaterThan(listCallsBeforeEnable);
    expect(enableSpy).toHaveBeenCalledTimes(1);
  });

  it("shows unknown-outcome feedback on 5xx enable failure and clears it after refresh", async () => {
    let providerState: ProviderItem = makeProvider({ id: "prov-1", is_enabled: 0 });
    const enableSpy = vi.fn(async () => jsonResponse({ error: "internal" }, 500));
    const listSpy = vi.fn(async () => jsonResponse({ providers: [providerState] }));

    mockSettingsApis({
      getProviders: listSpy,
      enableProvider: enableSpy,
    });

    renderSettings();

    fireEvent.click(await screen.findByTestId("provider-enable-button-prov-1"));

    const row = screen.getByTestId("provider-row-prov-1");
    await waitFor(() => {
      expect(within(row).getByRole("alert")).toHaveTextContent(
        "変更が反映されたか確認できません。最新の状態を確認してください",
      );
    });

    // 実際にはサーバー側で有効になっていたケースを再取得で解消
    providerState = makeProvider({
      id: "prov-1",
      is_enabled: 1,
      updated_at: "2026-12-14T10:06:00Z",
    });
    fireEvent.click(within(row).getByRole("button", { name: "最新状態を確認する" }));

    await waitFor(() => {
      expect(within(row).queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("provider-disable-link-prov-1")).toBeInTheDocument();
  });

  it("keeps connection check results separated from operational status and preserves them across list reload", async () => {
    let providers: ProviderItem[] = [
      makeProvider({ id: "prov-ok", display_name: "Provider OK", is_enabled: 1 }),
      makeProvider({ id: "prov-fail", display_name: "Provider Fail", is_enabled: 0 }),
    ];

    mockSettingsApis({
      getProviders: async () => jsonResponse({ providers }),
      connectionCheck: async (providerId) => {
        if (providerId === "prov-ok") {
          return jsonResponse({
            provider_id: "prov-ok",
            outcome: "ok",
            reason: "ok",
            checked_at: "2026-12-14T10:15:00Z",
          });
        }
        return jsonResponse({
          provider_id: "prov-fail",
          outcome: "failed",
          reason: "runner_unreachable",
          checked_at: "2026-12-14T10:16:00Z",
        });
      },
      enableProvider: async (providerId) => {
        providers = providers.map((p) =>
          p.id === providerId ? { ...p, is_enabled: 1, updated_at: "2026-12-14T10:17:00Z" } : p,
        );
        return jsonResponse({ is_enabled: 1, updated_at: "2026-12-14T10:17:00Z" });
      },
    });

    renderSettings();

    const okCheck = await screen.findByTestId("provider-connection-check-prov-ok");
    const failCheck = screen.getByTestId("provider-connection-check-prov-fail");
    expect(okCheck).toHaveTextContent("接続確認：未確認");
    expect(failCheck).toHaveTextContent("接続確認：未確認");

    // それぞれ接続確認を実行
    fireEvent.click(screen.getByTestId("provider-check-button-prov-ok"));
    fireEvent.click(screen.getByTestId("provider-check-button-prov-fail"));

    await waitFor(() => {
      expect(okCheck).toHaveTextContent("接続確認：接続確認済み");
      expect(failCheck).toHaveTextContent("実行環境に接続できませんでした");
    });

    // 接続確認が失敗していても有効化できる（運用状態とは分離）
    fireEvent.click(screen.getByTestId("provider-enable-button-prov-fail"));
    await waitFor(() => {
      expect(screen.getByTestId("provider-disable-link-prov-fail")).toBeInTheDocument();
    });

    // 一覧再取得後も接続確認結果が保持される
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    await waitFor(() => {
      expect(screen.getByTestId("providers-reload-button")).toHaveTextContent("一覧を再読み込み");
    });
    expect(screen.getByTestId("provider-connection-check-prov-ok")).toHaveTextContent(
      "接続確認：接続確認済み",
    );
    expect(screen.getByTestId("provider-connection-check-prov-fail")).toHaveTextContent(
      "実行環境に接続できませんでした",
    );
  });
});

describe("Settings LogoutSection", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("warns about pending outbox count, calls sign-out and notifyLogout, and navigates to /login", async () => {
    const signOutSpy = vi.fn(async () => jsonResponse({ success: true }));
    mockSettingsApis({ signOut: signOutSpy });

    const { router, outboxDouble } = renderSettings({ available: true, count: 2 });

    fireEvent.click(await screen.findByTestId("logout-trigger-button"));

    const dialog = screen.getByTestId("logout-confirm-dialog");
    expect(within(dialog).getByTestId("logout-pending-warning")).toHaveTextContent(
      "未達のメッセージが 2 件あります。ログアウトすると未達メッセージの再送が停止します",
    );

    fireEvent.click(within(dialog).getByTestId("logout-confirm-button"));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/login");
    });
    expect(signOutSpy).toHaveBeenCalledTimes(1);
    expect(outboxDouble.notifyLogout).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("screen-s1")).toBeInTheDocument();
  });

  it("omits pending warning when pending count is 0 or unavailable and allows cancel/confirm", async () => {
    mockSettingsApis({});
    renderSettings({ available: false, reason: "read_error" });

    fireEvent.click(await screen.findByTestId("logout-trigger-button"));
    const dialog = screen.getByTestId("logout-confirm-dialog");
    expect(within(dialog).queryByTestId("logout-pending-warning")).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "キャンセル" }));
    expect(screen.queryByTestId("logout-confirm-dialog")).not.toBeInTheDocument();
  });

  it("stays in dialog and does not call notifyLogout when sign-out fails", async () => {
    mockSettingsApis({
      signOut: async () => jsonResponse({ error: "server_error" }, 500),
    });

    const { router, outboxDouble } = renderSettings({ available: true, count: 0 });

    fireEvent.click(await screen.findByTestId("logout-trigger-button"));
    fireEvent.click(screen.getByTestId("logout-confirm-button"));

    await waitFor(() => {
      expect(screen.getByTestId("logout-error")).toHaveTextContent(
        "ログアウトに失敗しました。時間をおいて再度お試しください",
      );
    });
    expect(router.state.location.pathname).toBe("/settings");
    expect(outboxDouble.notifyLogout).not.toHaveBeenCalled();
  });
});
