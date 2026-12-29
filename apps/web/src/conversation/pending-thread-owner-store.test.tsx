// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { OutboxProvider, ProjectsProvider, UnsavedChangesProvider } from "../frame";
import { InMemoryBroadcastBus, InMemoryLockManager, OutboxEngine } from "../lib/outbox";
import { WindowsProvider } from "../windows";
import { ConversationView } from "./conversation-view";
import { PendingThreadSlot } from "./pending-thread-slot";
import { conversationSessionStore } from "./store";
import { ThreadPanels } from "./thread-panels";
import { ThreadWorkspace, useThreadWorkspace } from "./thread-workspace";

function Host() {
  const workspace = useThreadWorkspace();
  return workspace?.target ? <ThreadPanels project={workspace.target.ref.project_id} /> : null;
}

const at = "2026-12-15T01:02:03Z";
const root = {
  id: "r",
  conversation_id: "p",
  project_id: null,
  server_seq: 1,
  turn_seq: 1,
  sender_type: "user",
  sender_member_id: null,
  content_md: "私有スロットの分岐元",
  delivery_status: "accepted",
  job_id: null,
  structured_actions_json: null,
  created_at: at,
  updated_at: at,
};
const thread = {
  id: "t",
  scope_type: "thread",
  project_id: null,
  parent_conversation_id: "p",
  root_message_id: "r",
  title: "確定",
  reply_count: 0,
  last_server_seq: 0,
  last_turn_seq: 0,
  last_message_at: null,
  is_archived: 0,
  created_at: at,
  updated_at: at,
  project_status: null,
  project_is_archived: false,
};

let engine: OutboxEngine | undefined;
afterEach(() => {
  cleanup();
  engine?.stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  conversationSessionStore.resetForTest();
});

async function openPrivateEditor() {
  conversationSessionStore.resetForTest();
  const slot = new PendingThreadSlot();
  expect(slot.usesStore(conversationSessionStore)).toBe(false);
  const events: string[] = [];
  const sendMessage = vi.fn(async (id: string) => {
    events.push(`send:${id}`);
    return { status: 200, body: { id: "reply", conversation_id: id, server_seq: 1, turn_seq: 1 } };
  });
  engine = new OutboxEngine({
    dbName: `owner-store-${crypto.randomUUID()}`,
    lockManager: new InMemoryLockManager(),
    broadcastChannel: new InMemoryBroadcastBus().createChannel(),
    transport: { sendMessage },
    pollIntervalMs: 600_000,
  });
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(
      input instanceof Request ? input.url : input.toString(),
      "http://localhost",
    ).pathname;
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (path === "/api/v1/conversations/p/threads" && init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toEqual({ root_message_id: "r" });
      events.push("create");
      return json(thread);
    }
    if (path === "/api/v1/conversations/t") return json(thread);
    if (path === "/api/v1/conversations/p/sync" || path === "/api/v1/conversations/t/sync") {
      const parent = path.endsWith("/p/sync");
      return json({
        conversation_id: parent ? "p" : "t",
        boundary_seq: parent ? 1 : 0,
        applied_last_seq: parent ? 1 : 0,
        has_more: false,
        reset_required: false,
        b9_revision: 0,
        messages: parent ? [root] : [],
        job_snapshot: [],
        summary: { needs_attention: false, auto_progressing: false },
        thread_reply_counts: [],
      });
    }
    if (path === "/api/v1/projects") return json({ projects: [] });
    if (path === "/api/v1/members")
      return json({
        members: [
          { id: "m", name: "宛先A", role_title: "", icon_preset_id: null, is_archived: false },
        ],
      });
    if (path === "/api/v1/providers")
      return json({ providers: [{ id: "provider", name: "接続", is_enabled: 1 }] });
    if (path === "/api/v1/runner/status")
      return json({ judged_at: at, online_window_sec: 150, runners: [] });
    return json({}, 404);
  });
  render(
    <OutboxProvider engine={engine}>
      <UnsavedChangesProvider>
        <WindowsProvider>
          <ProjectsProvider>
            <ThreadWorkspace pendingSlot={slot}>
              <ConversationView
                conversationId="p"
                displayTitle="メイン会話"
                isMainConversation
                projectId={null}
                isArchived={false}
              />
              <Host />
            </ThreadWorkspace>
          </ProjectsProvider>
        </WindowsProvider>
      </UnsavedChangesProvider>
    </OutboxProvider>,
  );
  const row = await screen.findByTestId("message-row-r");
  const bubble = row.querySelector<HTMLElement>("[data-cv-bubble]");
  if (!bubble) throw new Error("missing root bubble");
  fireEvent.contextMenu(bubble);
  fireEvent.click(
    within(screen.getByRole("dialog", { name: "メッセージの操作" })).getByRole("button", {
      name: "スレッドで話す",
    }),
  );
  expect(slot.get()?.local.binding).toMatchObject({ parentId: "p", rootMessageId: "r" });
  const shared = () => conversationSessionStore.getViewState("p").expandedThreads.r;
  expect(shared()).toBeUndefined();
  const panel = await screen.findByTestId("inline-thread-pending-r");
  expect(within(panel).getByTestId("thread-origin-r")).toHaveTextContent(root.content_md);
  expect(screen.queryByRole("region", { name: "スレッドの準備" })).not.toBeInTheDocument();
  const ui = within(panel);
  fireEvent.change(ui.getByTestId("composer-input-pending-r"), {
    target: { value: "私有の初回返信" },
  });
  fireEvent.click(ui.getByLabelText("宛先の選択"));
  fireEvent.click(ui.getByRole("checkbox", { name: "宛先A" }));
  expect(slot.get()?.local.draft).toMatchObject({
    content: "私有の初回返信",
    recipientMemberIds: ["m"],
  });
  expect(shared()).toBeUndefined();
  expect(events).toEqual([]);
  return {
    events,
    shared,
    slot,
    submit: () => fireEvent.click(ui.getByTestId("composer-submit-pending-r")),
  };
}

it("opens and submits from the private slot used by AppWithThreads without publishing a pending root to the singleton", async () => {
  const { events, shared, submit } = await openPrivateEditor();
  submit();
  await waitFor(() => expect(events).toEqual(["create", "send:t"]));
  expect(shared()).toMatchObject({
    rootMessageId: "r",
    threadConversationId: "t",
    verifiedParent: true,
  });
});

// Simulate loss of the confirmed publication. The private owner's real ID alone
// cannot authorize enqueue; wait for the terminal error, not a timer.
it("retains the promoted draft and does not send if the singleton has no confirmed entrance", async () => {
  const { events, shared, slot, submit } = await openPrivateEditor();
  const publish = vi.spyOn(conversationSessionStore, "expandThread").mockReturnValue(false);
  submit();
  await waitFor(() => expect(slot.get()?.error).toContain("送信条件を満たさない"));
  expect(publish).toHaveBeenCalledTimes(1);
  expect(slot.get()?.real?.id).toBe("t");
  expect(slot.get()?.local.draft.content).toBe("私有の初回返信");
  expect(shared()).toBeUndefined();
  expect(events).toEqual(["create"]);
});
