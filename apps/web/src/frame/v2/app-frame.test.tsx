import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OUTBOX_STORE_META,
  OutboxEngine,
} from "../../lib/outbox";
import { createAppRouter } from "../../router";
import { getAuthPausedBannerMessage } from "../auth-paused-banner";
import { MobileThreadShortcut } from "./app-frame";
import { shortLocalTime } from "./app-status";
import { showBottomNav, topTabFor } from "./frame-screen";
import { loadPanes, PANE_KEY } from "./panes";

it("モバイルではキーボードに合わせて表示領域を縮め、会話入力中は下部ナビを隠す", () => {
  const html = readFileSync(resolve(import.meta.dirname, "../../../index.html"), "utf-8");
  const doc = new DOMParser().parseFromString(html, "text/html");
  const viewport = doc.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  expect(viewport?.content.split(",").map((part) => part.trim())).toContain(
    "interactive-widget=resizes-content",
  );

  const css = readFileSync(resolve(import.meta.dirname, "app-frame.css"), "utf-8");
  const mobile = css.match(/@media\s*\(max-width:\s*959px\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1];
  expect(mobile).toMatch(
    /\.v2-center:has\(\[data-cv-pane\]\s+\[data-testid\^="composer-input-"\]:focus\)\s+\.v2-bottom\s*\{[^{}]*\bdisplay:\s*none;/,
  );
});

describe("通常ルートのフレーム", () => {
  let engine: OutboxEngine;
  let age: number;
  let fail: boolean;
  let runnerRequestCount: number;

  beforeEach(async () => {
    vi.stubEnv("VITE_APP_FRAME", undefined);
    vi.stubGlobal("innerWidth", 1440);
    localStorage.removeItem(PANE_KEY);
    age = 1;
    fail = false;
    runnerRequestCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/runner/status")) {
        runnerRequestCount += 1;
        if (fail) return new Response(null, { status: 503 });
        return Response.json({
          judged_at: new Date().toISOString(),
          online_window_sec: 150,
          runners: [
            {
              runner_id: "r1",
              host_label: "vm1",
              last_heartbeat_at: new Date(Date.now() - age * 1000).toISOString(),
              age_sec: age,
            },
          ],
        });
      }
      if (url.includes("/providers")) return Response.json({ providers: [{ is_enabled: 1 }] });
      if (url.includes("/projects?")) {
        return Response.json({
          projects: [{ id: "p1", name: "案件A", status: "active", sort_order: 1 }],
        });
      }
      return new Response(null, { status: 404 });
    });
    engine = new OutboxEngine({
      dbName: `frame-${Math.random()}`,
      lockManager: new InMemoryLockManager(),
      broadcastChannel: new InMemoryBroadcastBus().createChannel(),
      transport: { sendMessage: async () => ({ status: 503, body: {} }) },
    });
    await engine.start();
  });

  afterEach(() => {
    cleanup();
    engine.stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    localStorage.removeItem(PANE_KEY);
  });

  function mount(path = "/") {
    const history = createMemoryHistory({ initialEntries: [path] });
    const router = createAppRouter({ history, outboxEngine: engine });
    render(<RouterProvider router={router} />);
    return router;
  }

  it("既定の3ペインに実画面と実状態を表示し、幅と開閉を保持する", async () => {
    mount();
    const frame = await screen.findByTestId("ui-v2-app-frame");
    expect(screen.queryByTestId("c1-common-frame")).toBeNull();
    expect(within(frame).getByRole("main")).toContainElement(
      screen.getByTestId("screen-s8-main-conversation"),
    );
    expect(within(frame).queryByTestId("window-host")).toBeNull();
    const right = within(frame).getByRole("complementary", { name: "コンパニオン" });
    const sidebar = screen.getByTestId("c1-sidebar");
    // A-13: the operating-status exit is the left-nav fold, not the right pane.
    expect(await within(sidebar).findByText("オンライン")).toBeVisible();
    expect(within(sidebar).getByText("指揮官 Lv. 未取得")).toBeVisible();
    expect(within(right).queryByText("オンライン")).toBeNull();
    // G3 companion content occupies the companion slot on conversation routes.
    expect(right.querySelector("[data-frame-companion-slot]")).toBeNull();
    expect(within(right).getByLabelText("スレッドパネル")).toBeInTheDocument();
    expect(screen.queryByTestId("outbox-status-link")).toBeNull();
    expect(screen.queryByText("表示確認用の合成状態")).toBeNull();
    const nav = within(screen.getByTestId("c1-sidebar"));
    expect(nav.queryByRole("link", { name: "送信箱" })).toBeNull();
    expect(await nav.findByText("案件A")).toBeVisible();
    expect(within(sidebar).getByText("AIチャット")).toBeVisible();
    expect(nav.getByTestId("project-item-p1")).toHaveTextContent("要対応 未取得");
    expect(nav.getByTestId("project-item-p1")).toHaveAccessibleName("案件A 要対応 未取得");
    expect(nav.getByRole("link", { name: "今日のタスク" })).toBeVisible();
    expect(nav.getByTestId("frame-s12-create")).toBeDisabled();
    const left = screen.getByRole("separator", { name: "左ペインの幅" });
    fireEvent.keyDown(left, { key: "ArrowRight" });
    expect(loadPanes().left.width).toBe(240);
    fireEvent.click(screen.getByRole("button", { name: "右ペインを閉じる" }));
    expect(loadPanes().right.open).toBe(false);
    expect(right).not.toBeInTheDocument();
    const open = screen.getByRole("button", { name: "右ペインを再表示" });
    expect(open).toHaveFocus();
    fireEvent.click(open);
    expect(screen.getAllByRole("separator")).toHaveLength(2);
  });

  it("メイン会話では上部バーに全プロジェクト横断参照ピルを表示する", async () => {
    mount();
    await screen.findByTestId("ui-v2-app-frame");
    const pill = await screen.findByTestId("frame-main-cross-ref-pill");
    expect(pill).toHaveTextContent("全プロジェクト横断参照");
    expect(pill).toHaveClass("v2-topbar-pill");
    const top = within(screen.getByTestId("c1-topbar"));
    expect(top.queryByRole("button", { name: /^スレッド一覧 進行中/ })).toBeNull();
    expect(top.queryByRole("button", { name: "検索" })).toBeNull();
  });

  it.each([390, 959])("モバイルのメイン会話ではタイトルと副題を上下に置く (%spx)", async (px) => {
    vi.stubGlobal("innerWidth", px);
    const router = mount();
    const top = within(await screen.findByTestId("c1-topbar"));
    const title = top.getByRole("heading", { name: "メイン会話", level: 1 });
    const subtitle = top.getByTestId("frame-main-cross-ref-pill");
    expect(title.nextElementSibling).toBe(subtitle);
    expect(title.parentElement).toHaveClass("v2-mobile-main-title");
    expect(subtitle).toHaveClass("v2-mobile-main-subtitle");
    expect(subtitle).not.toHaveClass("v2-topbar-pill");
    expect(subtitle).toHaveTextContent("全プロジェクト横断参照");
    expect(subtitle.querySelector(".v2-mobile-main-subtitle-dot")).toHaveAttribute(
      "aria-hidden",
      "true",
    );

    const thread = top.getByRole("button", { name: "スレッド一覧 進行中 未確認" });
    expect(within(thread).queryByTestId("frame-thread-count-badge")).toBeNull();
    const search = top.getByRole("button", { name: "検索" });
    expect(search).toBeDisabled();
    fireEvent.click(search);
    expect(router.state.location.pathname).toBe("/");
    expect(thread.nextElementSibling).toBe(search);
    fireEvent.click(thread);
    expect(await screen.findByLabelText("スレッドパネル")).toBeInTheDocument();
  });

  it.each([390, 1440])("メイン会話以外では横断参照を表示しない (%spx)", async (px) => {
    vi.stubGlobal("innerWidth", px);
    mount("/tasks");
    await screen.findByTestId("ui-v2-app-frame");
    const top = within(screen.getByTestId("c1-topbar"));
    expect(top.queryByTestId("frame-main-cross-ref-pill")).toBeNull();
    expect(top.queryByRole("button", { name: /^スレッド一覧 進行中/ })).toBeNull();
    expect(top.queryByRole("button", { name: "検索" })).toBeNull();
  });

  it("common 指定で旧フレームに戻る", async () => {
    vi.stubEnv("VITE_APP_FRAME", "common");
    mount();
    expect(await screen.findByTestId("c1-common-frame")).toBeInTheDocument();
    expect(within(screen.getByTestId("c1-sidebar")).getByText("AIチャット")).toBeVisible();
    expect(screen.queryByTestId("ui-v2-app-frame")).toBeNull();
  });

  it.each(["v2", "common"])("%s からログインに移ると外枠を外す", async (mode) => {
    vi.stubEnv("VITE_APP_FRAME", mode);
    const router = mount();
    await screen.findByTestId(mode === "common" ? "c1-common-frame" : "ui-v2-app-frame");
    await act(async () => {
      await router.navigate({ to: "/login", search: { redirect: "/tasks" } });
    });
    expect(await screen.findByTestId("screen-s1")).toBeInTheDocument();
    expect(screen.queryByTestId("ui-v2-app-frame")).toBeNull();
    expect(screen.queryByTestId("c1-common-frame")).toBeNull();
    expect(screen.queryByTestId("window-host")).toBeNull();
  });

  it("959px では専用ドロワーから切り替え、960px では左ペインを復元する", async () => {
    vi.stubGlobal("innerWidth", 959);
    mount();
    const bottom = await screen.findByTestId("c1-bottomnav");
    expect(screen.queryAllByRole("separator")).toHaveLength(0);
    expect(within(bottom).getByRole("button", { name: "チャット" })).toBeVisible();
    expect(within(bottom).getByRole("link", { name: "タスク" })).toBeVisible();
    expect(within(bottom).getByRole("button", { name: "ボード" })).toBeVisible();
    expect(within(bottom).getByRole("button", { name: "ノート" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "メニューを開く" }));
    const drawer = screen.getByRole("dialog", { name: "メニュー" });
    expect(screen.queryByTestId("c1-bottomnav")).toBeNull();
    expect(within(drawer).getByRole("link", { name: "送信箱" })).toBeVisible();
    expect(within(drawer).getByText("AIチャット")).toBeVisible();
    const mode = within(drawer).getByRole("button", { name: "会社" });
    fireEvent.click(mode);
    expect(mode).toHaveAttribute("aria-pressed", "true");
    const project = await within(drawer).findByTestId("project-item-p1");
    expect(project).toHaveTextContent("要対応 未取得");
    expect(project).toHaveAccessibleName("案件A 要対応 未取得");
    fireEvent.click(project);
    expect(await screen.findByTestId("android-project-title-button")).toHaveTextContent("案件A");
    const top = within(screen.getByTestId("c1-topbar"));
    expect(top.queryByTestId("frame-main-cross-ref-pill")).toBeNull();
    expect(top.getByRole("button", { name: /^スレッド一覧 進行中/ })).toBeEnabled();
    expect(top.getByRole("button", { name: "検索" })).toBeDisabled();
    vi.stubGlobal("innerWidth", 960);
    fireEvent(window, new Event("resize"));
    expect(screen.getByTestId("c1-sidebar")).toBeInTheDocument();
    expect(top.queryByRole("button", { name: /^スレッド一覧 進行中/ })).toBeNull();
    expect(top.queryByRole("button", { name: "検索" })).toBeNull();
    expect(screen.getByRole("button", { name: "右ペインを再表示" })).toBeInTheDocument();
    expect(localStorage.getItem(PANE_KEY)).toBeNull();
  });

  it("認証停止では未達ゼロでもバッジと再ログインを表示する", async () => {
    const meta = engine.getSnapshot().meta;
    if (!meta) throw new Error("送信箱の初期化失敗");
    await engine.db.runTransaction([OUTBOX_STORE_META], "readwrite", async (stores) => {
      stores.meta?.put({ ...meta, auth_paused: true });
    });
    await engine.refreshSnapshot();
    mount();
    expect(await screen.findByTestId("auth-paused-banner")).toBeVisible();
    expect(screen.getByTestId("outbox-status-link")).toHaveAccessibleName("送信箱 未達 0件");
    fireEvent.click(screen.getByRole("button", { name: "再ログイン" }));
    expect(await screen.findByTestId("screen-s1")).toBeVisible();
    expect(screen.queryByTestId("ui-v2-app-frame")).toBeNull();
  });

  it("未達だけでは認証停止にしない", async () => {
    await engine.enqueue({
      conversation_id: "c1",
      content_md: "未達",
      recipients: [{ member_id: "m1" }],
    });
    mount();
    expect(await screen.findByTestId("outbox-status-link")).toHaveAccessibleName("送信箱 未達 1件");
    expect(screen.queryByTestId("auth-paused-banner")).toBeNull();
  });

  it("VMの応答途絶を帯で知らせ、取得失敗時は履歴として示す", async () => {
    age = 480;
    mount();
    expect(await screen.findByText(/実行側VMがオフラインです/)).toBeVisible();
    fail = true;
    fireEvent(window, new Event("online"));
    expect(await screen.findByText(/最新状態の取得に失敗/)).toBeVisible();
    expect(screen.getByText("前回 オフライン")).toBeVisible();

    const frame = screen.getByTestId("ui-v2-app-frame");
    const banners = screen.getByTestId("c1-banners");
    const sidebar = screen.getByTestId("c1-sidebar");
    const details = within(sidebar).getByText("稼働情報の詳細").closest("details");
    const outerDetails = details?.parentElement?.closest("details");
    if (!details || !outerDetails) throw new Error("VM details are missing");
    // Expand both existing details so the test cannot pass merely because the duplicate is hidden.
    outerDetails.open = true;
    details.open = true;

    const retry = await screen.findByRole("button", { name: "再試行" });
    expect(retry).toBeEnabled();
    expect(banners).toContainElement(retry);
    expect(frame.querySelectorAll("button.v2-status-retry")).toHaveLength(1);
    expect(within(details).queryByRole("button", { name: "再試行" })).not.toBeInTheDocument();

    const beforeRetry = runnerRequestCount;
    fail = false;
    age = 1;
    fireEvent.click(retry);

    await waitFor(() => {
      expect(screen.queryByText(/最新状態の取得に失敗/)).not.toBeInTheDocument();
      expect(within(sidebar).getByText("オンライン")).toBeVisible();
      expect(within(details).getByRole("button", { name: "再試行" })).toBeEnabled();
    });
    expect(runnerRequestCount - beforeRetry).toBe(1);
    expect(frame.querySelectorAll("button.v2-status-retry")).toHaveLength(1);
    expect(within(banners).queryByRole("button", { name: "再試行" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "再試行" })).toBe(
      within(details).getByRole("button", { name: "再試行" }),
    );
  });
});

