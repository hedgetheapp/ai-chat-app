// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationComposer } from "./composer";
import type { PendingThreadBinding } from "./pending-thread-local";
import { PendingThreadPanel } from "./pending-thread-panel";
import { PendingThreadSlot } from "./pending-thread-slot";
import { ConversationSessionStore, conversationSessionStore as store } from "./store";
import type { ConversationMember } from "./types";

const io = vi.hoisted(() => ({
  create: vi.fn(),
  enqueue: vi.fn(),
  snapshot: {
    readOnly: false,
    storageStatus: "ready",
    lockStatus: "available",
    meta: { auth_paused: false, logged_out: false, auth_generation: 1 },
  },
}));
vi.mock("./api", () => ({
  createOrOpenThread: io.create,
  ConversationApiError: class extends Error {},
}));
vi.mock("../frame", () => {
  const engine = {
    getSnapshot: () => io.snapshot,
    subscribeSnapshot: () => () => {},
    enqueue: io.enqueue,
  };
  return { useOutboxEngine: () => engine, useOutboxSnapshot: () => io.snapshot };
});
const member: ConversationMember = {
  id: "m",
  name: "検証済み一名",
  role_title: "",
  icon_preset_id: null,
  is_archived: false,
};
const quote = {
  messageId: "Q",
  authorName: "青",
  excerpt: "元の引用",
  memberColor: "#36c",
};
const newQuote = { ...quote, messageId: "Q2", excerpt: "新しい引用" };
let host: HTMLDivElement;
beforeEach(() => {
  store.resetForTest();
  io.create.mockReset();
  io.enqueue.mockReset();
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  cleanup();
  host.remove();
  store.resetForTest();
});
function start(owner: ConversationSessionStore) {
  owner.expandThread("p", {
    threadConversationId: null,
    rootMessageId: "r",
    title: "準備",
    isArchived: false,
  });
  const entry = owner.getViewState("p").expandedThreads.r;
  if (entry?.threadConversationId !== null || !entry.pendingSessionId)
    throw new Error("missing pending session");
  owner.setPendingThreadDraft("p", "r", { content: "本文T", recipientMemberIds: ["m"], quote });
  const ports = {
    current: () => true,
    eligible: () => true,
    canSave: () => true,
    create: vi.fn(async () => ({
      threadConversationId: "T",
      title: "確定",
      isArchived: false,
    })),
    refused: () => null,
    enqueue: vi.fn(async () => ({ ok: true as const })),
  };
  return { session: entry.pendingSessionId, ports };
}
it("昇格衝突からの手動回復は元のQ/T/Mを復元し、次の明示保存が成功した時だけQを解除する", async () => {
  const { session, ports } = start(store);
  store.setComposerDraft("T", { content: "既存の別本文", recipientMemberIds: ["other"] });
  await store.submitPending("p", "r", session, ports);
  const rec = store.getPendingSendRecoveries("p")[0];
  expect(rec).toMatchObject({ content: "本文T", recipientMemberIds: ["m"], quote });
  expect(store.getViewState("T").composerDraft.content).toBe("既存の別本文");
  expect(ports.enqueue).not.toHaveBeenCalled();
  if (!rec) throw new Error("missing recovery");
  store.setComposerDraft("T", { content: "", recipientMemberIds: [], saveError: null });
  expect(store.resumePendingSendRecovery(rec.id).ok).toBe(true);
  expect(store.getViewState("T").composerDraft).toMatchObject({
    content: "本文T",
    recipientMemberIds: ["m"],
    quote,
  });
  expect(io.enqueue).not.toHaveBeenCalled();
  let finish: (() => void) | undefined;
  io.enqueue.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ok: true });
      }),
  );
  render(
    <ConversationComposer
      stageOne
      conversationId="T"
      targetLabel="確定"
      candidateMembers={[member]}
      isArchived={false}
      hasZeroEnabledProviders={false}
    />,
  );
  fireEvent.submit(screen.getByTestId("conversation-composer-T"));
  expect(io.enqueue).toHaveBeenCalledExactlyOnceWith({
    conversation_id: "T",
    content_md: "本文T",
    recipients: [{ member_id: "m" }],
    quote_message_id: "Q",
  });
  expect(store.getViewState("T").composerDraft.quote).toEqual(quote);
  expect(finish).toBeDefined();
  await act(async () => {
    finish?.();
  });
  await waitFor(() => expect(store.getViewState("T").composerDraft).not.toHaveProperty("quote"));
});

it("引用だけの移行先を壊さず、別版のpending引用を手動回復で上書きしない", async () => {
  const owner = new ConversationSessionStore(false);
  const { session, ports } = start(owner);
  owner.setComposerDraft("T", { quote: newQuote });
  await owner.submitPending("p", "r", session, ports);
  const rec = owner.getPendingSendRecoveries("p")[0];
  if (!rec) throw new Error("missing recovery");
  expect(owner.getViewState("T").composerDraft.quote).toEqual(newQuote);
  expect(owner.resumePendingSendRecovery(rec.id).ok).toBe(false);
  owner.setComposerDraft("T", { quote: null });
  owner.setPendingThreadDraft("p", "r", { quote: newQuote });
  expect(owner.resumePendingSendRecovery(rec.id).ok).toBe(false);
  expect(owner.getPendingThreadDraft("p", "r").quote).toEqual(newQuote);
  expect(rec.quote).toEqual(quote);
  expect(ports.enqueue).not.toHaveBeenCalled();
});

