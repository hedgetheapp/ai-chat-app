// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { OutboxProvider } from "../frame";
import { InMemoryBroadcastBus, InMemoryLockManager, OutboxEngine } from "../lib/outbox";
import { ConversationComposer } from "./composer";
import { conversationSessionStore as store } from "./store";
import type { ConversationMember } from "./types";

const quote = { messageId: "m-17", authorName: "青", excerpt: "冒頭一行", memberColor: "#36c" };
const roster: readonly ConversationMember[] = [
  { id: "a", name: "青", role_title: "", icon_preset_id: null, is_archived: false },
  { id: "b", name: "緑", role_title: "", icon_preset_id: null, is_archived: false },
];
const engines: OutboxEngine[] = [];
function createTestEngine(suffix: string): OutboxEngine {
  const bus = new InMemoryBroadcastBus();
  const engine = new OutboxEngine({
    dbName: `t_composer_a2r_${suffix}_${Math.random().toString(36).slice(2)}`,
    lockManager: new InMemoryLockManager(),
    broadcastChannel: bus.createChannel(),
    transport: { sendMessage: async () => ({ status: 503, body: { error: "unavailable" } }) },
    pollIntervalMs: 600_000,
  });
  engines.push(engine);
  return engine;
}
afterEach(() => {
  cleanup();
  engines.splice(0).forEach((engine) => {
    engine.stop();
  });
  store.resetForTest();
  vi.restoreAllMocks();
});
async function mount(id: string) {
  const engine = createTestEngine(id);
  await engine.start();
  const view = render(
    <OutboxProvider engine={engine}>
      <ConversationComposer
        stageOne
        conversationId={id}
        targetLabel="テスト"
        candidateMembers={roster}
        isArchived={false}
        hasZeroEnabledProviders={false}
      />
    </OutboxProvider>,
  );
  return {
    engine,
    view,
    draft: () => store.getViewState(id).composerDraft,
    submit: () => fireEvent.submit(screen.getByTestId(`conversation-composer-${id}`)),
  };
}

it("引用の設定とEsc解除は本文・明示宛先に触れない", async () => {
  const id = "a2r-clear";
  store.setComposerDraft(id, { content: "本文", recipientMemberIds: ["b"], quote });
  const { draft } = await mount(id);
  expect(screen.getByText("↩ 青 の発言を引用")).toBeVisible();
  expect(screen.getByText("冒頭一行")).toBeVisible();
  fireEvent.keyDown(screen.getByTestId(`composer-input-${id}`), { key: "Escape" });
  expect(draft()).toMatchObject({ content: "本文", recipientMemberIds: ["b"] });
  expect(draft()).not.toHaveProperty("quote");
  await waitFor(() => expect(screen.queryByText("冒頭一行")).toBeNull());
  act(() => store.setComposerDraft(id, { quote }));
  fireEvent.click(screen.getByRole("button", { name: "引用を解除" }));
  expect(draft()).not.toHaveProperty("quote");
});

it("全員は表示と選択時点のスナップショット。2名・空は送らない。個別×は1名だけ外す", async () => {
  const id = "a2r-picker";
  store.setComposerDraft(id, { content: "本文" });
  const { engine, draft, submit } = await mount(id);
  const enqueue = vi.spyOn(engine, "enqueue");
  const summary = screen.getByLabelText("宛先の選択");
  const details = summary.closest("details");
  expect(summary).toHaveTextContent("宛先：全員");
  submit();
  expect(enqueue).not.toHaveBeenCalled();
  fireEvent.keyDown(summary, { key: "ArrowDown" });
  const all = screen.getByRole("button", { name: "宛先：全員 ▾" });
  expect(all).toHaveFocus();
  expect(all).toHaveAccessibleDescription("メンバー全員へ送信");
  fireEvent.click(all);
  expect(draft().recipientMemberIds).toEqual(["a", "b"]);
  expect(screen.getByText(/複数宛先への送信は未対応/)).toBeVisible();
  submit();
  expect(enqueue).not.toHaveBeenCalled();
  await waitFor(() => expect(details).not.toHaveAttribute("open"));
  fireEvent.click(summary);
  fireEvent.click(screen.getByRole("checkbox", { name: "青" }));
  fireEvent.keyDown(screen.getByRole("checkbox", { name: "緑" }), { key: "Escape" });
  expect(draft().recipientMemberIds).toEqual(["b"]);
  fireEvent.click(screen.getByRole("button", { name: "緑を宛先から外す" }));
  expect(draft().recipientMemberIds).toEqual([]);
  expect(summary).toHaveTextContent("宛先：全員");
});

