import "fake-indexeddb/auto";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InMemoryBroadcastBus, InMemoryLockManager, OutboxEngine } from "../lib/outbox";
import { createAppRouter } from "../router";

const now = "2027-01-01T00:00:00Z";
vi.mock("./disable-api", async (original) => ({
  ...(await original<typeof import("./disable-api")>()),
  getSnapshot: async () => ({
    subject: {
      kind: "providers",
      names: [],
      item: {
        id: "example-provider",
        display_name: "接続A",
        is_enabled: 1,
        updated_at: now,
        member_count: 0,
      },
    },
    protection: {
      counts: { queued: 1, working: 0 },
      jobs: [
        {
          id: "protected-job",
          title: "保護対象",
          target_member_name: "担当A",
          project_name: null,
          status: "queued",
          created_at: now,
          started_at: null,
        },
      ],
    },
  }),
}));

let desktop = true;
let engine: OutboxEngine;
let jobReads = 0;
const listeners = new Map<(event: { matches: boolean; media: string }) => void, string>();
function matches(query: string) {
  if (query.includes("prefers-reduced-motion: reduce")) return true;
  const min = /min-width:\s*(\d+)px/.exec(query)?.[1];
  if (min) return window.innerWidth >= Number(min);
  if (query.includes("max-width: 959px")) return !desktop;
  return false;
}
const dialogProto = HTMLDialogElement.prototype;
const showDescriptor = Object.getOwnPropertyDescriptor(dialogProto, "showModal");
const closeDescriptor = Object.getOwnPropertyDescriptor(dialogProto, "close");
function conversation(project: string | null) {
  return {
    id: project ? "project-chat" : "main-chat",
    scope_type: project ? "project_stream" : "main",
    project_id: project,
    parent_conversation_id: null,
    root_message_id: null,
    title: project ? "PJ会話" : "メイン会話",
    reply_count: 0,
    last_server_seq: 1,
    last_turn_seq: 1,
    last_message_at: now,
    is_archived: 0,
    created_at: now,
    updated_at: now,
    project_status: project ? "active" : null,
    project_is_archived: false,
  };
}
beforeEach(async () => {
  desktop = true;
  jobReads = 0;
  listeners.clear();
  sessionStorage.clear();
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    get matches() {
      return matches(query);
    },
    addEventListener: (
      _type: string,
      listener: (event: { matches: boolean; media: string }) => void,
    ) => listeners.set(listener, query),
    removeEventListener: (
      _type: string,
      listener: (event: { matches: boolean; media: string }) => void,
    ) => listeners.delete(listener),
  }));
  // JSDOM has no browser top layer. Track native showModal/close, not CSS or
  // the mere existence of a dialog element, to assert that it is released.
  Object.defineProperty(dialogProto, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      if (this.open) throw new Error("dialog already open");
      this.setAttribute("open", "");
      this.dataset.nativeModal = "true";
    },
  });
  Object.defineProperty(dialogProto, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.removeAttribute("open");
      delete this.dataset.nativeModal;
    },
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === "/api/v1/conversations/main" && (!init?.method || init.method === "GET"))
      return Response.json(conversation(null));
    if (path.startsWith("/api/v1/conversations?project_id=p"))
      return Response.json({ conversations: [conversation("p")] });
    for (const [project, id, content] of [
      [null, "main-chat", "メイン背景の発言"],
      ["p", "project-chat", "PJ背景の発言"],
    ] as const) {
      if (path.startsWith(`/api/v1/conversations/${id}/messages?`))
        return Response.json({
          conversation_id: id,
          messages: [
            {
              id: "message",
              conversation_id: id,
              project_id: project,
              sender_type: "user",
              content_md: content,
            },
          ],
        });
    }
    if (path === "/api/v1/jobs/protected-job") jobReads += 1;
    return new Response(null, { status: 503 });
  });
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
  if (showDescriptor) Object.defineProperty(dialogProto, "showModal", showDescriptor);
  else Reflect.deleteProperty(dialogProto, "showModal");
  if (closeDescriptor) Object.defineProperty(dialogProto, "close", closeDescriptor);
  else Reflect.deleteProperty(dialogProto, "close");
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function mount(
  path = "/settings/notifications",
  history = createMemoryHistory({ initialEntries: [path] }),
) {
  const router = createAppRouter({ history, outboxEngine: engine });
  const view = render(<RouterProvider router={router} />);
  return { router, view, history };
}
function resize(wide: boolean) {
  act(() => {
    desktop = wide;
    vi.stubGlobal("innerWidth", wide ? 1440 : 390);
    for (const [notify, query] of [...listeners]) notify({ matches: matches(query), media: query });
    window.dispatchEvent(new Event("resize"));
  });
}
async function backdrop(text: string) {
  const panel = await screen.findByTestId("settings-chat-backdrop", undefined, { timeout: 10000 });
  expect(panel).toHaveAttribute("inert");
  expect(panel).toHaveAttribute("aria-hidden", "true");
  expect(await within(panel).findByText(text)).toBeInTheDocument();
}

