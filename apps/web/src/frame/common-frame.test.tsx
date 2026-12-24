import "fake-indexeddb/auto";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryBroadcastBus,
  InMemoryLockManager,
  idbRequestToPromise,
  OUTBOX_META_KEY,
  OUTBOX_STORE_META,
  OutboxEngine,
  type OutboxMetaRecord,
  type OutboxTransport,
} from "../lib/outbox";
import { createAppRouter } from "../router";
import { getAuthPausedBannerMessage, UNSAVED_RELOGIN_CONFIRM_MESSAGE } from "./auth-paused-banner";
import { formatOutboxPendingLabel } from "./outbox-status-link";
import { useRegisterUnsavedChanges } from "./unsaved-changes-context";

function DirtyProbe() {
  useRegisterUnsavedChanges("test-form", true);
  return <div>編集中のフォーム</div>;
}

function createTestOutboxEngine(dbSuffix: string, transport?: OutboxTransport): OutboxEngine {
  const bus = new InMemoryBroadcastBus();
  return new OutboxEngine({
    dbName: `t20_test_${dbSuffix}_${Math.random().toString(36).slice(2)}`,
    lockManager: new InMemoryLockManager(),
    broadcastChannel: bus.createChannel(),
    transport: transport ?? {
      sendMessage: async () => ({ status: 503, body: { error: "unavailable" } }),
    },
    pollIntervalMs: 60_000,
  });
}