it("確定保存時のみ本文に添えた引用を解除する", async () => {
  const id = "a2r-success";
  store.setComposerDraft(id, { content: "本文", recipientMemberIds: ["b"], quote });
  const { engine, draft, submit } = await mount(id);
  const spy = vi.spyOn(engine, "enqueue");
  await act(async () => {
    submit();
    await spy.mock.results[0]?.value;
  });
  expect(spy).toHaveBeenCalledWith({
    conversation_id: id,
    content_md: "本文",
    recipients: [{ member_id: "b" }],
    quote_message_id: "m-17",
  });
  expect(draft()).toMatchObject({ content: "", recipientMemberIds: ["b"] });
  expect(draft()).not.toHaveProperty("quote");
});

it("保存結果不明なら引用・宛先・本文を保持し二重送信しない", async () => {
  const id = "a2r-unknown";
  store.setComposerDraft(id, { content: "本文", recipientMemberIds: ["b"], quote });
  const { engine, draft, submit } = await mount(id);
  const spy = vi.spyOn(engine, "enqueue").mockRejectedValueOnce(Error("fixture"));
  submit();
  await waitFor(() => expect(draft().saveOutcomeUnknown).toBe(true));
  expect(draft()).toMatchObject({ content: "本文", quote, recipientMemberIds: ["b"] });
  submit();
  expect(spy).toHaveBeenCalledTimes(1);
});

async function mountPending(suffix: string) {
  const engine = createTestEngine(suffix);
  await engine.start();
  const parentConversationId = `parent-${suffix}`;
  const rootMessageId = `root-${suffix}`;
  const threadConversationId = `confirmed-${suffix}`;
  store.expandThread(parentConversationId, {
    threadConversationId: null,
    rootMessageId,
    title: "準備中",
    isArchived: false,
  });
  store.setPendingThreadDraft(parentConversationId, rootMessageId, {
    content: "本文",
    recipientMemberIds: ["b"],
    quote,
  });
  const onCreateThread = vi.fn(async () => ({
    ok: true as const,
    threadConversationId,
    title: "確定",
    isArchived: false,
  }));
  render(
    <OutboxProvider engine={engine}>
      <ConversationComposer
        stageOne
        conversationId={null}
        pendingThread={{ parentConversationId, rootMessageId, onCreateThread }}
        targetLabel="テスト"
        candidateMembers={roster}
        isArchived={false}
        hasZeroEnabledProviders={false}
      />
    </OutboxProvider>,
  );
  return {
    engine,
    threadConversationId,
    onCreateThread,
    draft: () => store.getViewState(threadConversationId).composerDraft,
    submit: () =>
      fireEvent.submit(screen.getByTestId(`conversation-composer-pending-${rootMessageId}`)),
  };
}

it("回復用 LegacyPending は submitPending の確定IDを使い引用を保存する", async () => {
  const { engine, threadConversationId, onCreateThread, draft, submit } =
    await mountPending("a2r-pending");
  const spy = vi.spyOn(engine, "enqueue");
  await act(async () => {
    submit();
  });
  await waitFor(() => expect(draft().content).toBe(""));
  expect(onCreateThread).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledWith({
    conversation_id: threadConversationId,
    content_md: "本文",
    recipients: [{ member_id: "b" }],
    quote_message_id: "m-17",
  });
  expect(draft()).not.toHaveProperty("quote");
});

it("回復用 LegacyPending の保存不明は確定先に引用を保持する", async () => {
  const { engine, draft, submit } = await mountPending("a2r-pending-unknown");
  const spy = vi.spyOn(engine, "enqueue").mockRejectedValueOnce(Error("fixture"));
  await act(async () => {
    submit();
  });
  await waitFor(() => expect(draft().saveOutcomeUnknown).toBe(true));
  expect(draft()).toMatchObject({ content: "本文", quote, recipientMemberIds: ["b"] });
  expect(spy).toHaveBeenCalledTimes(1);
});
