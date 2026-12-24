import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OUTBOX_STORE_META,
  OutboxEngine,
} from "../../lib/outbox";
import { createAppRouter } from "../../router";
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

  beforeEach(async () => {
    vi.stubEnv("VITE_APP_FRAME", undefined);
    vi.stubGlobal("innerWidth", 1440);
    localStorage.removeItem(PANE_KEY);
    age = 1;
    fail = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/runner/status")) {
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
    expect(within(frame).getByTestId("window-host")).toBeInTheDocument();
    const right = within(frame).getByRole("complementary", { name: "会話コンパニオン" });
    expect(await within(right).findByText("オンライン")).toBeVisible();
    fireEvent.click(within(right).getByText("稼働状態", {exact:true}));
    expect(within(right).getByText("送信箱 未達 0件")).toBeVisible();
    expect(screen.queryByTestId("outbox-status-link")).toBeNull();
    expect(screen.queryByText("表示確認用の合成状態")).toBeNull();
    const nav = within(screen.getByTestId("c1-sidebar"));
    expect(nav.getByRole("link", { name: "送信箱" })).toHaveAttribute("href", "/outbox");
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

  it("common 指定で旧フレームに戻る", async () => {
    vi.stubEnv("VITE_APP_FRAME", "common");
    mount();
    expect(await screen.findByTestId("c1-common-frame")).toBeInTheDocument();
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

  it("959px ではシートから切り替え、960px では左ペインを復元する", async () => {
    vi.stubGlobal("innerWidth", 959);
    mount();
    const bottom = await screen.findByTestId("c1-bottomnav");
    expect(screen.queryAllByRole("separator")).toHaveLength(0);
    fireEvent.click(within(bottom).getByRole("button", { name: "プロジェクト" }));
    const sheet = await screen.findByTestId("android-project-sheet");
    fireEvent.click(await within(sheet).findByTestId("project-item-p1"));
    expect(await screen.findByTestId("android-project-title-button")).toHaveTextContent("案件A");
    vi.stubGlobal("innerWidth", 960);
    fireEvent(window, new Event("resize"));
    expect(screen.getByTestId("c1-sidebar")).toBeInTheDocument();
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
    const right=screen.getByRole("complementary",{name:"会話コンパニオン"});
    expect(within(right).getByText("前回 オフライン")).toBeVisible();
    fireEvent.click(within(right).getByText("稼働状態",{exact:true}));
    expect(within(right).getByText("稼働情報の詳細")).toBeVisible();
  });
});
