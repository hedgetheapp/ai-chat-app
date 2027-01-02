import { createMemoryHistory, RouterContextProvider, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OutboxEngine, OutboxSnapshot, PendingCountState } from "../lib/outbox";
import { createAppRouter } from "../router";
import { usePaneGroup } from "./settings-shell";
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

// 設定一覧の「稼働情報」行は狭幅（設定トップ）だけに出る（U-31 案1）。幅は matchMedia で与える。
function stubViewportWidth(px: number, motion = false) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("min-width: 960px")
      ? px >= 960
      : query === "(width < 960px) and (prefers-reduced-motion: no-preference)" &&
        px < 960 &&
        motion,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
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
  const { unmount } = render(<RouterProvider router={router} />);
  return { router, outboxDouble, unmount };
}

// ルーターのコンポーネント再利用の有無に依存せず、React が同じコミットで
// 旧シェルを外し新シェルを付ける経路を明示的に作る。
function RemountPaneFixture({ detail }: { detail: boolean }) {
  const { groupRef, exitHostRef } = usePaneGroup(detail, false);
  return (
    <div ref={groupRef}>
      <div
        data-testid="settings-category-list"
        data-settings-active={!detail}
        inert={detail}
        aria-hidden={detail || undefined}
      >
        <span id="fixture-list">一覧の旧内容</span>
      </div>
      <div
        data-testid="settings-detail"
        data-settings-active={detail}
        inert={!detail}
        aria-hidden={!detail || undefined}
      >
        <form>
          <span id="fixture-detail">詳細の旧内容</span>
          <input type="password" name="fixture-secret" defaultValue="fixture-test-secret" />
          <input type="text" name="api_key" defaultValue="fixture-visible-test-key" />
          <input type="hidden" value="fixture-hidden-test-secret" readOnly />
        </form>
      </div>
      <div ref={exitHostRef} inert aria-hidden="true" className="pointer-events-none contents" />
    </div>
  );
}

