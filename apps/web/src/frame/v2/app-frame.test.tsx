import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conversationSessionStore } from "../../conversation/store";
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

it("U-31: 縦スクロールと8pxの境界影はプロジェクト一覧領域に限定する", () => {
  const css = readFileSync(resolve(import.meta.dirname, "app-frame.css"), "utf-8");
  expect(css).toMatch(/#c1-left:not\(\.v2-side-rail\),\s*\.v2-drawer\s*\{[^}]*overflow:\s*hidden;/);
  expect(css).toMatch(/\.v2-project-scroll\s*\{[^}]*overflow-y:\s*auto;/);
  expect(css).toMatch(
    /\.v2-project-scroll-frame::before,\s*\.v2-project-scroll-frame::after\s*\{[^}]*height:\s*8px;/,
  );
  expect(css).toMatch(/\.v2-project-scroll-frame::before\s*\{[^}]*top:\s*0;/);
  expect(css).toMatch(/\.v2-project-scroll-frame::after\s*\{[^}]*bottom:\s*0;/);
});

it("M-01: 退場中のドロワーの外枠・スクリム・全子孫を入力透過にする", () => {
  const css = readFileSync(resolve(import.meta.dirname, "app-frame.css"), "utf-8");
  // Vitest のDOM環境は座標のヒットテストをしない。実CSSのセレクターと
  // 下の実フレームの論理状態を対で固定し、fireEvent だけで透過を証明しない。
  expect(css).toMatch(
    /\.v2-menu-layer\[data-open="false"\],\s*\.v2-menu-layer\[data-open="false"\]\s+\*\s*\{[^}]*pointer-events:\s*none\s*!important\s*;/,
  );
});

function expectNoConversationScopeLabel(header: HTMLElement) {
  const top = within(header);
  expect(top.queryByTestId("frame-main-cross-ref-pill")).toBeNull();
  expect(header).not.toHaveTextContent("全プロジェクト横断参照");
  expect(header).not.toHaveTextContent("プロジェクト会話");
  expect(
    header.querySelector(".v2-topbar-pill, .v2-mobile-main-subtitle, .v2-mobile-main-subtitle-dot"),
  ).toBeNull();
}

describe("通常ルートのフレーム", () => {
  let engine: OutboxEngine;
  let age: number;
  let fail: boolean;
  let runnerRequestCount: number;

  beforeEach(async () => {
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
    // U-31: VM details have left the frame; the title dot and failure banner remain.
    // D-04: VM state is expressed via the dot tooltip, not duplicated text in topbar/summary.
    expect(within(frame).queryByText("VM 状態")).toBeNull();
    await waitFor(() => {
      expect(within(frame).getByTestId("frame-vm-status-dot")).toHaveAttribute(
        "aria-label",
        "VM オンライン",
      );
    });
    expect(within(sidebar).queryByText("オンライン")).toBeNull();
    expect(within(frame).queryByText("指揮官 Lv. 未取得")).toBeNull();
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
    const projectHeading = nav.getByRole("heading", { name: "プロジェクト" });
    expect(projectHeading).toBeVisible();
    const folder = projectHeading.querySelector("svg");
    expect(folder).toHaveAttribute("aria-hidden", "true");
    expect(folder).toHaveAttribute("width", "14");
    expect(folder).toHaveAttribute("height", "14");
    expect(nav.getByRole("region", { name: "プロジェクト" })).toBeVisible();
    expect(nav.getByTestId("project-item-p1")).not.toHaveTextContent("要対応 未取得");
    expect(nav.getByTestId("project-item-p1")).toHaveAccessibleName("案件A");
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

  it.each([390, 1440])("U-31: 固定ナビ・独立した一覧・設定フッター (%ipx)", async (px) => {
    vi.stubGlobal("innerWidth", px);
    mount();
    await screen.findByTestId("ui-v2-app-frame");
    if (px === 390) {
      const menu = screen.getByRole("button", { name: "メニューを開く" });
      expect(menu.querySelector("svg")).toHaveAttribute("stroke-width", "1.75");
      const search = screen.getByRole("button", { name: "検索" });
      expect(search).toBeDisabled();
      expect(search.querySelector("svg")).toHaveAttribute("stroke-width", "1.75");
      fireEvent.click(menu);
      expect(
        screen.getByRole("button", { name: "メニューを閉じる" }).querySelector("svg"),
      ).toHaveAttribute("stroke-width", "1.75");
    }
    const side =
      px === 390
        ? screen.getByRole("dialog", { name: "メニュー" })
        : screen.getByTestId("c1-sidebar");
    const scroll = within(side).getByTestId("frame-project-scroll");
    expect(await within(scroll).findByTestId("project-item-p1")).toBeVisible();
    // 「今日のタスク」は PC の主ナビだけ（ドロワーには増やさない。統合レビュー必須2）
    const fixedNames =
      px === 390 ? ["メイン会話", /^全スレッド/] : ["メイン会話", /^全スレッド/, "今日のタスク"];
    for (const name of fixedNames) {
      const navLink = within(side).getByRole("link", { name });
      expect(navLink.closest(".v2-nav-fixed")).not.toBeNull();
      expect(scroll).not.toContainElement(navLink);
    }
    if (px === 390) {
      expect(within(side).queryByRole("link", { name: "今日のタスク" })).toBeNull();
    }
    expect(scroll).not.toContainElement(within(side).getByTestId("frame-s12-create"));
    expect(scroll).not.toContainElement(
      within(side).getByRole("heading", { name: "プロジェクト" }),
    );
    const footer = side.lastElementChild;
    expect(footer?.tagName).toBe("FOOTER");
    expect(footer).toContainElement(within(side).getByRole("link", { name: "設定" }));
    expect(within(side).queryByTestId("frame-settings-badge")).toBeNull();
    expect(within(side).queryByText("VM 状態")).toBeNull();
    expect(within(side).queryByText("指揮官 Lv. 未取得")).toBeNull();
  });

  it("U-31: 圧縮したホストで左操作は中央ではなくレールに残る", async () => {
    mount();
    const frame = await screen.findByTestId("ui-v2-app-frame");
    Object.defineProperty(frame, "clientWidth", { configurable: true, value: 400 });
    fireEvent(window, new Event("resize"));
    const rail = within(frame).getByTestId("c1-sidebar");
    expect(rail).toHaveAttribute("data-rail", "true");
    expect(within(rail).getByRole("button", { name: "左ペインを再表示" })).toBeVisible();
    const bar = within(within(frame).getByTestId("c1-topbar"));
    expect(bar.queryByRole("button", { name: /^左ペイン/ })).toBeNull();
    expect(bar.getByRole("button", { name: "右ペインを再表示" })).toBeVisible();
    fireEvent.click(within(rail).getByRole("button", { name: "左ペインを再表示" }));
    expect(loadPanes().left.open).toBe(true);
    Object.defineProperty(frame, "clientWidth", { configurable: true, value: 1440 });
    fireEvent(window, new Event("resize"));
    expect(within(frame).getByTestId("c1-sidebar")).not.toHaveAttribute("data-rail");
  });

  it("D-01: PC左ペインを閉じると56pxミニレールになり、◧で展開状態に戻る", async () => {
    mount();
    const frame = await screen.findByTestId("ui-v2-app-frame");
    expect(await within(screen.getByTestId("c1-sidebar")).findByText("案件A")).toBeVisible();

    // 実DOMの直下の子を順に列と突き合わせる。中央に伸縮列がなければ失敗する。
    function expectColumns(rail: boolean, right: boolean) {
      const pane = within(frame);
      const cells: [HTMLElement, string][] = [
        [pane.getByTestId("c1-sidebar"), rail ? "56px" : "232px"],
      ];
      if (!rail) cells.push([pane.getByRole("separator", { name: "左ペインの幅" }), "10px"]);
      cells.push([pane.getByTestId("c1-work-area"), "minmax(0,1fr)"]);
      if (right) {
        cells.push([pane.getByRole("separator", { name: "右ペインの幅" }), "10px"]);
        cells.push([pane.getByRole("complementary", { name: "コンパニオン" }), "392px"]);
      }
      const tracks = frame.style.gridTemplateColumns
        .replace(/minmax\(0(?:px)?,\s*1fr\)/g, "minmax(0,1fr)")
        .trim()
        .split(/\s+/);
      expect(tracks).toEqual(cells.map(([, track]) => track));
      expect(frame.children).toHaveLength(tracks.length);
      cells.forEach(([child], i) => {
        expect(frame.children.item(i)).toBe(child);
      });
    }

    expectColumns(false, true);
    fireEvent.click(screen.getByRole("button", { name: "左ペインを閉じる" }));
    expect(loadPanes().left.open).toBe(false);

    const rail = screen.getByTestId("c1-sidebar");
    expect(rail).toHaveAttribute("data-rail", "true");
    expect(rail).toHaveClass("v2-side-rail");
    expectColumns(true, true);
    expect(screen.queryByRole("separator", { name: "左ペインの幅" })).toBeNull();
    expect(
      within(screen.getByTestId("c1-topbar")).queryByRole("button", { name: /^左ペイン/ }),
    ).toBeNull();

    // レールではテキスト見出し・ステータス折りたたみ・作成ボタンを出さない
    expect(within(rail).queryByText("AIチャット")).toBeNull();
    expect(within(rail).queryByRole("heading")).toBeNull();
    expect(within(rail).queryByText("指揮官 Lv. 未取得")).toBeNull();
    expect(within(rail).queryByText("VM 状態")).toBeNull();
    expect(within(rail).queryByTestId("frame-s12-create")).toBeNull();

    // アイコンのみ＋ツールチップ
    expect(within(rail).getByRole("link", { name: "メイン会話" })).toHaveAttribute(
      "title",
      "メイン会話",
    );
    expect(within(rail).getByRole("link", { name: "全スレッド" })).toHaveAttribute(
      "title",
      "全スレッド",
    );
    expect(within(rail).getByRole("link", { name: "今日のタスク" })).toHaveAttribute(
      "title",
      "今日のタスク",
    );
    expect(within(rail).getByRole("link", { name: "設定" })).toHaveAttribute("title", "設定");
    const railProject = within(rail).getByTestId("project-item-p1");
    expect(railProject).toHaveAttribute("title", "案件A");
    expect(railProject).toHaveTextContent("");

    // ◧ で従来幅へ戻る
    const expand = within(rail).getByRole("button", { name: "左ペインを再表示" });
    expect(expand).toHaveFocus();
    fireEvent.click(expand);
    expect(loadPanes().left.open).toBe(true);
    expect(screen.getByTestId("c1-sidebar")).not.toHaveAttribute("data-rail");
    expect(screen.getByRole("separator", { name: "左ペインの幅" })).toBeInTheDocument();
    expect(
      within(screen.getByTestId("c1-sidebar")).getByRole("heading", { name: "プロジェクト" }),
    ).toBeVisible();
    expect(within(screen.getByTestId("c1-sidebar")).queryByText("VM 状態")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "右ペインを閉じる" }));
    expectColumns(false, false);
    fireEvent.click(screen.getByRole("button", { name: "左ペインを閉じる" }));
    expectColumns(true, false);
  });

  it("PCのメイン会話ではタイトルを残し横断参照ピルを表示しない", async () => {
    mount();
    const header = await screen.findByTestId("c1-topbar");
    const top = within(header);
    expect(top.getByRole("heading", { name: "メイン会話", level: 1 })).toBeVisible();
    expectNoConversationScopeLabel(header);
    expect(top.queryByRole("button", { name: /^スレッド一覧 進行中/ })).toBeNull();
    expect(top.queryByRole("button", { name: "検索" })).toBeNull();
  });

  it.each([390, 959])(
    "モバイルのメイン会話は副題を出さずタイトルとVM状態を保つ (%spx)",
    async (px) => {
      vi.stubGlobal("innerWidth", px);
      const router = mount();
      const header = await screen.findByTestId("c1-topbar");
      const top = within(header);
      const title = top.getByRole("heading", { name: "メイン会話", level: 1 });
      // U-11: VMドットは見出し名に混ざらず、独立した img としてラベルを持つ
      const vmDot = top.getByTestId("frame-vm-status-dot");
      expect(vmDot).toHaveAttribute("role", "img");
      expect(vmDot.getAttribute("aria-label")).toMatch(/^VM/);
      expect(title.parentElement).toHaveClass("v2-mobile-main-title");
      expectNoConversationScopeLabel(header);

      const thread = top.getByRole("button", { name: "スレッド一覧 進行中 未確認" });
      expect(within(thread).queryByTestId("frame-thread-count-badge")).toBeNull();
      const search = top.getByRole("button", { name: "検索" });
      expect(search).toBeDisabled();
      fireEvent.click(search);
      expect(router.state.location.pathname).toBe("/");
      expect(thread.nextElementSibling).toBe(search);
      fireEvent.click(thread);
      expect(await screen.findByLabelText("スレッドパネル")).toBeInTheDocument();
    },
  );

  it.each([390, 1440])("メイン会話以外では横断参照を表示しない (%spx)", async (px) => {
    vi.stubGlobal("innerWidth", px);
    mount("/tasks");
    await screen.findByTestId("ui-v2-app-frame");
    const top = within(screen.getByTestId("c1-topbar"));
    expect(top.queryByTestId("frame-main-cross-ref-pill")).toBeNull();
    expect(top.queryByRole("button", { name: /^スレッド一覧 進行中/ })).toBeNull();
    expect(top.queryByRole("button", { name: "検索" })).toBeNull();
  });

  it.each([
    ["/", true],
    ["/projects/p1", true],
    ["/projects/p1?tab=documents", true],
    ["/documents/unaffiliated", true],
    ["/documents/d1", true],
    ["/tasks", false],
    ["/projects/p1?tab=board", false],
    ["/threads", false],
    ["/settings", false],
  ] as const)(
    "モバイルの main 余白解除は会話・ノート画面のみ適用する (%s => %s)",
    async (path, flush) => {
      vi.stubGlobal("innerWidth", 390);
      mount(path);
      const frame = await screen.findByTestId("ui-v2-app-frame");
      const main = within(frame).getByRole("main");
      expect(main).toHaveClass("p-[var(--density-frame-padding)]");
      if (flush) {
        expect(main).toHaveClass("max-[959px]:px-0", "max-[959px]:pb-0");
      } else {
        expect(main).not.toHaveClass("max-[959px]:px-0");
        expect(main).not.toHaveClass("max-[959px]:pb-0");
      }
    },
  );

  it("プロジェクト内の activeTab が replies/board のときは main のモバイル余白を保つ", async () => {
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 959px)",
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    const pid = "p-tab-test";
    // D-08 以後はビュー切替の手動選択が無く、作業領域の実測幅でペイン構成を自動判定する。
    // jsdom では幅が測れず（0）初期値＝ペイン閾値のままになるため、実機 390px と同じ
    // 単独表示の条件にするには実測幅 390 を返す必要がある。
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 390, 844),
    );
    conversationSessionStore.setActiveTab(pid, "replies");
    try {
      mount(`/projects/${pid}`);
      const frame = await screen.findByTestId("ui-v2-app-frame");
      const main = within(frame).getByRole("main");
      expect(main).not.toHaveClass("max-[959px]:px-0");
      expect(main).not.toHaveClass("max-[959px]:pb-0");

      act(() => {
        conversationSessionStore.setActiveTab(pid, "board");
      });
      expect(main).not.toHaveClass("max-[959px]:px-0");
      expect(main).not.toHaveClass("max-[959px]:pb-0");

      act(() => {
        conversationSessionStore.setActiveTab(pid, "conversation");
      });
      expect(main).toHaveClass("max-[959px]:px-0", "max-[959px]:pb-0");

      act(() => {
        conversationSessionStore.setActiveTab(pid, "documents");
      });
      expect(main).toHaveClass("max-[959px]:px-0", "max-[959px]:pb-0");
    } finally {
      conversationSessionStore.setActiveTab(pid, "conversation");
    }
  });

  it("v2 からログインに移ると外枠を外す", async () => {
    const router = mount();
    await screen.findByTestId("ui-v2-app-frame");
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
    expect(within(bottom).getByRole("button", { name: "会話" })).toBeVisible();
    expect(within(bottom).getByRole("link", { name: "タスク" })).toBeVisible();
    expect(within(bottom).getByRole("button", { name: "ボード" })).toBeVisible();
    expect(within(bottom).getByRole("button", { name: "ノート" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "メニューを開く" }));
    const drawer = screen.getByRole("dialog", { name: "メニュー" });
    expect(screen.queryByTestId("c1-bottomnav")).toBeNull();
    // 再照合修正（2026-12-27）: ドロワーは正本 U-14/U-15 の形（送信箱行と利用モード切替は置かない）
    expect(within(drawer).queryByRole("link", { name: "送信箱" })).toBeNull();
    expect(within(drawer).queryByText("利用モード（表示選択のみ）")).toBeNull();
    expect(within(drawer).getByRole("link", { name: "設定" })).toBeVisible();
    expect(within(drawer).getByText("AIチャット")).toBeVisible();
    const project = await within(drawer).findByTestId("project-item-p1");
    expect(project).not.toHaveTextContent("要対応 未取得");
    expect(project).toHaveAccessibleName("案件A");
    fireEvent.click(project);
    expect(await screen.findByTestId("android-project-title-button")).toHaveTextContent("案件A");
    const header = screen.getByTestId("c1-topbar");
    const top = within(header);
    expectNoConversationScopeLabel(header);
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

  it("M-01: 退場を描画だけ保持し、再開後は旧終了通知で表示を戻さない", {
    timeout: 60000,
  }, async () => {
    vi.stubGlobal("innerWidth", 390);
    mount();
    await screen.findByTestId("ui-v2-app-frame");
    const trigger = screen.getByRole("button", { name: "メニューを開く" });
    fireEvent.click(trigger);
    const drawer = screen.getByRole("dialog", { name: "メニュー" });
    const layer = drawer.parentElement;
    if (!layer) throw new Error("drawer layer missing");
    const scrim = layer.querySelector<HTMLButtonElement>(".v2-menu-scrim");
    if (!scrim) throw new Error("drawer scrim missing");
    expect(scrim).toHaveAttribute("aria-label", "背景を押してメニューを閉じる");
    expect(layer).toHaveAttribute("data-open", "true");
    expect(layer).toHaveAttribute("data-shown", "true");
    expect(layer).not.toHaveAttribute("inert");
    expect(drawer).toHaveAttribute("aria-modal", "true");
    expect(scrim).toBeEnabled();

    // 実時間を待つ代わりに、その閉操作から待たれる二本の終了通知を制御する。
    let panelDone!: () => void;
    let scrimDone!: () => void;
    const panelExit = new Promise<void>((resolve) => {
      panelDone = resolve;
    });
    const scrimExit = new Promise<void>((resolve) => {
      scrimDone = resolve;
    });
    Object.defineProperty(drawer, "getAnimations", {
      configurable: true,
      value: () => [{ finished: panelExit }],
    });
    Object.defineProperty(scrim, "getAnimations", {
      configurable: true,
      value: () => [{ finished: scrimExit }],
    });

    fireEvent.click(within(drawer).getByRole("button", { name: "メニューを閉じる" }));
    expect(layer).toBeInTheDocument();
    expect(layer).toHaveAttribute("data-open", "false"); // CSS透過条件
    expect(layer).toHaveAttribute("data-shown", "false");
    expect(layer).toHaveAttribute("inert");
    expect(layer).toHaveAttribute("aria-hidden", "true");
    expect(drawer).toHaveAttribute("inert");
    expect(scrim).toBeDisabled();
    expect(screen.queryByRole("dialog", { name: "メニュー" })).toBeNull();
    expect(screen.getByRole("button", { name: "メニューを開く" })).toBeEnabled();
    expect(screen.getByTestId("c1-bottomnav")).toBeInTheDocument();

    // パネルのみ終了してもスクリムの終了までは描画保持。
    await act(async () => {
      panelDone();
    });
    expect(layer).toBeInTheDocument();
    // 退場途中に背後のトリガーを1回押し、同じ保持層が再び操作可能になる。
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "メニュー" })).toBe(drawer);
    expect(layer).toHaveAttribute("data-open", "true");
    expect(layer).toHaveAttribute("data-shown", "true");
    expect(layer).not.toHaveAttribute("inert");
    expect(layer).not.toHaveAttribute("aria-hidden");
    expect(drawer).not.toHaveAttribute("inert");
    expect(drawer).toHaveAttribute("aria-modal", "true");
    expect(scrim).toBeEnabled();

    // 古い Promise が完了しても再開中の data-shown が一瞬 false に戻らない。
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(layer, {
      attributes: true,
      attributeFilter: ["data-shown"],
      attributeOldValue: true,
    });
    try {
      await act(async () => {
        scrimDone();
      });
      changes.push(...observer.takeRecords());
      expect(changes).toHaveLength(0);
      expect(screen.getByRole("dialog", { name: "メニュー" })).toBe(drawer);
      expect(layer).toHaveAttribute("data-shown", "true");
    } finally {
      observer.disconnect();
    }

    let newPanelDone!: () => void;
    let newScrimDone!: () => void;
    const newPanelExit = new Promise<void>((resolve) => {
      newPanelDone = resolve;
    });
    const newScrimExit = new Promise<void>((resolve) => {
      newScrimDone = resolve;
    });
    Object.defineProperty(drawer, "getAnimations", {
      configurable: true,
      value: () => [{ finished: newPanelExit }],
    });
    Object.defineProperty(scrim, "getAnimations", {
      configurable: true,
      value: () => [{ finished: newScrimExit }],
    });
    // 開いている間のスクリムで閉じる経路も維持。今回は本当に退出完了する。
    fireEvent.click(scrim);
    expect(layer).toHaveAttribute("data-open", "false");
    expect(layer).toBeInTheDocument();
    await act(async () => {
      newPanelDone();
    });
    expect(layer).toBeInTheDocument();
    await act(async () => {
      newScrimDone();
    });
    expect(layer).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "メニューを開く" })).toBeEnabled();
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
    const settings = within(screen.getByTestId("c1-sidebar")).getByRole("link", { name: /^設定/ });
    expect(within(settings).getByTestId("frame-settings-badge")).toBeVisible();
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
    const settings = within(screen.getByTestId("c1-sidebar")).getByRole("link", { name: /^設定/ });
    expect(within(settings).getByTestId("frame-settings-badge")).toBeVisible();
    expect(screen.queryByTestId("auth-paused-banner")).toBeNull();
  });

  it("VMの応答途絶を帯で知らせ、取得失敗時は履歴として示す", async () => {
    age = 480;
    mount();
    expect(await screen.findByText(/実行側VMがオフラインです/)).toBeVisible();
    fail = true;
    fireEvent(window, new Event("online"));
    expect(await screen.findByText(/最新状態の取得に失敗/)).toBeVisible();
    expect(screen.queryByText("前回 オフライン")).toBeNull();
    expect(screen.getByTestId("frame-vm-status-dot")).toHaveAttribute(
      "aria-label",
      "前回確認：VM オフライン（最新状態は未取得）",
    );

    const frame = screen.getByTestId("ui-v2-app-frame");
    const banners = screen.getByTestId("c1-banners");
    expect(within(frame).queryByText("稼働情報の詳細")).toBeNull();
    expect(within(frame).queryByText("VM 状態")).toBeNull();

    const retry = await screen.findByRole("button", { name: "再試行" });
    expect(retry).toBeEnabled();
    expect(banners).toContainElement(retry);
    expect(frame.querySelectorAll("button.v2-status-retry")).toHaveLength(1);
    expect(
      within(screen.getByTestId("c1-sidebar")).queryByRole("button", { name: "再試行" }),
    ).toBeNull();

    const beforeRetry = runnerRequestCount;
    fail = false;
    age = 1;
    fireEvent.click(retry);

    await waitFor(() => {
      expect(screen.queryByText(/最新状態の取得に失敗/)).not.toBeInTheDocument();
      expect(screen.getByTestId("frame-vm-status-dot")).toHaveAttribute(
        "aria-label",
        "VM オンライン",
      );
      expect(within(frame).queryByText("稼働情報の詳細")).toBeNull();
    });
    expect(runnerRequestCount - beforeRetry).toBe(1);
    expect(frame.querySelectorAll("button.v2-status-retry")).toHaveLength(0);
    expect(within(banners).queryByRole("button", { name: "再試行" })).not.toBeInTheDocument();
  });

  it("ルートがプロジェクトBのとき、AのdisplayMembersは出ずBの公開後にBの参加者が出る", async () => {
    const memberA = {
      id: "m-a",
      name: "メンバーA",
      role_title: "担当A",
      icon_preset_id: null,
      theme_color: null,
      is_archived: 0,
    };
    const memberB = {
      id: "m-b",
      name: "メンバーB",
      role_title: "担当B",
      icon_preset_id: null,
      theme_color: null,
      is_archived: 0,
    };
    let releaseP2Members!: (payload: unknown) => void;
    let p2MembersRequested = false;
    const p2MembersGate = new Promise<unknown>((resolve) => {
      releaseP2Members = resolve;
    });
    const makeStream = (id: string, title: string) => ({
      id: `conv-${id}`,
      scope_type: "project_stream",
      project_id: id,
      parent_conversation_id: null,
      root_message_id: null,
      title,
      reply_count: 0,
      last_server_seq: 0,
      last_turn_seq: 0,
      last_message_at: null,
      is_archived: 0,
      created_at: "2026-12-26T00:00:00.000Z",
      updated_at: "2026-12-26T00:00:00.000Z",
      project_status: "active",
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/runner/status")) {
        return Response.json({
          judged_at: new Date().toISOString(),
          online_window_sec: 150,
          runners: [],
        });
      }
      if (url.includes("/providers")) return Response.json({ providers: [{ is_enabled: 1 }] });
      if (url.includes("/projects?")) {
        return Response.json({
          projects: [
            { id: "p1", name: "案件A", status: "active", sort_order: 1 },
            { id: "p2", name: "案件B", status: "active", sort_order: 2 },
          ],
        });
      }
      if (url.includes("/api/v1/conversations?")) {
        const pid = new URL(url, "http://localhost").searchParams.get("project_id");
        if (pid === "p1") return Response.json({ conversations: [makeStream("p1", "案件A")] });
        if (pid === "p2") return Response.json({ conversations: [makeStream("p2", "案件B")] });
        return Response.json({ conversations: [] });
      }
      if (url.includes("/api/v1/members?")) {
        return Response.json({ members: [memberA, memberB] });
      }
      if (url.includes("/api/v1/projects/p1/members")) {
        return Response.json({
          assignments: [
            { id: "a-a", project_id: "p1", member_id: "m-a", is_active: 1, member: memberA },
          ],
        });
      }
      if (url.includes("/api/v1/projects/p2/members")) {
        p2MembersRequested = true;
        // 保留はゲートで表し、応答は呼び出しごとに新しい Response を作る
        // （同一 Response を複数取得で共有すると本文が二重消費になるため）。
        return p2MembersGate.then((payload) => Response.json(payload));
      }
      return new Response(null, { status: 404 });
    });

    const router = mount("/projects/p1");
    await screen.findByTestId("project-member-stack");
    await waitFor(
      () => {
        const stackA = screen.getByTestId("project-member-stack");
        expect(stackA).not.toHaveTextContent("＋");
        expect(stackA).toHaveTextContent("メ");
      },
      { timeout: 15000 },
    );
    fireEvent.click(screen.getByTestId("project-member-stack"));
    const dialogA = await screen.findByRole("dialog", { name: "参加メンバー（1人）" });
    expect(within(dialogA).getByText("メンバーA")).toBeVisible();
    // 再照合修正（2026-12-27）: ポップオーバーに閉じるボタンは無く、Esc で閉じる
    fireEvent.keyDown(document, { key: "Escape" });

    await act(async () => {
      await router.navigate({ to: "/projects/$projectId", params: { projectId: "p2" } });
    });
    await waitFor(() => expect(p2MembersRequested).toBe(true));

    fireEvent.click(screen.getByTestId("project-member-stack"));
    const dialogPending = screen.getByRole("dialog", { name: "参加メンバー" });
    expect(within(dialogPending).getByText("表示できる参加メンバーがありません")).toBeVisible();
    expect(within(dialogPending).queryByText("メンバーA")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    await act(async () => {
      releaseP2Members({
        assignments: [
          { id: "a-b", project_id: "p2", member_id: "m-b", is_active: 1, member: memberB },
        ],
      });
    });

    await waitFor(
      () => {
        const stackB = screen.getByTestId("project-member-stack");
        expect(stackB).not.toHaveTextContent("＋");
        expect(stackB).toHaveTextContent("メ");
      },
      { timeout: 15000 },
    );
    fireEvent.click(screen.getByTestId("project-member-stack"));
    const dialogB = await screen.findByRole("dialog", { name: "参加メンバー（1人）" });
    expect(within(dialogB).getByText("メンバーB")).toBeVisible();
    expect(within(dialogB).queryByText("メンバーA")).toBeNull();
  }, 30000);

  it("参加者0人でもヘッダーのメンバー入口が存在し、開くと編成するボタンが押せる", async () => {
    let emptyMembersRequested = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/runner/status")) {
        return Response.json({
          judged_at: new Date().toISOString(),
          online_window_sec: 150,
          runners: [],
        });
      }
      if (url.includes("/providers")) return Response.json({ providers: [{ is_enabled: 1 }] });
      if (url.includes("/projects?")) {
        return Response.json({
          projects: [{ id: "p-empty", name: "空案件", status: "active", sort_order: 1 }],
        });
      }
      if (url.includes("/api/v1/conversations?")) {
        return Response.json({
          conversations: [
            {
              id: "conv-p-empty",
              scope_type: "project_stream",
              project_id: "p-empty",
              parent_conversation_id: null,
              root_message_id: null,
              title: "空案件",
              reply_count: 0,
              last_server_seq: 0,
              last_turn_seq: 0,
              last_message_at: null,
              is_archived: 0,
              created_at: "2026-12-26T00:00:00.000Z",
              updated_at: "2026-12-26T00:00:00.000Z",
              project_status: "active",
            },
          ],
        });
      }
      if (url.includes("/api/v1/members?")) {
        return Response.json({ members: [] });
      }
      if (url.includes("/api/v1/projects/p-empty/members")) {
        emptyMembersRequested = true;
        return Response.json({ assignments: [] });
      }
      return new Response(null, { status: 404 });
    });

    mount("/projects/p-empty");
    await waitFor(() => expect(emptyMembersRequested).toBe(true));

    const stack = await screen.findByTestId("project-member-stack");
    expect(stack).toHaveAttribute("aria-label", "参加メンバー");
    fireEvent.click(stack);

    const dialog = screen.getByRole("dialog", { name: "参加メンバー" });
    expect(within(dialog).getByText("表示できる参加メンバーがありません")).toBeVisible();

    const composeButton = within(dialog).getByRole("button", { name: "編成する" });
    expect(composeButton).toBeEnabled();
    fireEvent.click(composeButton);
    expect(conversationSessionStore.getWorkspaceState("p-empty").activeTab).toBe("members");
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
it("A17: the v2 frame uses the display-only brand in the fallback", () => {
  const frame = readFileSync(resolve(import.meta.dirname, "app-frame.tsx"), "utf-8");
  const displayName = readFileSync(resolve(import.meta.dirname, "../display-name.ts"), "utf-8");
  expect(displayName).toContain('export const APP_DISPLAY_NAME = "AIチャット"');
  expect(frame).toContain(": APP_DISPLAY_NAME;");
  expect(frame).not.toContain("APP_NAME");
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
      // D-17: 絵文字でなく線アイコン（svg）のみで、件数テキストは出ない
      expect(button.querySelector("svg")).not.toBeNull();
      expect(button).toHaveTextContent(/^$/);
    }
    expect(button).toHaveAttribute("title", "2026-12-25T00:00:00Z");
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

it("mobile title keeps its available width and the thread badge consumes no column", () => {
  const css = readFileSync(resolve(import.meta.dirname, "app-frame.css"), "utf-8");
  const rule = (selector: string) => css.slice(css.indexOf(selector + " {")).split("}")[0];
  expect(rule(".v2-mobile-main-title")).toContain("flex-direction: column");
  expect(rule(".v2-mobile-main-title")).toContain("min-width: 0");
  expect(rule(".v2-mobile-main-title")).toContain("flex: 1 1 0%");
  for (const selector of [
    ".v2-topbar-pill",
    ".v2-mobile-main-subtitle",
    ".v2-mobile-main-subtitle-dot",
  ]) {
    expect(css).not.toContain(selector + " {");
  }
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