function Panel({
  slot,
  members,
}: {
  slot: PendingThreadSlot;
  members: readonly ConversationMember[];
}) {
  const state = useSyncExternalStore(slot.subscribe, slot.get, slot.get);
  return state ? (
    <PendingThreadPanel
      slot={slot}
      state={state}
      portal={host}
      visible
      eligibleRoot={() => true}
      members={members}
      blocked={false}
      close={() => {
        slot.close(true);
      }}
      onSent={() => {}}
    />
  ) : null;
}

it("候補一名の初期指名と明示全員の表示を分離し、候補増加時もIDとcleanを変えない", async () => {
  const slot = new PendingThreadSlot();
  const binding: PendingThreadBinding = {
    parentId: "p",
    rootMessageId: "r",
    projectId: null,
    rootMemberId: "m",
    owner: Symbol(),
    surface: Symbol(),
    activation: Symbol(),
    path: "/",
  };
  expect(slot.open(binding, true)).toBe(true);
  const initial = slot.get();
  if (!initial) throw new Error("missing slot");
  expect(slot.applyInitialRecipient(initial, "m")).toBe(true);
  const view = render(<Panel slot={slot} members={[member]} />);
  const summary = screen.getByLabelText("宛先の選択");
  const details = summary.closest("details");
  expect(summary).toHaveTextContent(member.name);
  expect(slot.dirty()).toBe(false);
  fireEvent.click(summary);
  fireEvent.click(screen.getByRole("button", { name: "宛先：全員 ▾" }));
  expect(summary).toHaveTextContent("宛先：全員");
  expect(slot.get()?.local.draft.recipientMemberIds).toEqual(["m"]);
  expect(slot.dirty()).toBe(false);
  await waitFor(() => expect(details).not.toHaveAttribute("open"));
  view.rerender(
    <Panel slot={slot} members={[member, { ...member, id: "n", name: "後から追加" }]} />,
  );
  expect(summary).toHaveTextContent(member.name);
  expect(summary).not.toHaveTextContent("宛先：全員");
  expect(slot.get()?.local.draft.recipientMemberIds).toEqual(["m"]);
  expect(slot.dirty()).toBe(false);
  expect(io.create).not.toHaveBeenCalled();
  expect(io.enqueue).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox", { name: "スレッドへのメッセージ" }), {
    target: { value: "本文" },
  });
  expect(screen.getByRole("button", { name: "送信" })).toBeEnabled();
  expect(io.enqueue).not.toHaveBeenCalled();
});

it("実IDなしの回復引用を未確定パネルに表示し、明示送信にQを添える", async () => {
  const slot = new PendingThreadSlot(store);
  const binding: PendingThreadBinding = {
    parentId: "p",
    rootMessageId: "r",
    projectId: null,
    rootMemberId: "m",
    owner: Symbol(),
    surface: Symbol(),
    activation: Symbol(),
    path: "/",
  };
  const rec = store.recordPendingSendRecovery({
    generation: 1,
    parentConversationId: "p",
    rootMessageId: "r",
    pendingSessionId: "old",
    threadConversationId: null,
    threadTitle: null,
    threadIsArchived: false,
    content: "本文T",
    recipientMemberIds: ["m"],
    quote,
    reason: "確認して再開",
  });
  expect(store.resumePendingSendRecovery(rec.id).ok).toBe(true);
  expect(slot.open(binding, true)).toBe(true);
  io.create.mockResolvedValueOnce({
    id: "T",
    scope_type: "thread",
    parent_conversation_id: "p",
    project_id: null,
    root_message_id: "r",
    title: "real",
    is_archived: 0,
  });
  let finish: (() => void) | undefined;
  io.enqueue.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ok: true });
      }),
  );
  render(<Panel slot={slot} members={[member]} />);
  expect(screen.getByText("元の引用")).toBeVisible();
  expect(io.create).not.toHaveBeenCalled();
  expect(io.enqueue).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "送信" }));
  await waitFor(() =>
    expect(io.enqueue).toHaveBeenCalledExactlyOnceWith({
      conversation_id: "T",
      content_md: "本文T",
      recipients: [{ member_id: "m" }],
      quote_message_id: "Q",
    }),
  );
  expect(store.getViewState("T").composerDraft.quote).toEqual(quote);
  await act(async () => {
    finish?.();
  });
  await waitFor(() => expect(store.getViewState("T").composerDraft).not.toHaveProperty("quote"));
  expect(io.create).toHaveBeenCalledTimes(1);
});
