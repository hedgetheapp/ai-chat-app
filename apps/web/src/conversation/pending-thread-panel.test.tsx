// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openPendingFromMessage } from "./pending-thread-entry";
import { PendingThreadPanel } from "./pending-thread-panel";
import { PendingThreadSlot } from "./pending-thread-slot";
import { conversationSessionStore as store } from "./store";
import { ThreadWorkspace, useThreadWorkspace } from "./thread-workspace";

const io = vi.hoisted(() => ({ create: vi.fn(), enqueue: vi.fn() }));
vi.mock("./api", () => ({
  createOrOpenThread: io.create,
  fetchMembers: vi.fn(),
  ConversationApiError: class extends Error {},
}));
vi.mock("../frame", () => {
  const snapshot = {
    readOnly: false,
    storageStatus: "ready",
    lockStatus: "ready",
    meta: { auth_paused: false },
  };
  const engine = { getSnapshot: () => snapshot, enqueue: io.enqueue };
  return { useOutboxEngine: () => engine, useOutboxSnapshot: () => snapshot };
});
vi.mock("./thread-card-detail", () => ({ ThreadCardDetail: () => null }));
const member = {
  id: "m",
  name: "メンバー",
  role_title: "",
  icon_preset_id: null,
  is_archived: false,
};
function Consumer() {
  const w = useThreadWorkspace()!,
    owner = useRef(Symbol()),
    surface = useRef(Symbol());
  useLayoutEffect(() => {
    w.slot.attach(owner.current);
    return () => w.slot.detach(owner.current);
  }, [w.slot]);
  const h = useRef<HTMLDivElement>(null),
    setHost = w.setHost;
  useLayoutEffect(() => {
    setHost(surface.current, h.current);
    return () => setHost(surface.current, null);
  }, [setHost]);
  return (
    <>
      <button
        type="button"
        onClick={() =>
          openPendingFromMessage(
            {
              id: "r",
              conversation_id: "p",
              project_id: null,
              sender_type: "user",
              sender_member_id: null,
              delivery_status: "accepted",
            },
            {
              parentId: "p",
              projectId: null,
              rootMessageId: "r",

              path: w.path,
              owner: owner.current,
              surface: surface.current,
            },
            w.openPending,
          )
        }
      >
        スレッドで話す
      </button>
      <div ref={h} />
      {w.pending && w.portal && (
        <PendingThreadPanel
          slot={w.slot}
          state={w.pending}
          portal={w.portal}
          visible={w.tab === "thread"}
          eligibleRoot={() => true}
          members={[member]}
          blocked={false}
          close={() => w.close()}
          onSent={() => {}}
        />
      )}
    </>
  );
}
function setup() {
  const slot = new PendingThreadSlot();
  render(
    <ThreadWorkspace path="/" pendingSlot={slot}>
      <Consumer />
    </ThreadWorkspace>,
  );
  fireEvent.click(screen.getByText("スレッドで話す"));
  return slot;
}
function edit() {
  fireEvent.change(screen.getByRole("textbox", { name: "スレッドへのメッセージ" }), {
    target: { value: "first" },
  });
  fireEvent.click(screen.getByLabelText("宛先の選択"));
  fireEvent.click(screen.getByRole("checkbox", { name: "メンバー" }));
}
beforeEach(() => {
  store.resetForTest();
  io.create.mockReset();
  io.enqueue.mockReset();
  io.create.mockResolvedValue({
    id: "real-r",
    scope_type: "thread",
    parent_conversation_id: "p",
    project_id: null,
    root_message_id: "r",
    title: "real",
    is_archived: 0,
  });
});
afterEach(cleanup);
describe("専用パネルの未確定→送信", () => {
  it("入口と未送信closeはPOSTせず、dirtyのcloseは元の入力を残す", () => {
    const slot = setup();
    expect(io.create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("閉じる"));
    expect(slot.get()).toBeNull();
    expect(io.enqueue).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("スレッドで話す"));
    edit();
    fireEvent.click(screen.getByText("閉じる"));
    expect(slot.get()?.local.draft.content).toBe("first");
    expect(io.create).not.toHaveBeenCalled();
  });
  it("初回送信が作成と投稿を結び、保存拒否の再送先・展開入口は同じ実ID", async () => {
    const slot = setup();
    edit();
    io.enqueue
      .mockResolvedValueOnce({ ok: false, message: "拒否" })
      .mockResolvedValueOnce({ ok: true });
    fireEvent.click(screen.getByRole("button", { name: "送信" }));
    await screen.findByText(/拒否/);
    expect(store.getViewState("p").expandedThreads.r?.threadConversationId).toBe("real-r");
    expect(io.create).toHaveBeenCalledExactlyOnceWith("p", "r");
    fireEvent.click(screen.getByRole("button", { name: "送信" }));
    await waitFor(() => expect(slot.get()).toBeNull());
    expect(io.enqueue.mock.calls.map((call) => call[0])).toEqual(
      Array.from({ length: 2 }, () => ({
        conversation_id: "real-r",
        content_md: "first",
        recipients: [{ member_id: "m" }],
      })),
    );
    expect(io.create).toHaveBeenCalledTimes(1);
  });
});