describe("M-01 settings shell remount", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("captures the list on router navigation to providers", { timeout: 30_000 }, async () => {
    await import("./providers-screen");
    stubViewportWidth(390, true);
    mockSettingsApis({});
    renderSettings();
    const list = await screen.findByTestId("settings-category-list", {}, { timeout: 5000 });
    fireEvent.click(within(list).getByRole("link", { name: "AI接続" }));
    await waitFor(() => expect(list).not.toBeInTheDocument());
    expect(document.querySelector("[data-settings-exit]")).toHaveTextContent("AI接続");
  });

  it.each([false, true])("fades across separate commits (detail=%s)", async (detail) => {
    stubViewportWidth(390, true);
    vi.useFakeTimers();
    const to = detail ? "/settings/providers" : "/settings";
    const router = createAppRouter({ history: createMemoryHistory({ initialEntries: [to] }) });
    const starts: HTMLElement[] = [];
    const rect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.style.opacity === "0") starts.push(this);
      return rect.call(this);
    });
    const { container, rerender } = render(<RemountPaneFixture detail={!detail} />, {
      wrapper: ({ children }) => (
        <RouterContextProvider router={router}>{children}</RouterContextProvider>
      ),
    });
    rerender(<></>);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(32);
    rerender(<RemountPaneFixture detail={detail} />);
    const ghost = container.querySelector<HTMLElement>("[data-settings-exit]");
    expect(ghost).toHaveTextContent(detail ? "一覧の旧内容" : "詳細の旧内容");
    expect(ghost?.style.transitionDuration).toBe(detail ? "180ms" : "140ms");
    expect(starts).toContain(container.querySelector('[data-settings-active="true"]'));

    rerender(<></>);
    vi.advanceTimersByTime(500);
    rerender(<RemountPaneFixture detail={!detail} />);
    expect(container.querySelector("[data-settings-exit]")).toBeNull();
  });

  it.each([false, true])(
    "keeps only the old visual pane until the exit ends (detail=%s)",
    (detail) => {
      stubViewportWidth(390, true);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      // Animation APIのない環境の実タイマー経路を決定的に検証する。
      const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "getAnimations");
      Object.defineProperty(HTMLElement.prototype, "getAnimations", {
        configurable: true,
        value: undefined,
      });
      const originalRect = HTMLElement.prototype.getBoundingClientRect;
      const startingOpacity: string[] = [];
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this.hasAttribute("data-settings-exit") || this.dataset.settingsActive === "true") {
          startingOpacity.push(this.style.opacity);
        }
        return originalRect.call(this);
      });
      try {
        const { container, rerender } = render(<RemountPaneFixture key="old" detail={detail} />);
        expect(container.querySelector("[data-settings-exit]")).toBeNull();
        const oldActive = container.querySelector('[data-settings-active="true"]');
        rerender(<RemountPaneFixture key="new" detail={!detail} />);
        const ghost = container.querySelector<HTMLElement>("[data-settings-exit]");
        if (!ghost) throw new Error("prior pane is not retained");
        expect(oldActive).not.toBeInTheDocument();
        expect(ghost).toHaveAttribute("aria-hidden", "true");
        expect(ghost).toHaveAttribute("inert");
        expect(ghost.style.pointerEvents).toBe("none");
        expect(ghost).toHaveTextContent(detail ? "詳細の旧内容" : "一覧の旧内容");
        expect(ghost).not.toHaveTextContent(detail ? "一覧の旧内容" : "詳細の旧内容");
        expect(ghost.querySelector("[id], [data-testid], [name], form")).toBeNull();
        if (detail) {
          const fields = ghost.querySelectorAll("input");
          expect(fields).toHaveLength(2);
          for (const field of fields) expect(field).toHaveValue("••••••••");
          expect(ghost.innerHTML).not.toContain("fixture-test-secret");
          expect(ghost.innerHTML).not.toContain("fixture-visible-test-key");
          expect(ghost.innerHTML).not.toContain("fixture-hidden-test-secret");
        }
        const incoming = container.querySelector<HTMLElement>('[data-settings-active="true"]');
        expect(incoming).not.toBeNull();
        expect(incoming).not.toHaveAttribute("inert");
        expect(incoming).not.toHaveAttribute("aria-hidden");
        expect(startingOpacity).toContain("0"); // 入場の開始値が確定された
        expect(startingOpacity).toContain("1"); // 旧描画の開始値が確定された
        expect(ghost.style.opacity).toBe("0"); // 退出の目標値
        expect(incoming?.style.opacity).toBe(""); // CSSの入場目標値へ復帰
        const ms = detail ? 140 : 180;
        expect(ghost.style.transitionProperty).toBe("opacity");
        expect(ghost.style.transitionDuration).toBe(`${ms}ms`);
        act(() => {
          vi.advanceTimersByTime(ms - 1);
        });
        expect(ghost).toBeInTheDocument();
        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(ghost).not.toBeInTheDocument();
      } finally {
        if (descriptor) Object.defineProperty(HTMLElement.prototype, "getAnimations", descriptor);
        else Reflect.deleteProperty(HTMLElement.prototype, "getAnimations");
      }
    },
  );

  it.each([
    [390, false],
    [960, true],
    [1440, true],
  ] as const)(
    "does not add remount animation outside narrow normal motion (%ipx, motion=%s)",
    (px, motion) => {
      stubViewportWidth(px, motion);
      const { container, rerender } = render(<RemountPaneFixture key="old" detail={false} />);
      rerender(<RemountPaneFixture key="new" detail />);
      expect(container.querySelector("[data-settings-exit]")).toBeNull();
    },
  );

  it("does not use a remount snapshot for an in-place switch or a later return to settings", async () => {
    stubViewportWidth(390, true);
    const { container, rerender } = render(<RemountPaneFixture detail={false} />);
    rerender(<RemountPaneFixture detail />);
    expect(container.querySelector("[data-settings-exit]")).toBeNull();
    rerender(<div>設定外</div>);
    await act(async () => {
      await Promise.resolve();
    });
    rerender(<RemountPaneFixture detail={false} />);
    expect(container.querySelector("[data-settings-exit]")).toBeNull();
  });
});