it.each(["close", "cancel"])("direct PC entry shows chat and returns via %s", async (method) => {
  const { router } = mount();
  const panel = await screen.findByRole("dialog", { name: "設定" }, { timeout: 10000 });
  expect(panel).toHaveAttribute("data-native-modal", "true");
  expect(within(panel).getByRole("link", { name: "通知" })).toHaveAttribute("aria-current", "page");
  await backdrop("メイン背景の発言");
  if (method === "close") fireEvent.click(screen.getByRole("button", { name: "設定を閉じる" }));
  else fireEvent(panel, new Event("cancel", { cancelable: true }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
});

it("uses a full page on phone; widening loads the real chat background and main return", async () => {
  resize(false);
  const { router } = mount();
  await screen.findByRole("region", { name: "通知対象" }, { timeout: 10000 });
  expect(screen.queryByRole("dialog", { name: "設定" })).toBeNull();
  expect(screen.queryByTestId("settings-chat-backdrop")).toBeNull();
  expect(screen.queryByRole("button", { name: "設定を閉じる" })).toBeNull();
  resize(true);
  const modal = await screen.findByRole("dialog", { name: "設定" });
  expect(modal).toHaveAttribute("data-native-modal", "true");
  await backdrop("メイン背景の発言");
  fireEvent.click(screen.getByRole("button", { name: "設定を閉じる" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
});

it("uses the project conversation across mobile entry, resize, and reload of the same settings history entry", async () => {
  resize(false);
  const first = mount("/projects/p?tab=board");
  await waitFor(() => expect(first.router.state.location.pathname).toBe("/projects/p"));
  await act(async () => {
    await first.router.navigate({ to: "/settings/notifications" });
  });
  await screen.findByRole("region", { name: "通知対象" }, { timeout: 10000 });
  expect(screen.queryByTestId("settings-chat-backdrop")).toBeNull();
  resize(true);
  await backdrop("PJ背景の発言");
  first.view.unmount();
  const second = mount("/settings/notifications", first.history);
  await screen.findByRole("dialog", { name: "設定" }, { timeout: 10000 });
  await backdrop("PJ背景の発言");
  fireEvent.click(screen.getByRole("button", { name: "設定を閉じる" }));
  await waitFor(() => expect(second.router.state.location.href).toBe("/projects/p?tab=board"));
});

it("releases only settings top-layer ownership for the real protection detail and restores it on close", async () => {
  const { router } = mount("/settings/providers/example-provider/disable");
  const settings = await screen.findByRole("dialog", { name: "設定" }, { timeout: 10000 });
  const opener = await within(settings).findByRole("button", { name: "ジョブ詳細" });
  expect(settings).toHaveAttribute("data-native-modal", "true");
  opener.focus();
  fireEvent.click(opener);
  const panel = await screen.findByTestId("window-panel-job:protected-job");
  expect(settings).not.toContainElement(panel);
  expect(settings).not.toHaveAttribute("data-native-modal");
  expect(settings).toHaveAttribute("inert");
  expect(settings).toHaveAttribute("open");
  const retry = await within(panel).findByRole("button", { name: "再取得" });
  retry.focus();
  expect(retry).toHaveFocus();
  const prior = jobReads;
  fireEvent.click(retry);
  await waitFor(() => expect(jobReads).toBeGreaterThan(prior));
  fireEvent.click(within(panel).getByRole("button", { name: "閉じる" }));
  await waitFor(() => expect(panel).not.toBeInTheDocument());
  expect(router.state.location.pathname).toBe("/settings/providers/example-provider/disable");
  expect(settings).toHaveAttribute("data-native-modal", "true");
  expect(settings).not.toHaveAttribute("inert");
  expect(opener).toBeInTheDocument();
  await waitFor(() => expect(opener).toHaveFocus());
});