async function setAuthPausedInDb(engine: OutboxEngine, authPaused: boolean): Promise<void> {
  await engine.db.runTransaction([OUTBOX_STORE_META], "readwrite", async ({ meta }) => {
    if (!meta) return;
    const current = (await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as
      | OutboxMetaRecord
      | undefined;
    if (!current) return;
    await idbRequestToPromise(meta.put({ ...current, auth_paused: authPaused }));
  });
  await engine.refreshSnapshot();
}

describe("Outbox pending count formatting and AuthPausedBanner messages", () => {
  it("formats all 3 outbox pending count display states", () => {
    expect(formatOutboxPendingLabel({ status: "loading" }, false)).toBe("送信箱 確認中");
    expect(
      formatOutboxPendingLabel({ status: "ready", state: { available: true, count: 0 } }, false),
    ).toBe("送信箱 未達 0件");
    expect(
      formatOutboxPendingLabel({ status: "ready", state: { available: true, count: 3 } }, false),
    ).toBe("送信箱 未達 3件");
    expect(
      formatOutboxPendingLabel({ status: "ready", state: { available: true, count: 3 } }, true),
    ).toBe("送信箱 3件");
    expect(
      formatOutboxPendingLabel(
        { status: "ready", state: { available: false, reason: "unavailable" } },
        false,
      ),
    ).toBe("送信箱 取得不可");
  });

  it("produces the 3 exact P4-2 auth paused banner wordings", () => {
    const withPending = getAuthPausedBannerMessage({
      status: "ready",
      state: { available: true, count: 2 },
    });
    expect(withPending.text).toBe("認証が期限切れのため送信を停止しています（未達 2件）");
    expect(withPending.detail).toBe(
      "送信箱の未達は保持されています。再ログインすると投入順で自動再開します。",
    );
    expect(withPending.showOutboxLink).toBe(true);

    const zeroPending = getAuthPausedBannerMessage({
      status: "ready",
      state: { available: true, count: 0 },
    });
    expect(zeroPending.text).toBe("認証が期限切れのため送信を停止しています（未達 0件）");
    expect(zeroPending.detail).toBe("再ログインすると最新の状態へ復帰します。");
    expect(zeroPending.showOutboxLink).toBe(false);

    const unavailable = getAuthPausedBannerMessage({
      status: "ready",
      state: { available: false, reason: "read_error" },
    });
    expect(unavailable.text).toBe("認証が期限切れのため送信を停止しています（未達 取得不可）");
    expect(unavailable.showOutboxLink).toBe(false);
  });
});

describe("C1 CommonFrame integration (banners, nav, S12 preservation, unsaved dialog)", () => {
  const enginesToStop: OutboxEngine[] = [];

  afterEach(() => {
    cleanup();
    for (const engine of enginesToStop.splice(0)) {
      engine.stop();
    }
    vi.restoreAllMocks();
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
  });

  function mockFrameApis(options?: {
    providersResponse?: () => Promise<Response>;
    projectsResponse?: () => Promise<Response>;
    runnerResponse?: () => Promise<Response>;
  }) {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/v1/runner/status")) {
        return options?.runnerResponse
          ? options.runnerResponse()
          : new Response(
              JSON.stringify({
                judged_at: new Date().toISOString(),
                online_window_sec: 150,
                runners: [],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
      }
      if (url.includes("/api/v1/providers")) {
        return options?.providersResponse
          ? options.providersResponse()
          : new Response(JSON.stringify({ providers: [{ id: "p-1", is_enabled: 1 }] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
      }
      if (url.includes("/api/v1/projects")) {
        return options?.projectsResponse
          ? options.projectsResponse()
          : new Response(
              JSON.stringify({
                projects: [
                  { id: "proj-1", name: "議場コア", status: "active", sort_order: 1 },
                  { id: "proj-2", name: "旧案件", status: "archived", sort_order: 2 },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
      }
      return new Response("Not Found", { status: 404 });
    });
    return fetchSpy;
  }

  it("renders main nav in A2 order and shows zero-providers banner ONLY on 200 with 0 enabled", async () => {
    mockFrameApis({
      providersResponse: async () =>
        new Response(JSON.stringify({ providers: [{ id: "p-1", is_enabled: 0 }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });

    const engine = createTestOutboxEngine("zero_providers");
    enginesToStop.push(engine);
    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      outboxEngine: engine,
    });

    render(<RouterProvider router={router} />);

    await waitFor(() => {
      expect(screen.getByTestId("zero-providers-banner")).toBeInTheDocument();
    });
    expect(screen.getByTestId("zero-providers-banner")).toHaveTextContent(
      "有効な AI 接続先がありません",
    );
    expect(screen.getByRole("link", { name: "接続を設定する" })).toHaveAttribute(
      "href",
      "/settings/setup",
    );

    // Check A2 nav order in sidebar
    const sidebar = screen.getByTestId("c1-sidebar");
    const navLabels = Array.from(sidebar.querySelectorAll("nav > a, nav > div > button")).map(
      (el) => el.textContent?.trim(),
    );
    // Integrated order (canon): メイン会話／全スレッド／プロジェクト一覧／今日のタスク／設定.
    // The project list is a <section>, so it is outside this selector's capture.
    expect(navLabels).toEqual(["メイン会話", "全スレッド —", "今日のタスク", "設定"]);
  });

  it("does NOT show zero-providers banner when GET /api/v1/providers fails (P11 Principle 1)", async () => {
    mockFrameApis({
      providersResponse: async () => new Response("Internal Error", { status: 500 }),
    });

    const engine = createTestOutboxEngine("providers_fail");
    enginesToStop.push(engine);
    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      outboxEngine: engine,
    });

    render(<RouterProvider router={router} />);

    await waitFor(() => {
      expect(screen.getByTestId("screen-s8-main-conversation")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("zero-providers-banner")).not.toBeInTheDocument();
  });

  it("shows auth-paused banner with pending count and navigates to /login", async () => {
    mockFrameApis();
    const engine = createTestOutboxEngine("auth_paused");
    enginesToStop.push(engine);
    await engine.start();
    await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "未達メッセージ",
      recipients: [{ member_id: "m-1" }],
    });
    await setAuthPausedInDb(engine, true);

    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      outboxEngine: engine,
    });

    render(<RouterProvider router={router} />);

    await waitFor(() => {
      expect(screen.getByTestId("auth-paused-banner")).toBeInTheDocument();
    });
    expect(screen.getByTestId("auth-paused-banner")).toHaveTextContent(
      "認証が期限切れのため送信を停止しています（未達 1件）",
    );
    expect(screen.getByTestId("auth-paused-banner")).toHaveTextContent(
      "送信箱の未達は保持されています。再ログインすると投入順で自動再開します。",
    );
    expect(screen.getByRole("link", { name: "送信箱を開く" })).toHaveAttribute("href", "/outbox");

    fireEvent.click(screen.getByRole("button", { name: "再ログイン" }));

    await waitFor(() => {
      expect(screen.getByTestId("screen-s1")).toBeInTheDocument();
    });
    // S1 login screen must not show C1 sidebar
    expect(screen.queryByTestId("c1-sidebar")).not.toBeInTheDocument();
  });

  it("preserves previously fetched S12 project list when refresh fails and shows retry", async () => {
    let shouldFail = false;
    mockFrameApis({
      projectsResponse: async () => {
        if (shouldFail) {
          return new Response("Server Error", { status: 500 });
        }
        return new Response(
          JSON.stringify({
            projects: [
              { id: "proj-1", name: "議場コア", status: "active", sort_order: 1 },
              { id: "proj-2", name: "旧案件", status: "archived", sort_order: 2 },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const engine = createTestOutboxEngine("s12_preserve");
    enginesToStop.push(engine);
    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      outboxEngine: engine,
    });

    render(<RouterProvider router={router} />);

    await waitFor(() => {
      expect(screen.getByTestId("project-item-proj-1")).toHaveTextContent("議場コア");
    });

    // Expand archived section and verify "閲覧専用"
    fireEvent.click(screen.getByTestId("archived-projects-toggle"));
    expect(screen.getByTestId("project-item-proj-2")).toHaveTextContent("旧案件");
    expect(screen.getByTestId("project-item-proj-2")).toHaveTextContent("閲覧専用");

    // Trigger refresh failure via visibilitychange
    shouldFail = true;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });

    await waitFor(() => {
      const sidebar = screen.getByTestId("c1-sidebar");
      expect(within(sidebar).getByRole("alert")).toHaveTextContent(
        "最新のプロジェクトを取得できません。",
      );
    });
    // Preserved project item must still be rendered!
    expect(screen.getByTestId("project-item-proj-1")).toHaveTextContent("議場コア");
  });

  it("shows confirmation dialog before /login when unsaved changes are registered", async () => {
    mockFrameApis();
    const engine = createTestOutboxEngine("unsaved_confirm");
    enginesToStop.push(engine);
    await engine.start();
    await setAuthPausedInDb(engine, true);

    const { AuthPausedBanner } = await import("./auth-paused-banner");
    const { OutboxProvider } = await import("./outbox-context");
    const { UnsavedChangesProvider } = await import("./unsaved-changes-context");
    const { createRootRoute, createRoute, createRouter } = await import("@tanstack/react-router");

    const rootRoute = createRootRoute({
      component: () => (
        <OutboxProvider engine={engine}>
          <UnsavedChangesProvider>
            <AuthPausedBanner />
            <DirtyProbe />
          </UnsavedChangesProvider>
        </OutboxProvider>
      ),
    });
    const idx = createRoute({ getParentRoute: () => rootRoute, path: "/", component: () => null });
    const login = createRoute({
      getParentRoute: () => rootRoute,
      path: "/login",
      component: () => <div data-testid="login-reached">LOGIN</div>,
    });
    const testRouter = createRouter({
      routeTree: rootRoute.addChildren([idx, login]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });

    render(<RouterProvider router={testRouter} />);

    await waitFor(() => {
      expect(screen.getByTestId("auth-paused-banner")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "再ログイン" }));

    const dialog = screen.getByTestId("unsaved-relogin-dialog");
    expect(dialog).toHaveTextContent(UNSAVED_RELOGIN_CONFIRM_MESSAGE);

    // Cancel keeps user on current page
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(screen.queryByTestId("unsaved-relogin-dialog")).not.toBeInTheDocument();
    expect(testRouter.state.location.pathname).toBe("/");

    // Confirm proceeds to /login
    fireEvent.click(screen.getByRole("button", { name: "再ログイン" }));
    fireEvent.click(screen.getByRole("button", { name: "再ログインへ進む" }));
    await waitFor(() => {
      expect(testRouter.state.location.pathname).toBe("/login");
    });
  });

  it("L-2: manages focus trap, focus return, and auth_paused recovery reset in unsaved relogin dialog", async () => {
    mockFrameApis();
    const engine = createTestOutboxEngine("unsaved_focus");
    enginesToStop.push(engine);
    await engine.start();
    await setAuthPausedInDb(engine, true);

    const { AuthPausedBanner } = await import("./auth-paused-banner");
    const { OutboxProvider } = await import("./outbox-context");
    const { UnsavedChangesProvider } = await import("./unsaved-changes-context");
    const { createRootRoute, createRoute, createRouter } = await import("@tanstack/react-router");

    const rootRoute = createRootRoute({
      component: () => (
        <OutboxProvider engine={engine}>
          <UnsavedChangesProvider>
            <button type="button" data-testid="bg-nav-btn">
              背後ナビ
            </button>
            <AuthPausedBanner />
            <DirtyProbe />
          </UnsavedChangesProvider>
        </OutboxProvider>
      ),
    });
    const idx = createRoute({ getParentRoute: () => rootRoute, path: "/", component: () => null });
    const login = createRoute({
      getParentRoute: () => rootRoute,
      path: "/login",
      component: () => <div data-testid="login-reached">LOGIN</div>,
    });
    const testRouter = createRouter({
      routeTree: rootRoute.addChildren([idx, login]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });

    render(<RouterProvider router={testRouter} />);

    const reloginBtn = await screen.findByRole("button", { name: "再ログイン" });
    reloginBtn.focus();
    fireEvent.click(reloginBtn);

    const dialog = screen.getByTestId("unsaved-relogin-dialog");
    const cancelBtn = screen.getByRole("button", { name: "キャンセル" });
    const proceedBtn = screen.getByRole("button", { name: "再ログインへ進む" });

    // Initial focus is on "キャンセル"
    await waitFor(() => {
      expect(cancelBtn).toHaveFocus();
    });

    // Tab cycles inside dialog and never escapes to background button
    fireEvent.keyDown(document, { key: "Tab" });
    // Note: fireEvent.keyDown does not move focus on non-boundary Tab in jsdom,
    // so move focus to last button and verify wrap to first, and Shift+Tab from first wraps to last.
    proceedBtn.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(cancelBtn).toHaveFocus();

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(proceedBtn).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(screen.getByTestId("bg-nav-btn")).not.toHaveFocus();

    // Escape closes dialog and restores focus to "再ログイン"
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("unsaved-relogin-dialog")).not.toBeInTheDocument();
    expect(reloginBtn).toHaveFocus();

    // Re-open dialog, then clear auth_paused -> dialog disappears;
    // when auth_paused becomes true again, dialog must NOT auto-open.
    fireEvent.click(reloginBtn);
    expect(screen.getByTestId("unsaved-relogin-dialog")).toBeInTheDocument();

    await act(async () => {
      await setAuthPausedInDb(engine, false);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("auth-paused-banner")).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId("unsaved-relogin-dialog")).not.toBeInTheDocument();

    await act(async () => {
      await setAuthPausedInDb(engine, true);
    });
    await waitFor(() => {
      expect(screen.getByTestId("auth-paused-banner")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("unsaved-relogin-dialog")).not.toBeInTheDocument();
  });

  it("does not lose a dirty registration between the action and its next render", async () => {
    mockFrameApis();
    const engine = createTestOutboxEngine("dirty_action_boundary");
    enginesToStop.push(engine);
    await engine.start();
    await setAuthPausedInDb(engine, true);
    const { AuthPausedBanner } = await import("./auth-paused-banner");
    const { OutboxProvider } = await import("./outbox-context");
    const { UnsavedChangesProvider, useUnsavedChanges } = await import("./unsaved-changes-context");
    const { createRootRoute, createRoute, createRouter } = await import("@tanstack/react-router");
    // biome-ignore lint/correctness/noComponentHookFactories: テスト内でフックを使う検証用コンポーネントのため
    function SameEvent() {
      const { setDirty } = useUnsavedChanges();
      return (
        <button
          type="button"
          onClick={() => {
            setDirty("newly-dirty", true);
            // Trigger the visible existing relogin action in the same event, before
            // the state render is guaranteed. This is a local fixture, not a new UI.
            document
              .querySelector<HTMLButtonElement>('[data-testid="auth-paused-banner"] button')
              ?.click();
          }}
        >
          入力と即再ログイン
        </button>
      );
    }
    const root = createRootRoute({
      component: () => (
        <OutboxProvider engine={engine}>
          <UnsavedChangesProvider>
            <AuthPausedBanner />
            <SameEvent />
          </UnsavedChangesProvider>
        </OutboxProvider>
      ),
    });
    const index = createRoute({ getParentRoute: () => root, path: "/", component: () => null });
    const login = createRoute({
      getParentRoute: () => root,
      path: "/login",
      component: () => null,
    });
    const router = createRouter({
      routeTree: root.addChildren([index, login]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    render(<RouterProvider router={router} />);
    await screen.findByRole("button", { name: "再ログイン" });
    fireEvent.click(screen.getByRole("button", { name: "入力と即再ログイン" }));
    expect(screen.getByTestId("unsaved-relogin-dialog")).toHaveTextContent(
      UNSAVED_RELOGIN_CONFIRM_MESSAGE,
    );
    expect(router.state.location.pathname).toBe("/");
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(router.state.location.pathname).toBe("/");
  });

  // The unchanged 88d7630 L-2 and modal/focus tests above exercise registered
  // drafts, and the same-event test exercises the action-time boundary.
  // The real conversation composer uses its own session draft and does not
  // register with this context. Do not assert a confirmation for an
  // unregistered composer; the coordinator cross-runs the original tests
  // against the product tree rather than substituting this unrelated draft.

  it("shows offline banner independently when browser goes offline", async () => {
    mockFrameApis();
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: false,
    });

    const engine = createTestOutboxEngine("offline_banner");
    enginesToStop.push(engine);
    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      outboxEngine: engine,
    });

    render(<RouterProvider router={router} />);

    await waitFor(() => {
      expect(screen.getByTestId("offline-banner")).toHaveTextContent(
        "ネットワークに接続できません",
      );
    });
  });
});
