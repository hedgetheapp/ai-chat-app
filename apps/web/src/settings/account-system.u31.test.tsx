import "fake-indexeddb/auto";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shortLocalTime } from "../frame/v2/app-status";
import { InMemoryBroadcastBus, InMemoryLockManager, OutboxEngine } from "../lib/outbox";
import { createAppRouter } from "../router";

describe("U-31 アカウントの稼働情報", () => {
  let engine: OutboxEngine;
  let fail: boolean;
  let attempts: number;
  let heartbeat: string;

  beforeEach(async () => {
    vi.stubGlobal("innerWidth", 390);
    heartbeat = new Date(Date.now() - 1000).toISOString();
    fail = false;
    attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/runner/status")) {
        attempts++;
        if (fail) return new Response(null, { status: 503 });
        return Response.json({
          judged_at: new Date().toISOString(),
          online_window_sec: 150,
          runners: [
            { runner_id: "r1", host_label: "vm", last_heartbeat_at: heartbeat, age_sec: 1 },
          ],
        });
      }
      if (url.includes("/providers")) return Response.json({ providers: [{ is_enabled: 1 }] });
      if (url.includes("/projects?")) return Response.json({ projects: [] });
      if (url.includes("/api/auth/get-session")) {
        return Response.json({ user: { name: "利用者", email: "test@example.invalid" } });
      }
      return new Response(null, { status: 404 });
    });
    engine = new OutboxEngine({
      dbName: `u31-system-${Math.random()}`,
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
    vi.unstubAllGlobals();
  });
  function mount(path: string) {
    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: [path] }),
      outboxEngine: engine,
    });
    render(<RouterProvider router={router} />);
    return router;
  }
  it("設定トップの最後の行からアカウント末尾の閉じたシステム節へ遷移する", {
    timeout: 60000,
  }, async () => {
    const router = mount("/settings");
    const list = await screen.findByTestId("settings-category-list", undefined, {
      timeout: 20000,
    });
    const nav = within(list).getByRole("navigation", { name: "設定ナビゲーション" });
    const link = within(nav).getByRole("link", { name: "稼働情報" });
    expect(nav.lastElementChild).toBe(link);
    expect(link).toHaveAttribute("href", "/settings/account#account-system");
    fireEvent.click(link);
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/account"));
    const section = await screen.findByRole("region", { name: "システム" }, { timeout: 20000 });
    expect(section.id).toBe("account-system");
    expect(section.parentElement?.lastElementChild).toBe(section);
    const fold = within(section).getByRole("button", { name: /実行側 VM/ });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(within(section).queryByRole("button", { name: "再試行" })).toBeNull();
    await waitFor(() =>
      expect(fold).toHaveTextContent(`オンライン ・ 最終応答 ${shortLocalTime(heartbeat)}`),
    );
    fireEvent.click(fold);
    expect(fold).toHaveAttribute("aria-expanded", "true");
    const detail = section.querySelector("#account-system-details");
    if (!(detail instanceof HTMLElement)) throw new Error("system details missing");
    expect(detail).toBeVisible();
    expect(detail).toHaveTextContent("最終応答");
    expect(detail).toHaveTextContent("最終取得");
    const before = attempts;
    fireEvent.click(within(detail).getByRole("button", { name: "再試行" }));
    await waitFor(() => expect(attempts).toBe(before + 1));
    fireEvent.click(fold);
    expect(within(section).queryByRole("button", { name: "再試行" })).toBeNull();
  });
  it("初回失敗は未取得、再試行で取得した後の失敗は前回確認と区別する", {
    timeout: 60000,
  }, async () => {
    fail = true;
    mount("/settings/account");
    const section = await screen.findByRole("region", { name: "システム" }, { timeout: 20000 });
    const fold = within(section).getByRole("button", { name: /実行側 VM/ });
    await within(await screen.findByTestId("c1-banners")).findByText(/最新状態の取得に失敗/);
    expect(fold).toHaveTextContent("未取得 ・ 最終応答 未取得");
    fireEvent.click(fold);
    fail = false;
    fireEvent.click(within(section).getByRole("button", { name: "再試行" }));
    await waitFor(() =>
      expect(fold).toHaveTextContent(`オンライン ・ 最終応答 ${shortLocalTime(heartbeat)}`),
    );
    fail = true;
    fireEvent.click(within(section).getByRole("button", { name: "再試行" }));
    await waitFor(() =>
      expect(fold).toHaveTextContent(
        `前回確認：オンライン ・ 最終応答 ${shortLocalTime(heartbeat)}`,
      ),
    );
    expect(
      await within(screen.getByTestId("c1-banners")).findByText(/最新状態の取得に失敗/),
    ).toBeVisible();
  });
});
