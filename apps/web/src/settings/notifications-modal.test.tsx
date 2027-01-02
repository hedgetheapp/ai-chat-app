import "fake-indexeddb/auto";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InMemoryBroadcastBus, InMemoryLockManager, OutboxEngine } from "../lib/outbox";
import { createAppRouter } from "../router";

let desktop = true;
let engine: OutboxEngine;
beforeEach(async () => {
  desktop = true;
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query.includes("min-width: 960px") && desktop,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
  engine = new OutboxEngine({
    dbName: `notifications-modal-${Math.random()}`,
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
function mount() {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ["/settings/notifications"] }),
    outboxEngine: engine,
  });
  render(<RouterProvider router={router} />);
  return router;
}
it.each(["close", "cancel"])("returns to chat via %s on desktop", async (method) => {
  const router = mount();
  const panel = await screen.findByRole("dialog", { name: "設定" }, { timeout: 10000 });
  if (method === "close") fireEvent.click(screen.getByRole("button", { name: "設定を閉じる" }));
  else fireEvent(panel, new Event("cancel", { cancelable: true }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
});
it("uses the full-page detail rather than a modal at phone width", async () => {
  desktop = false;
  mount();
  await screen.findByRole("region", { name: "通知対象" }, { timeout: 10000 });
  expect(screen.queryByRole("dialog", { name: "設定" })).toBeNull();
  expect(screen.queryByRole("button", { name: "設定を閉じる" })).toBeNull();
});
