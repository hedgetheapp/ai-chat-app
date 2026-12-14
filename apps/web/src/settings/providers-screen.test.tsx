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

describe("S3 ProvidersScreen review fixes (round 2)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("does not roll back an applied enable when a stale list response arrives late (I-1)", async () => {
    const staleProviders = [
      makeProvider({ id: "prov-1", is_enabled: 0, updated_at: "2026-12-14T10:00:00Z" }),
    ];
    // 初回表示が落ち着いた後の GET はすべて保留し、テスト側で解決する
    let deferLists = false;
    const listResolvers: Array<(response: Response) => void> = [];
    const enableResolvers: Array<(response: Response) => void> = [];
    const listSpy = vi.fn(() => {
      if (!deferLists) {
        return Promise.resolve(jsonResponse({ providers: staleProviders }));
      }
      return new Promise<Response>((resolve) => {
        listResolvers.push(resolve);
      });
    });
    const enableSpy = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          enableResolvers.push(resolve);
        }),
    );

    mockSettingsApis({ getProviders: listSpy, enableProvider: enableSpy });
    renderSettings();

    fireEvent.click(await screen.findByTestId("provider-enable-button-prov-1"));
    await waitFor(() => {
      expect(enableSpy).toHaveBeenCalledTimes(1);
    });
    const listCallsBeforeReload = listSpy.mock.calls.length;
    deferLists = true;

    // 保存の完了前に再読み込みを押しても、一覧取得は直列化され POST 完了まで発行されない
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    expect(listSpy).toHaveBeenCalledTimes(listCallsBeforeReload);

    enableResolvers[0]?.(jsonResponse({ is_enabled: 1, updated_at: "2026-12-14T10:05:00Z" }));
    await waitFor(() => {
      expect(screen.getByTestId("provider-disable-link-prov-1")).toBeInTheDocument();
    });

    // POST 完了後に一覧取得が発行される。古い一覧（無効・古い updated_at）が
    // 遅れて届いても、保存済み状態を巻き戻さない
    await waitFor(() => {
      expect(listResolvers).toHaveLength(1);
    });
    listResolvers[0]?.(jsonResponse({ providers: staleProviders }));
    await waitFor(() => {
      expect(screen.getByTestId("providers-reload-button")).toHaveTextContent("一覧を再読み込み");
    });
    expect(screen.getByTestId("provider-disable-link-prov-1")).toBeInTheDocument();
    expect(screen.queryByTestId("provider-enable-button-prov-1")).not.toBeInTheDocument();
    expect(enableSpy).toHaveBeenCalledTimes(1);
  });

  it("queues a new save behind an in-flight refresh and sends it with the latest expected state (I-1)", async () => {
    // 初回表示が落ち着いた後の GET はすべて保留し、テスト側で解決する
    let deferLists = false;
    const listResolvers: Array<(response: Response) => void> = [];
    const enableBodies: unknown[] = [];
    const listSpy = vi.fn(() => {
      if (!deferLists) {
        return Promise.resolve(
          jsonResponse({
            providers: [
              makeProvider({ id: "prov-1", is_enabled: 0, updated_at: "2026-12-14T10:00:00Z" }),
            ],
          }),
        );
      }
      return new Promise<Response>((resolve) => {
        listResolvers.push(resolve);
      });
    });
    const enableSpy = vi.fn(async (_providerId: string, init?: RequestInit) => {
      enableBodies.push(JSON.parse(String(init?.body)));
      if (enableBodies.length === 1) {
        return jsonResponse({ error: "internal" }, 500);
      }
      return jsonResponse({ is_enabled: 1, updated_at: "2026-12-14T10:07:00Z" });
    });

    mockSettingsApis({ getProviders: listSpy, enableProvider: enableSpy });
    renderSettings();

    const row = () => screen.getByTestId("provider-row-prov-1");

    // 1 回目の保存は結果不明になる
    fireEvent.click(await screen.findByTestId("provider-enable-button-prov-1"));
    await waitFor(() => {
      expect(within(row()).getByRole("alert")).toHaveTextContent(
        "変更が反映されたか確認できません。最新の状態を確認してください",
      );
    });

    // 「最新状態を確認する」で再取得を開始し、応答を保留する
    deferLists = true;
    fireEvent.click(within(row()).getByRole("button", { name: "最新状態を確認する" }));
    await waitFor(() => {
      expect(listResolvers).toHaveLength(1);
    });

    // 再取得の完了前に 2 回目の保存を押しても、POST はまだ発行されない（直列化）
    fireEvent.click(screen.getByTestId("provider-enable-button-prov-1"));
    expect(enableSpy).toHaveBeenCalledTimes(1);

    // 再取得で「サーバー側では有効化されていた」最新状態が届く
    listResolvers[0]?.(
      jsonResponse({
        providers: [
          makeProvider({ id: "prov-1", is_enabled: 1, updated_at: "2026-12-14T10:06:00Z" }),
        ],
      }),
    );

    // 2 回目の保存は、取得で更新された最新の期待値で送られる
    await waitFor(() => {
      expect(enableSpy).toHaveBeenCalledTimes(2);
    });
    expect(enableBodies[1]).toEqual({
      is_enabled: 1,
      expected_is_enabled: 0,
      expected_updated_at: "2026-12-14T10:06:00Z",
    });
    await waitFor(() => {
      expect(screen.getByTestId("provider-disable-link-prov-1")).toBeInTheDocument();
    });
    expect(within(row()).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not treat a connection-check response for another provider as a confirmed result (I-2)", async () => {
    mockSettingsApis({
      getProviders: async () =>
        jsonResponse({ providers: [makeProvider({ id: "prov-1", is_enabled: 1 })] }),
      connectionCheck: async () =>
        jsonResponse({
          provider_id: "prov-other",
          outcome: "ok",
          reason: "ok",
          checked_at: "2026-12-14T10:15:00Z",
        }),
    });
    renderSettings();

    fireEvent.click(await screen.findByTestId("provider-check-button-prov-1"));

    const check = screen.getByTestId("provider-connection-check-prov-1");
    await waitFor(() => {
      expect(check).toHaveTextContent("接続確認の結果を取得できませんでした");
    });
    expect(check).not.toHaveTextContent("接続確認済み");
    // 有効状態は変わらない
    expect(screen.getByTestId("provider-disable-link-prov-1")).toBeInTheDocument();
  });

  it("separates unobtainable check results from server-side failures and keeps the previous confirmed result (I-2)", async () => {
    let checkCalls = 0;
    mockSettingsApis({
      getProviders: async () =>
        jsonResponse({ providers: [makeProvider({ id: "prov-1", is_enabled: 1 })] }),
      connectionCheck: async () => {
        checkCalls += 1;
        if (checkCalls === 1) {
          return jsonResponse({
            provider_id: "prov-1",
            outcome: "ok",
            reason: "ok",
            checked_at: "2026-12-14T10:15:00Z",
          });
        }
        return jsonResponse({ error: "internal" }, 500);
      },
    });
    renderSettings();

    const check = await screen.findByTestId("provider-connection-check-prov-1");
    fireEvent.click(screen.getByTestId("provider-check-button-prov-1"));
    await waitFor(() => {
      expect(check).toHaveTextContent("接続確認：接続確認済み");
    });

    // 2 回目は応答を取得できない → 確認失敗とは表示せず、前回の確定結果を「前回」と明示する
    fireEvent.click(screen.getByTestId("provider-check-button-prov-1"));
    await waitFor(() => {
      expect(check).toHaveTextContent("接続確認の結果を取得できませんでした");
    });
    expect(check).toHaveTextContent("前回：接続確認済み");
    expect(check).not.toHaveTextContent("確認失敗");
  });

  it("shows job running/queued counts separately from operational status (I-3)", async () => {
    mockSettingsApis({
      getProviders: async () =>
        jsonResponse({
          providers: [
            makeProvider({ id: "prov-run", is_enabled: 1, jobs: { queued: 3, running: 2 } }),
            makeProvider({ id: "prov-wait", is_enabled: 0, jobs: { queued: 1, running: 0 } }),
            makeProvider({ id: "prov-zero", is_enabled: 0, jobs: { queued: 0, running: 0 } }),
          ],
        }),
    });
    renderSettings();

    await screen.findByTestId("provider-row-prov-run");
    expect(screen.getByTestId("provider-jobs-prov-run")).toHaveTextContent(
      "ジョブ実行状況（取得時点）：実行中 2 件／待機中 3 件",
    );
    expect(screen.getByTestId("provider-jobs-prov-wait")).toHaveTextContent(
      "ジョブ実行状況（取得時点）：実行中 0 件／待機中 1 件",
    );
    expect(screen.getByTestId("provider-jobs-prov-zero")).toHaveTextContent(
      "ジョブ実行状況（取得時点）：実行中 0 件／待機中 0 件",
    );
    // 実行状況の表示は運用状態に影響しない（有効な行は無効化リンク、無効な行は有効化ボタン）
    expect(screen.getByTestId("provider-disable-link-prov-run")).toBeInTheDocument();
    expect(screen.getByTestId("provider-enable-button-prov-zero")).toBeInTheDocument();
  });

  // 更新失敗バナーの共通表形式シナリオ（S2 と同じフェーズ表。setup-screen.test.tsx と対）
  it("preserves list, check results, and last-fetched time across failed reloads, then updates on success (refresh-failure table, S3)", async () => {
    let mode: "ok" | "fail" = "ok";
    let currentProviders: ProviderItem[] = [makeProvider({ id: "prov-a", is_enabled: 0 })];
    const listSpy = vi.fn(async () => {
      if (mode === "fail") {
        return jsonResponse({ error: "internal" }, 500);
      }
      return jsonResponse({ providers: currentProviders });
    });
    mockSettingsApis({
      getProviders: listSpy,
      connectionCheck: async () =>
        jsonResponse({
          provider_id: "prov-a",
          outcome: "ok",
          reason: "ok",
          checked_at: "2026-12-14T10:15:00Z",
        }),
    });
    renderSettings();

    await screen.findByTestId("provider-row-prov-a");
    fireEvent.click(screen.getByTestId("provider-check-button-prov-a"));
    await waitFor(() => {
      expect(screen.getByTestId("provider-connection-check-prov-a")).toHaveTextContent(
        "接続確認済み",
      );
    });

    const headerTime = () =>
      screen.getByTestId("providers-last-fetched").querySelector("time")?.getAttribute("dateTime");
    const firstFetchedAt = headerTime();
    expect(firstFetchedAt).toBeTruthy();

    // フェーズ1：再読込失敗 → 一覧・確認結果・最終成功時刻を保持し、初回失敗表示には戻らない
    mode = "fail";
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    const banner = await screen.findByTestId("providers-refresh-error");
    expect(screen.getByTestId("provider-row-prov-a")).toBeInTheDocument();
    expect(screen.getByTestId("provider-connection-check-prov-a")).toHaveTextContent(
      "接続確認済み",
    );
    expect(headerTime()).toBe(firstFetchedAt);
    expect(banner.querySelector("time")?.getAttribute("dateTime")).toBe(firstFetchedAt);
    expect(screen.queryByTestId("providers-initial-error")).not.toBeInTheDocument();

    // フェーズ2：再び失敗 → 時刻は保持されたまま
    fireEvent.click(within(banner).getByRole("button", { name: "再取得" }));
    await waitFor(() => {
      expect(within(banner).getByRole("button", { name: "再取得" })).toBeEnabled();
    });
    expect(headerTime()).toBe(firstFetchedAt);

    // フェーズ3：再取得成功 → 警告が解除され、一覧と時刻が更新される
    mode = "ok";
    currentProviders = [
      makeProvider({ id: "prov-a", is_enabled: 0 }),
      makeProvider({ id: "prov-b", is_enabled: 1 }),
    ];
    fireEvent.click(within(banner).getByRole("button", { name: "再取得" }));
    await waitFor(() => {
      expect(screen.queryByTestId("providers-refresh-error")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("provider-row-prov-b")).toBeInTheDocument();
    expect(headerTime()).not.toBe(firstFetchedAt);

    // フェーズ4：成功後に失敗 → 最終成功時刻はフェーズ3 の取得時刻に更新されている
    const secondFetchedAt = headerTime();
    mode = "fail";
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    const banner2 = await screen.findByTestId("providers-refresh-error");
    expect(banner2.querySelector("time")?.getAttribute("dateTime")).toBe(secondFetchedAt);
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

  it("navigates to /login even when notifyLogout rejects after a successful sign-out (C-1)", async () => {
    mockSettingsApis({
      signOut: async () => jsonResponse({ success: true }),
    });
    const { router, outboxDouble } = renderSettings({ available: true, count: 0 });
    outboxDouble.notifyLogout.mockRejectedValue(new Error("notify failed"));

    fireEvent.click(await screen.findByTestId("logout-trigger-button"));
    fireEvent.click(screen.getByTestId("logout-confirm-button"));

    // 通知の失敗をログアウトの失敗と誤表示せず、保護画面に残さない
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/login");
    });
    expect(screen.queryByTestId("logout-error")).not.toBeInTheDocument();
    expect(outboxDouble.notifyLogout).toHaveBeenCalledTimes(1);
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