describe("S3 ProvidersScreen key branches", () => {
  beforeAll(async () => {
    await import("./providers-screen");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("defaults provider details to closed and offers seven settings destinations", async () => {
    stubViewportWidth(390);
    mockSettingsApis({
      getProviders: async () => jsonResponse({ providers: [makeProvider({ id: "prov-1" })] }),
    });
    renderSettings();
    const row = await screen.findByTestId("provider-row-prov-1");
    expect(row).toHaveClass("rounded-[12px]", "border");
    expect(screen.queryByTestId("provider-details-prov-1")).not.toBeInTheDocument();
    const toggle = screen.getByTestId("provider-details-toggle-prov-1");
    expect(toggle).toHaveTextContent("詳細");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getByTestId("provider-details-prov-1")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(screen.queryByTestId("provider-details-prov-1")).not.toBeInTheDocument();
    const nav = within(screen.getByTestId("settings-tabs"));
    expect(nav.getAllByRole("link").map((link) => link.textContent?.trim())).toEqual([
      "メンバー›",
      "役割›",
      "AI接続›",
      "通知›",
      "送信箱›",
      "アカウント›",
      "稼働情報›",
    ]);
    expect(nav.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/settings/members",
      "/settings/roles",
      "/settings/providers",
      "/settings/notifications",
      "/outbox",
      "/settings/account",
      "/settings/account#account-system",
    ]);
    expect(nav.getByRole("link", { name: "送信箱" })).toHaveAttribute("href", "/outbox");
    expect(nav.getByRole("link", { name: "稼働情報" })).toHaveAttribute(
      "href",
      "/settings/account#account-system",
    );
  });

  it("offers six settings destinations on a wide viewport (no 稼働情報 row in PC nav)", async () => {
    stubViewportWidth(1440);
    mockSettingsApis({
      getProviders: async () => jsonResponse({ providers: [makeProvider({ id: "prov-1" })] }),
    });
    renderSettings();
    await screen.findByTestId("settings-tabs");
    const nav = within(screen.getByTestId("settings-tabs"));
    expect(nav.getAllByRole("link").map((link) => link.textContent?.trim())).toEqual([
      "メンバー›",
      "役割›",
      "AI接続›",
      "通知›",
      "送信箱›",
      "アカウント›",
    ]);
    expect(nav.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/settings/members",
      "/settings/roles",
      "/settings/providers",
      "/settings/notifications",
      "/outbox",
      "/settings/account",
    ]);
    expect(nav.queryByRole("link", { name: "稼働情報" })).toBeNull();
  });

  it.each([960, 1440])(
    "keeps both settings panes visible and operable on PC (%ipx)",
    async (px) => {
      stubViewportWidth(px);
      mockSettingsApis({
        getProviders: async () => jsonResponse({ providers: [makeProvider({ id: "prov-1" })] }),
      });
      renderSettings();
      await screen.findByTestId("provider-row-prov-1", undefined, { timeout: 5000 });

      function expectDesktopPanes(detailActive: boolean) {
        const list = screen.getByTestId("settings-category-list");
        const detail = screen.getByTestId("settings-detail");
        const active = detailActive ? detail : list;
        const inactive = detailActive ? list : detail;
        expect(active).toHaveClass("opacity-100", "visible");
        // CSS を計算しないDOM環境でも、PCの復元クラスを一つでも落とせば失敗する。
        expect(inactive).toHaveClass(
          "opacity-0",
          "invisible",
          "pointer-events-none",
          "min-[960px]:opacity-100",
          "min-[960px]:visible",
          "min-[960px]:pointer-events-auto",
          "min-[960px]:static",
          "min-[960px]:overflow-visible",
        );
        for (const pane of [list, detail]) {
          expect(pane).not.toHaveAttribute("aria-hidden");
          expect(pane).not.toHaveAttribute("inert");
        }
        expect(within(list).getByRole("link", { name: "AI接続" })).toBeInTheDocument();
        expect(within(detail).getByTestId("provider-row-prov-1")).toBeInTheDocument();
      }

      expectDesktopPanes(false);
      fireEvent.click(
        within(screen.getByTestId("settings-category-list")).getByRole("link", {
          name: "AI接続",
        }),
      );
      await waitFor(() => expectDesktopPanes(true));
    },
  );

  it("separates all seven category routes from /settings so narrow view shows AI接続 detail", async () => {
    stubViewportWidth(390);
    mockSettingsApis({
      getProviders: async () => jsonResponse({ providers: [makeProvider({ id: "prov-1" })] }),
    });
    renderSettings();
    await screen.findByTestId("provider-row-prov-1", undefined, { timeout: 5000 });

    const nav = within(screen.getByTestId("settings-tabs"));
    const links = nav.getAllByRole("link");
    expect(links).toHaveLength(7);
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/settings/members",
      "/settings/roles",
      "/settings/providers",
      "/settings/notifications",
      "/outbox",
      "/settings/account",
      "/settings/account#account-system",
    ]);
    expect(nav.getByRole("link", { name: "通知" })).toHaveAttribute(
      "href",
      "/settings/notifications",
    );
    for (const link of links) {
      expect(link.getAttribute("href")).not.toBe("/settings");
    }
    const aiLink = nav.getByRole("link", { name: "AI接続" });
    expect(aiLink).toHaveAttribute("href", "/settings/providers");
    expect(aiLink).toHaveAttribute("aria-current", "page");
    for (const link of links.filter((el) => el !== aiLink)) {
      expect(link).not.toHaveAttribute("aria-current");
    }
    // 狭幅では非表示側は display:none ではなく opacity/visibility + aria-hidden で隠す
    // （フェード遷移の前提）。一覧表示中は詳細側がその状態になる。
    expect(screen.getByTestId("settings-detail")).toHaveClass("opacity-0", "invisible");
    expect(screen.getByTestId("settings-detail")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByTestId("settings-detail")).toHaveAttribute("inert");
    expect(screen.getByTestId("settings-category-list")).toHaveClass("opacity-100", "visible");
    expect(screen.getByTestId("settings-category-list")).not.toHaveAttribute("aria-hidden");
    expect(screen.getByTestId("settings-category-list")).not.toHaveAttribute("inert");

    fireEvent.click(aiLink);
    await screen.findByTestId("provider-row-prov-1", undefined, { timeout: 5000 });
    await waitFor(() => {
      expect(screen.getByTestId("settings-detail")).not.toHaveClass("opacity-0");
    });
    expect(screen.getByTestId("settings-detail")).toHaveClass("opacity-100", "visible");
    expect(screen.getByTestId("settings-detail")).not.toHaveAttribute("aria-hidden");
    expect(screen.getByTestId("settings-detail")).not.toHaveAttribute("inert");
    expect(screen.getByTestId("settings-category-list")).toHaveClass("opacity-0", "invisible");
    expect(screen.getByTestId("settings-category-list")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByTestId("settings-category-list")).toHaveAttribute("inert");
    const updatedNav = within(screen.getByTestId("settings-tabs"));
    expect(updatedNav.getByRole("link", { name: "AI接続", hidden: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("shows stale-state alert and refetches the latest providers list on 409 without retrying POST", async () => {
    let providerState: ProviderItem = makeProvider({
      id: "prov-1",
      is_enabled: 0,
      updated_at: "2026-12-14T10:00:00Z",
    });
    let conflicted = false;
    const enableSpy = vi.fn(async () => {
      // 実契約の時系列（R2-5）：409 は「対象はまだ無効だが版が進んだ」場合にだけ返る
      // （既に有効な行への冪等 POST は worker が 200 で現状態を返す）。
      // 競合時点ではまだ無効で版だけが変わっている
      providerState = makeProvider({
        id: "prov-1",
        is_enabled: 0,
        updated_at: "2026-12-14T10:05:00Z",
      });
      conflicted = true;
      return jsonResponse({ error: "stale_state" }, 409);
    });
    const listSpy = vi.fn(async () =>
      // 409 後の再取得では、他の操作で有効化が完了した最新状態が返る
      jsonResponse({
        providers: [
          conflicted
            ? makeProvider({ id: "prov-1", is_enabled: 1, updated_at: "2026-12-14T10:06:00Z" })
            : providerState,
        ],
      }),
    );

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

    // 再取得で「なお無効だが版が新しい」最新状態が届く（実契約の時系列。R2-5）。
    // 既に有効な行が返るケースは、別テスト（round 3 の R2-5）で送出不要を確認する
    listResolvers[0]?.(
      jsonResponse({
        providers: [
          makeProvider({ id: "prov-1", is_enabled: 0, updated_at: "2026-12-14T10:06:00Z" }),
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

    // フェーズ2：再び失敗 → 時刻は保持されたまま。
    // 押下前から有効なボタンの有効化だけを待つのではなく、当該 GET の完了
    // （呼び出し回数の増加＋再び有効化）まで確かめてから比較する（R2-5）
    const listCallsBeforePhase2 = listSpy.mock.calls.length;
    fireEvent.click(within(banner).getByRole("button", { name: "再取得" }));
    await waitFor(() => {
      expect(listSpy.mock.calls.length).toBe(listCallsBeforePhase2 + 1);
    });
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

describe("S3 ProvidersScreen review fixes (round 3)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("does not resolve an unknown outcome with an older row version, and keeps the last-fetched time (R2-1)", async () => {
    let serverProviders: ProviderItem[] = [
      makeProvider({ id: "prov-1", is_enabled: 0, updated_at: "2026-12-14T10:00:00Z" }),
    ];
    const enableSpy = vi.fn(async () => jsonResponse({ error: "internal" }, 500));
    const listSpy = vi.fn(async () => jsonResponse({ providers: serverProviders }));
    mockSettingsApis({ getProviders: listSpy, enableProvider: enableSpy });
    renderSettings();

    const row = () => screen.getByTestId("provider-row-prov-1");
    const headerTime = () =>
      screen.getByTestId("providers-last-fetched").querySelector("time")?.getAttribute("dateTime");

    fireEvent.click(await screen.findByTestId("provider-enable-button-prov-1"));
    await waitFor(() => {
      expect(within(row()).getByRole("alert")).toHaveTextContent(
        "変更が反映されたか確認できません。最新の状態を確認してください",
      );
    });
    const firstFetchedAt = headerTime();
    expect(firstFetchedAt).toBeTruthy();

    // 手動再読込で、保存前に把握していた版より古い行しか返らない
    serverProviders = [
      makeProvider({ id: "prov-1", is_enabled: 0, updated_at: "2026-12-14T09:55:00Z" }),
    ];
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    // 取得結果の処理完了は、再取得案内バナーの出現で確かめる
    await screen.findByTestId("providers-refresh-error");
    // 古い行では新しい情報を得たことにならない：警告は消えず、最終取得時刻も進まない
    expect(within(row()).getByRole("alert")).toHaveTextContent(
      "変更が反映されたか確認できません。最新の状態を確認してください",
    );
    expect(headerTime()).toBe(firstFetchedAt);
    expect(enableSpy).toHaveBeenCalledTimes(1);

    // 採用可能な新しい版が返れば、警告は解消され、時刻も進み、案内も消える
    serverProviders = [
      makeProvider({ id: "prov-1", is_enabled: 1, updated_at: "2026-12-14T10:06:00Z" }),
    ];
    fireEvent.click(
      within(screen.getByTestId("providers-refresh-error")).getByRole("button", {
        name: "再取得",
      }),
    );
    await waitFor(() => {
      expect(within(row()).queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("provider-disable-link-prov-1")).toBeInTheDocument();
    expect(screen.queryByTestId("providers-refresh-error")).not.toBeInTheDocument();
    expect(headerTime()).not.toBe(firstFetchedAt);
    expect(enableSpy).toHaveBeenCalledTimes(1);
  });

  it("does not resolve another row's unknown outcome when a 409-triggered refetch returns its older version (R2-1)", async () => {
    let phase: "initial" | "conflicted" | "resolved" = "initial";
    const listSpy = vi.fn(async () => {
      if (phase === "initial") {
        return jsonResponse({
          providers: [
            makeProvider({ id: "prov-a", is_enabled: 0, updated_at: "2026-12-14T10:00:00Z" }),
            makeProvider({ id: "prov-b", is_enabled: 0, updated_at: "2026-12-14T10:00:00Z" }),
          ],
        });
      }
      if (phase === "conflicted") {
        // B の 409 が起こす再取得：A は古い版のまま、B は有効化済みの最新版
        return jsonResponse({
          providers: [
            makeProvider({ id: "prov-a", is_enabled: 0, updated_at: "2026-12-14T09:55:00Z" }),
            makeProvider({ id: "prov-b", is_enabled: 1, updated_at: "2026-12-14T10:05:00Z" }),
          ],
        });
      }
      return jsonResponse({
        providers: [
          makeProvider({ id: "prov-a", is_enabled: 1, updated_at: "2026-12-14T10:07:00Z" }),
          makeProvider({ id: "prov-b", is_enabled: 1, updated_at: "2026-12-14T10:05:00Z" }),
        ],
      });
    });
    const enableSpy = vi.fn(async (providerId: string) => {
      if (providerId === "prov-a") {
        return jsonResponse({ error: "internal" }, 500);
      }
      phase = "conflicted";
      return jsonResponse({ error: "stale_state" }, 409);
    });
    mockSettingsApis({ getProviders: listSpy, enableProvider: enableSpy });
    renderSettings();

    const rowA = () => screen.getByTestId("provider-row-prov-a");
    const rowB = () => screen.getByTestId("provider-row-prov-b");

    // A の保存は結果不明になる
    fireEvent.click(await screen.findByTestId("provider-enable-button-prov-a"));
    await waitFor(() => {
      expect(within(rowA()).getByRole("alert")).toHaveTextContent(
        "変更が反映されたか確認できません。最新の状態を確認してください",
      );
    });

    // B の保存は 409 になり、内部で再取得が走る
    fireEvent.click(screen.getByTestId("provider-enable-button-prov-b"));
    await waitFor(() => {
      expect(within(rowB()).getByRole("alert")).toHaveTextContent(
        "別の操作で状態が変更されました。最新の内容を確認してください",
      );
    });
    // 再取得の処理完了（B が最新状態に更新される）まで進んだ時点で判定する
    await waitFor(() => {
      expect(screen.getByTestId("provider-disable-link-prov-b")).toBeInTheDocument();
    });
    // A の古い版しか返っていないので、A の警告は消えない
    expect(within(rowA()).getByRole("alert")).toHaveTextContent(
      "変更が反映されたか確認できません。最新の状態を確認してください",
    );
    expect(enableSpy).toHaveBeenCalledTimes(2);

    // 手動再読込で A の採用可能な版が返れば解消する（POST は再送されない）
    phase = "resolved";
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    await waitFor(() => {
      expect(within(rowA()).queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("provider-disable-link-prov-a")).toBeInTheDocument();
    expect(enableSpy).toHaveBeenCalledTimes(2);
  });

  it("does not resolve an unknown outcome when the refetched row has the same version but a conflicting state (R2-1)", async () => {
    let serverProviders: ProviderItem[] = [
      makeProvider({ id: "prov-1", is_enabled: 0, updated_at: "2026-12-14T10:00:00Z" }),
    ];
    const enableSpy = vi.fn(async () => jsonResponse({ error: "internal" }, 500));
    const listSpy = vi.fn(async () => jsonResponse({ providers: serverProviders }));
    mockSettingsApis({ getProviders: listSpy, enableProvider: enableSpy });
    renderSettings();

    const row = () => screen.getByTestId("provider-row-prov-1");
    fireEvent.click(await screen.findByTestId("provider-enable-button-prov-1"));
    await waitFor(() => {
      expect(within(row()).getByRole("alert")).toHaveTextContent(
        "変更が反映されたか確認できません。最新の状態を確認してください",
      );
    });

    // 同じ版なのに状態が食い違う行は、確定材料にしない
    serverProviders = [
      makeProvider({ id: "prov-1", is_enabled: 1, updated_at: "2026-12-14T10:00:00Z" }),
    ];
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    await screen.findByTestId("providers-refresh-error");
    expect(within(row()).getByRole("alert")).toHaveTextContent(
      "変更が反映されたか確認できません。最新の状態を確認してください",
    );
    // 手元の状態（無効・有効化ボタン）も維持される
    expect(screen.getByTestId("provider-enable-button-prov-1")).toBeInTheDocument();

    // 新しい版が返れば解消する
    serverProviders = [
      makeProvider({ id: "prov-1", is_enabled: 1, updated_at: "2026-12-14T10:06:00Z" }),
    ];
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    await waitFor(() => {
      expect(within(row()).queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("provider-disable-link-prov-1")).toBeInTheDocument();
    expect(enableSpy).toHaveBeenCalledTimes(1);
  });

  it("does not resolve an unknown outcome when the refetched row version cannot be compared (R2-1)", async () => {
    let serverProviders: ProviderItem[] = [
      makeProvider({ id: "prov-1", is_enabled: 0, updated_at: "2026-12-14T10:00:00Z" }),
    ];
    const enableSpy = vi.fn(async () => jsonResponse({ error: "internal" }, 500));
    const listSpy = vi.fn(async () => jsonResponse({ providers: serverProviders }));
    mockSettingsApis({ getProviders: listSpy, enableProvider: enableSpy });
    renderSettings();

    const row = () => screen.getByTestId("provider-row-prov-1");
    fireEvent.click(await screen.findByTestId("provider-enable-button-prov-1"));
    await waitFor(() => {
      expect(within(row()).getByRole("alert")).toHaveTextContent(
        "変更が反映されたか確認できません。最新の状態を確認してください",
      );
    });

    // 版として解釈できない updated_at の行は、比較不能として確定材料にしない
    serverProviders = [
      makeProvider({ id: "prov-1", is_enabled: 1, updated_at: "2026-12-14 10:06:00" }),
    ];
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    await screen.findByTestId("providers-refresh-error");
    expect(within(row()).getByRole("alert")).toHaveTextContent(
      "変更が反映されたか確認できません。最新の状態を確認してください",
    );
    expect(screen.getByTestId("provider-enable-button-prov-1")).toBeInTheDocument();

    // 解釈できる新しい版が返れば解消する
    serverProviders = [
      makeProvider({ id: "prov-1", is_enabled: 1, updated_at: "2026-12-14T10:06:00Z" }),
    ];
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    await waitFor(() => {
      expect(within(row()).queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("provider-disable-link-prov-1")).toBeInTheDocument();
    expect(enableSpy).toHaveBeenCalledTimes(1);
  });

  it("never sends a queued enable POST after the screen is left (R2-2)", async () => {
    let deferLists = false;
    const listResolvers: Array<(response: Response) => void> = [];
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
    const enableSpy = vi.fn(async () =>
      jsonResponse({ is_enabled: 1, updated_at: "2026-12-14T10:07:00Z" }),
    );
    mockSettingsApis({ getProviders: listSpy, enableProvider: enableSpy });
    const { unmount } = renderSettings();

    await screen.findByTestId("provider-enable-button-prov-1");

    // 一覧取得を開始し、応答を保留する
    deferLists = true;
    fireEvent.click(screen.getByTestId("providers-reload-button"));
    await waitFor(() => {
      expect(listResolvers).toHaveLength(1);
    });

    // 保留中の一覧取得に続けて保存を予約する（直列化キューの後ろで待機する）
    fireEvent.click(screen.getByTestId("provider-enable-button-prov-1"));
    expect(enableSpy).not.toHaveBeenCalled();

    // 画面を離れてから先行処理を完了させる。待機していた保存は送出前に無効化される
    const listCallsBeforeUnmount = listSpy.mock.calls.length;
    unmount();
    listResolvers[0]?.(
      jsonResponse({
        providers: [
          makeProvider({ id: "prov-1", is_enabled: 0, updated_at: "2026-12-14T10:00:00Z" }),
        ],
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(enableSpy).not.toHaveBeenCalled();
    // 待機していた保存に続く処理も含め、離脱後に新たな送信は起きない
    expect(listSpy.mock.calls.length).toBe(listCallsBeforeUnmount);
  });

  it("does not send a queued save when the preceding refresh shows the provider already enabled (R2-5)", async () => {
    let deferLists = false;
    const listResolvers: Array<(response: Response) => void> = [];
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
    const enableSpy = vi.fn(async () => jsonResponse({ error: "internal" }, 500));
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
    expect(enableSpy).toHaveBeenCalledTimes(1);

    // 「最新状態を確認する」で再取得を開始し、応答を保留する
    deferLists = true;
    fireEvent.click(within(row()).getByRole("button", { name: "最新状態を確認する" }));
    await waitFor(() => {
      expect(listResolvers).toHaveLength(1);
    });

    // 再取得の完了前に 2 回目の保存を予約する
    fireEvent.click(screen.getByTestId("provider-enable-button-prov-1"));
    expect(enableSpy).toHaveBeenCalledTimes(1);

    // 再取得で「既に有効」な最新状態が届く。目標状態に到達済みなので、
    // 待機していた保存は POST を送らずに完了扱いになる
    listResolvers[0]?.(
      jsonResponse({
        providers: [
          makeProvider({ id: "prov-1", is_enabled: 1, updated_at: "2026-12-14T10:06:00Z" }),
        ],
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("provider-disable-link-prov-1")).toBeInTheDocument();
    });
    expect(within(row()).queryByRole("alert")).not.toBeInTheDocument();
    expect(enableSpy).toHaveBeenCalledTimes(1);
  });

  it("shows re-login guidance on 401 instead of the unknown-outcome message (R2-3)", async () => {
    const enableSpy = vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401));
    mockSettingsApis({
      getProviders: async () =>
        jsonResponse({
          providers: [
            makeProvider({ id: "prov-1", is_enabled: 0, updated_at: "2026-12-14T10:00:00Z" }),
          ],
        }),
      enableProvider: enableSpy,
    });
    renderSettings();

    const row = () => screen.getByTestId("provider-row-prov-1");
    fireEvent.click(await screen.findByTestId("provider-enable-button-prov-1"));

    await waitFor(() => {
      expect(within(row()).getByRole("alert")).toHaveTextContent(
        "ログインの有効期限が切れています。再度ログインしてください",
      );
    });
    // 成否不明の案内とは分け、状態確認ボタンも出さない。自動再送もしない
    expect(within(row()).getByRole("alert")).not.toHaveTextContent(
      "変更が反映されたか確認できません",
    );
    expect(
      within(row()).queryByRole("button", { name: "最新状態を確認する" }),
    ).not.toBeInTheDocument();
    expect(enableSpy).toHaveBeenCalledTimes(1);
  });

  it("shows a definitive-refusal message on 404 instead of the unknown-outcome message (R2-3)", async () => {
    const enableSpy = vi.fn(async () => jsonResponse({ error: "not_found" }, 404));
    mockSettingsApis({
      getProviders: async () =>
        jsonResponse({
          providers: [
            makeProvider({ id: "prov-1", is_enabled: 0, updated_at: "2026-12-14T10:00:00Z" }),
          ],
        }),
      enableProvider: enableSpy,
    });
    renderSettings();

    const row = () => screen.getByTestId("provider-row-prov-1");
    fireEvent.click(await screen.findByTestId("provider-enable-button-prov-1"));

    await waitFor(() => {
      expect(within(row()).getByRole("alert")).toHaveTextContent(
        "対象の接続が見つからないため、変更は受け付けられませんでした",
      );
    });
    expect(within(row()).getByRole("alert")).not.toHaveTextContent(
      "変更が反映されたか確認できません",
    );
    expect(enableSpy).toHaveBeenCalledTimes(1);
  });

  it("separates a network failure from a regular failed check result with reason and time (R2-4)", async () => {
    let checkCalls = 0;
    mockSettingsApis({
      getProviders: async () =>
        jsonResponse({ providers: [makeProvider({ id: "prov-1", is_enabled: 1 })] }),
      connectionCheck: async () => {
        checkCalls += 1;
        if (checkCalls === 1) {
          // 通信断：応答自体が届かない
          throw new TypeError("Failed to fetch");
        }
        // 正規の確認失敗：200 で outcome=failed／internal_error が返る
        return jsonResponse({
          provider_id: "prov-1",
          outcome: "failed",
          reason: "internal_error",
          checked_at: "2026-12-14T10:20:00Z",
        });
      },
    });
    renderSettings();

    const check = await screen.findByTestId("provider-connection-check-prov-1");
    fireEvent.click(screen.getByTestId("provider-check-button-prov-1"));
    await waitFor(() => {
      expect(check).toHaveTextContent("接続確認の結果を取得できませんでした");
    });
    expect(check).not.toHaveTextContent("確認失敗");

    fireEvent.click(screen.getByTestId("provider-check-button-prov-1"));
    await waitFor(() => {
      expect(check).toHaveTextContent("確認失敗");
    });
    // 正規の失敗には今回の理由と確認時刻が出る
    expect(check).toHaveTextContent("接続確認でエラーが発生しました");
    expect(check.querySelector("time")?.getAttribute("dateTime")).toBe("2026-12-14T10:20:00.000Z");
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
    await router.navigate({ to: "/settings/account" });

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
    const { router } = renderSettings({ available: false, reason: "read_error" });
    await router.navigate({ to: "/settings/account" });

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
    await router.navigate({ to: "/settings/account" });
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
    await router.navigate({ to: "/settings/account" });

    fireEvent.click(await screen.findByTestId("logout-trigger-button"));
    fireEvent.click(screen.getByTestId("logout-confirm-button"));

    await waitFor(() => {
      expect(screen.getByTestId("logout-error")).toHaveTextContent(
        "ログアウトに失敗しました。時間をおいて再度お試しください",
      );
    });
    expect(router.state.location.pathname).toBe("/settings/account");
    expect(outboxDouble.notifyLogout).not.toHaveBeenCalled();
  });
});
