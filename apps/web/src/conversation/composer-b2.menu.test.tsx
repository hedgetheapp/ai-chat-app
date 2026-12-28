// @vitest-environment jsdom
// Integration candidate to place alongside message-row.tsx in the owning app.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageRow, type MessageRowProps } from "./message-row";

vi.mock("../board", () => ({ useOpenJobDetail: () => vi.fn() }));
vi.mock("../board/pane", () => ({ bindRow: vi.fn() }));
vi.mock("./stage-one", async (orig) => ({
  ...(await orig<typeof import("./stage-one")>()),
  usePreview: () => [],
}));
vi.mock("../components/markdown", () => ({
  Markdown: ({ content }: { content: string }) => <span>{content}</span>,
  useBoundNoteTitle: () => undefined,
}));
const row = {
  kind: "confirmed",
  display_category: "normal",
  message_id: "m1",
  message: {
    id: "m1",
    conversation_id: "fixture",
    project_id: null,
    turn_seq: 1,
    server_seq: 1,
    sender_type: "user",
    sender_member_id: null,
    delivery_status: "accepted",
    structured_actions_json: null,
    created_at: "2026-12-01T00:00:00Z",
    content_md: "架空本文",
    job_id: null,
  },
} as MessageRowProps["row"];
function setup(android = false, options: Partial<MessageRowProps> = {}) {
  vi.stubGlobal("matchMedia", () => ({
    matches: android,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    android ? "Android test" : "desktop test",
  );
  const reply = vi.fn(),
    thread = vi.fn(),
    copy = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
  render(
    <MessageRow
      row={row}
      allRows={[row]}
      stageOne
      membersById={new Map()}
      projects={[]}
      isMainConversation
      viewProjectId={null}
      isThread={false}
      isArchived={false}
      hasZeroEnabledProviders={false}
      hasCaughtUpToBoundary
      hasSyncError={false}
      frozenNowMs={null}
      jobsForOrigin={[]}
      onSyncNow={vi.fn()}
      replyToDisplayed={reply}
      onToggleThread={thread}
      {...options}
    />,
  );
  const bubble = screen
    .getByTestId("message-row-m1")
    .querySelector<HTMLElement>("[data-cv-bubble]")!;
  return { reply, thread, copy, bubble };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe("ordinary confirmed bubble, synthetic UI entry", () => {
  it("does not open on hover/tap; context menu opens at cursor, action order/text and reply only", () => {
    const { reply, thread, bubble } = setup();
    fireEvent.mouseOver(bubble);
    fireEvent.click(bubble);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.contextMenu(bubble, { clientX: 30, clientY: 50 });
    const panel = screen.getByRole("dialog", { name: "メッセージの操作" });
    expect(panel.style.left).toBe("30px");
    expect(panel.style.top).toBe("50px");
    expect(
      within(panel)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["引用して返信", "スレッドで話す", "全文をコピー"]);
    fireEvent.click(within(panel).getByRole("button", { name: "引用して返信" }));
    expect(reply).toHaveBeenCalledWith("m1");
    expect(thread).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(100));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("keyboard opens and copies only this full body; Escape returns focus", () => {
    const { copy, bubble, thread } = setup();
    bubble.focus();
    fireEvent.keyDown(bubble, { key: "F10", shiftKey: true });
    fireEvent.click(screen.getByRole("button", { name: "全文をコピー" }));
    expect(copy).toHaveBeenCalledWith("架空本文");
    expect(thread).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(100));
    fireEvent.keyDown(bubble, { key: "ContextMenu" });
    fireEvent.keyDown(document, { key: "Escape" });
    act(() => vi.advanceTimersByTime(100));
    expect(document.activeElement).toBe(bubble);
  });
  it("does not offer a disabled quote or disabled thread action as executable", () => {
    const { bubble } = setup(false, { isArchived: true, replyToDisplayed: undefined });
    fireEvent.contextMenu(bubble);
    expect((screen.getByText("引用して返信").closest("button") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByText("スレッドで話す").closest("button") as HTMLButtonElement).disabled,
    ).toBe(true);
  });
  it("Android 299 vs 300ms, selection sheet entry and no double invocation", () => {
    const { reply, bubble } = setup(true);
    const pointer = (name: string, x: number, y: number) => {
      const event = new Event(name, { bubbles: true, cancelable: true });
      Object.assign(event, {
        pointerId: 1,
        isPrimary: true,
        pointerType: "touch",
        clientX: x,
        clientY: y,
      });
      fireEvent(bubble, event);
    };
    pointer("pointerdown", 4, 5);
    act(() => vi.advanceTimersByTime(299));
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("button", { name: "テキストを選択" }).textContent).toBe(
      "テキストを選択",
    );
    pointer("pointerup", 80, 5);
    expect(reply).not.toHaveBeenCalled();
  });
  it("47 px does nothing; 48 px performs one local quote, vertical scroll never does", () => {
    const { reply, bubble } = setup(true);
    const stroke = (x: number, y: number) => {
      for (const [type, dx, dy] of [
        ["pointerdown", 0, 0],
        ["pointermove", x, y],
        ["pointerup", x, y],
      ] as const) {
        const e = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(e, {
          pointerId: 1,
          isPrimary: true,
          pointerType: "touch",
          clientX: dx,
          clientY: dy,
        });
        fireEvent(bubble, e);
      }
    };
    stroke(47, 0);
    stroke(52, 25);
    expect(reply).not.toHaveBeenCalled();
    stroke(48, 0);
    expect(reply).toHaveBeenCalledTimes(1);
  });
});