it.each([
  ["/", undefined, "chat"],
  ["/tasks", undefined, "tasks"],
  ["/projects/a", "board", "board"],
  ["/projects/a", "documents", "notes"],
  ["/documents/unaffiliated", undefined, "notes"],
  ["/documents/d", undefined, "notes"],
  ["/documents/d/revision-review", undefined, null],
  ["/projects/a/thread/b", undefined, null],
  ["/threads", undefined, null],
  ["/outbox", undefined, null],
  ["/settings", undefined, null],
  ["/settings/setup", undefined, null],
  ["/settings/members", undefined, null],
  ["/login", undefined, null],
] as const)("A14/A15/C11/E23/E25: %s tab %s => %s", (path, search, expected) => {
  const tab = topTabFor(path, search);
  expect(tab).toBe(expected);
  expect(showBottomNav(tab, true, false, false)).toBe(expected !== null);
  expect(showBottomNav(tab, true, true, false)).toBe(false);
  expect(showBottomNav(tab, true, false, true)).toBe(false);
  expect(showBottomNav(tab, false, false, false)).toBe(false);
});

it("A19: zero, positive, unknown counts stay distinct", () => {
  expect(
    getAuthPausedBannerMessage({ status: "ready", state: { available: true, count: 0 } }).text,
  ).toBe("認証が期限切れのため送信を停止しています（未達 0件）");
  const pending = getAuthPausedBannerMessage({
    status: "ready",
    state: { available: true, count: 3 },
  });
  expect(pending.text).toContain("（未達 3件）");
  expect(pending.showOutboxLink).toBe(true);
  expect(getAuthPausedBannerMessage({ status: "loading" }).text).toContain("（未達 確認中）");
});
it("A17: both frames use the same display-only brand in the fallback", () => {
  const frame = readFileSync(resolve(import.meta.dirname, "app-frame.tsx"), "utf-8");
  const legacy = readFileSync(resolve(import.meta.dirname, "../common-frame.tsx"), "utf-8");
  const displayName = readFileSync(resolve(import.meta.dirname, "../display-name.ts"), "utf-8");
  expect(displayName).toContain('export const APP_DISPLAY_NAME = "AIチャット"');
  expect(frame).toContain(": APP_DISPLAY_NAME;");
  expect(legacy).toContain("const APP_DISPLAY_TITLE = APP_DISPLAY_NAME;");
  expect(legacy).toContain("return { title: APP_DISPLAY_TITLE };");
  expect(frame).not.toContain("APP_NAME");
  expect(legacy).not.toContain("APP_NAME");
});

