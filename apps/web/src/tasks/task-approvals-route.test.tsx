// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { InMemoryBroadcastBus, InMemoryLockManager, OutboxEngine } from "../lib/outbox";
import { createAppRouter } from "../router";

const at = "2026-12-27T00:00:00Z";
const selected = ["waiting_approval", "manual_review", "unresumable"];
function board(id: string, states: string[], partial: string) {
  function group(name: string, statuses: string[]) {
    const cards = statuses.map((status, i) => ({
      card_type: "job",
      card_key: id + ":" + name + i,
      member_id: "m",
      group: name,
      status,
      status_label: status,
      title: "job",
      created_at: at,
      updated_at: at,
      linked_tasks: [],
      related_notes: [],
    }));
    const gap = name === "awaiting_action" && id === "b";
    const hasMore = gap && partial === "more";
    const omitted = gap && partial === "omitted" ? 1 : 0;
    return {
      cards,
      total_count: cards.length + omitted,
      omitted_count: omitted,
      has_more: hasMore,
      next_cursor: hasMore ? "next" : null,
    };
  }
  return {
    project: { id, name: id, status: "active" },
    generated_at: at,
    action_required_total: 99,
    columns: [
      {
        member_id: "m",
        name: "M",
        is_history_column: false,
        is_active_assignment: true,
        is_archived: false,
        effective_settings: {},
        growth: {},
        action_required_count: 99,
        groups: {
          awaiting_action: group("awaiting_action", states),
          failed: group("failed", ["failed"]),
          working: group("working", []),
          waiting: group("waiting", []),
          completed: { ...group("completed", []), window_days: 7, older_count: 0 },
        },
      },
    ],
  };
}
let engine: OutboxEngine | undefined;
afterEach(() => {
  cleanup();
  engine?.stop();
  vi.unstubAllGlobals();
});
async function start(initial: "empty" | "several") {
  const requested: string[] = [],
    writes: string[] = [],
    pages: string[] = [];
  let partial = "";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if ((init?.method ?? "GET") !== "GET") writes.push(url);
      if (url === "/api/v1/projects") {
        if (partial === "projects") return Response.json({}, { status: 503 });
        return Response.json({ projects: ["a", "b"].map((id) => ({ id, name: id })) });
      }
      const match = /^\/api\/v1\/projects\/([ab])\/board$/.exec(url);
      if (match?.[1]) {
        const id = match[1];
        requested.push(id);
        if (id === "b" && partial === "failed") return Response.json({}, { status: 503 });
        return Response.json(
          board(
            id,
            initial === "empty" ? [] : id === "a" ? selected.slice(0, 2) : selected.slice(2),
            partial,
          ),
        );
      }
      if (url.endsWith("/undated")) return Response.json({ tasks: [], has_any_tasks: false });
      if (url.includes("/tasks/dates/"))
        return Response.json({ date: url.split("/").at(-1), tasks: [], list_version: 1 });
      if (url.includes("/board/cards")) pages.push(url);
      return Response.json({}, { status: 404 });
    }),
  );
  engine = new OutboxEngine({
    dbName: "cab1-" + Math.random(),
    lockManager: new InMemoryLockManager(),
    broadcastChannel: new InMemoryBroadcastBus().createChannel(),
    transport: { sendMessage: async () => ({ status: 503, body: {} }) },
  });
  await engine.start();
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ["/tasks"] }),
    outboxEngine: engine,
  });
  render(<RouterProvider router={router} />);
  return {
    requested,
    writes,
    pages,
    change: (next: string) => {
      partial = next;
      fireEvent.focus(window);
    },
  };
}
it("real /tasks: all projects complete, no awaiting_action cards gives 0 despite failed cards", async () => {
  const { requested, writes } = await start("empty");
  expect(await screen.findByText("確認：0件")).toBeVisible();
  expect(new Set(requested)).toEqual(new Set(["a", "b"]));
  expect(writes).toEqual([]);
});
it("real /tasks: three awaiting_action states, two projects; links target boards without writing", async () => {
  const { writes } = await start("several");
  await screen.findByText("確認：3件");
  const panel = within(screen.getByRole("complementary", { name: "AIからの確認待ち" }));
  fireEvent.click(panel.getByRole("button", { name: /ボードで確認/ }));
  for (const id of ["a", "b"])
    expect(panel.getByRole("link", { name: id }).getAttribute("href")).toMatch(
      new RegExp("/projects/" + id + "\\?tab=board"),
    );
  expect(writes).toEqual([]);
});
it.each(["failed", "more", "omitted", "projects"])(
  "real /tasks: %s invalidates a previously complete result, then recovers",
  async (reason) => {
    const state = await start("several");
    await screen.findByText("確認：3件");
    const before = state.requested.length;
    await act(async () => {
      state.change(reason);
    });
    if (reason === "projects") await screen.findByRole("button", { name: "所属を再取得" });
    else await waitFor(() => expect(state.requested.length).toBeGreaterThanOrEqual(before + 2));
    expect(screen.getByText("確認：未確認")).toBeVisible();
    expect(screen.queryByText("確認：0件")).toBeNull();
    await act(async () => {
      state.change("");
    });
    expect(await screen.findByText("確認：3件")).toBeVisible();
    expect(state.writes).toEqual([]);
    expect(state.pages).toEqual([]);
  },
);