it("HTML title and PWA names match the shared display name", () => {
  const html = readFileSync(resolve(import.meta.dirname, "../../../index.html"), "utf-8");
  const manifest = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../../../public/manifest.webmanifest"), "utf-8"),
  );
  expect(new DOMParser().parseFromString(html, "text/html").title).toBe("AIチャット");
  expect(manifest.name).toBe("AIチャット");
  expect(manifest.short_name).toBe("AIチャット");
});

describe("mobile-only thread shortcut", () => {
  afterEach(cleanup);
  it.each([
    [true, 0, "0", false],
    [true, 1, "1", true],
    [true, 12, "12", true],
    [false, 0, "未確認", false],
    [false, 12, "未確認", false],
  ] as const)("S11 shortcut: ready=%s active=%s", (ready, count, expectedLabel, badge) => {
    const onOpen = vi.fn();
    render(
      <MobileThreadShortcut
        ready={ready}
        activeCount={count}
        asOf="2026-12-25T00:00:00Z"
        onOpen={onOpen}
      />,
    );
    const button = screen.getByRole("button", { name: "スレッド一覧 進行中 " + expectedLabel });
    const actual = within(button).queryByTestId("frame-thread-count-badge");
    if (badge) {
      expect(actual).toHaveTextContent(String(count));
      expect(actual).toHaveAttribute("aria-hidden", "true");
      expect(actual).toHaveClass("v2-mobile-thread-badge");
    } else {
      expect(actual).toBeNull();
      expect(button).toHaveTextContent(/^💬$/);
    }
    expect(button).toHaveAttribute("title", "2026-12-25T00:00:00Z");
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

it("mobile subtitle reserves a separate row and the thread badge consumes no column", () => {
  const css = readFileSync(resolve(import.meta.dirname, "app-frame.css"), "utf-8");
  const rule = (selector: string) => css.slice(css.indexOf(selector + " {")).split("}")[0];
  expect(rule(".v2-mobile-main-title")).toContain("flex-direction: column");
  expect(rule(".v2-mobile-main-title")).toContain("min-width: 0");
  expect(rule(".v2-mobile-main-title")).toContain("flex: 1 1 0%");
  expect(rule(".v2-mobile-main-subtitle")).toContain("font-size: 11.5px");
  expect(rule(".v2-mobile-main-subtitle-dot")).toContain("#1e8e3e");
  expect(rule(".v2-mobile-header-action")).toContain("position: relative");
  const badge = rule(".v2-mobile-thread-badge");
  expect(badge).toContain("position: absolute");
  expect(badge).toContain("right: 0");
  expect(badge).toContain("top: 0");
  expect(badge).toContain("min-width: 16px");
  expect(badge).toContain("#0b57d0");
  expect(badge).toContain("color: #fff");
});

it("A20: short valid time or explicitly unknown", () => {
  expect(shortLocalTime("not-a-date")).toBe("不明");
  expect(shortLocalTime("2026-12-24T12:03:04")).toBe("12:03");
});
it("A07/08/A15/A22: canonical icon/row states, child marker and no permanent host", () => {
  // 調整役の統合補正（2026-12-25）：候補の CSS/TSX は biome 整形後の形が正本であり、
  // 空白を除去して比較することで整形差を吸収する（検証する内容自体は変えない）。
  const strip = (s: string) => s.replace(/\s+/g, "");
  const css = strip(readFileSync(resolve(import.meta.dirname, "app-frame.css"), "utf-8"));
  const frame = strip(readFileSync(resolve(import.meta.dirname, "app-frame.tsx"), "utf-8"));
  const host = strip(
    readFileSync(resolve(import.meta.dirname, "../../windows/window-host.tsx"), "utf-8"),
  );
  expect(css).toContain(strip(".v2-icon:active { background:#d3e3fd; }"));
  expect(css).toContain(strip(".v2-item:hover { background:#f6f8fc; }"));
  expect(css).toContain(strip(".v2-item:active { background:#eef3fc; }"));
  expect(css).toContain("[data-frame-child]");
  expect(frame).toContain(strip("hasWindow && <WindowHost canonicalDrawer />"));
  expect(host).toContain(strip('maxWidth:"var(--job-detail-width)"'));
  expect(host).toContain(strip('win.key !== topDrawerKey ? "hidden"'));
});
