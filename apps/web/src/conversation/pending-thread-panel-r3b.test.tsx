// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmedMessage, ConversationDisplayRow } from "../lib/outbox";
import type { PendingThreadBinding } from "./pending-thread-local";
import { verifiedPendingInitialRecipient, verifiedPendingOrigin } from "./pending-thread-origin";
import { PendingThreadPanel } from "./pending-thread-panel";
import { PendingThreadSlot } from "./pending-thread-slot";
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
  listeners: new Set<(snapshot: unknown) => void>(),
}));
vi.mock("./api", () => ({
  createOrOpenThread: io.create,
  ConversationApiError: class extends Error {},
}));
vi.mock("../frame", () => {
  const engine = {
    getSnapshot: () => io.snapshot,
    subscribeSnapshot: (fn: (snapshot: unknown) => void) => {
      io.listeners.add(fn);
      return () => {
        io.listeners.delete(fn);
      };
    },
    enqueue: io.enqueue,
  };
  return { useOutboxEngine: () => engine, useOutboxSnapshot: () => io.snapshot };
});
const member = {
  id: "m",
  name: "既知の候補",
  role_title: "",
  icon_preset_id: null,
  is_archived: false,
} as ConversationMember;
const binding = (): PendingThreadBinding => ({
  parentId: "p",
  projectId: null,
  rootMessageId: "r",
  rootMemberId: "m",
  path: "/",
  owner: Symbol(),
  surface: Symbol(),
  activation: Symbol(),
});
const body = "確認済みの起点発言";
const V = (
  b: PendingThreadBinding,
  patch: Partial<ConfirmedMessage> = {},
): ConversationDisplayRow => ({
  kind: "confirmed",
  message_id: b.rootMessageId,
  server_seq: 1,
  message: {
    id: b.rootMessageId,
    conversation_id: b.parentId,
    project_id: b.projectId,
    server_seq: 1,
    turn_seq: 1,
    sender_type: "ai_member",
    sender_member_id: b.rootMemberId,
    content_md: body,
    delivery_status: "completed",
    job_id: null,
    created_at: "2026-12-27T07:00:00Z",
    updated_at: "2026-12-27T07:00:00Z",
    ...patch,
  },
  display_category: "normal",
  has_body: true,
  local_outbox: null,
});
let host: HTMLDivElement;
beforeEach(() => {
  io.create.mockReset();
  io.create.mockResolvedValue({
    id: "thread-real",
    scope_type: "thread",
    parent_conversation_id: "p",
    project_id: null,
    root_message_id: "r",
    title: "real",
    is_archived: 0,
  });
  io.enqueue.mockReset();
  io.snapshot = {
    readOnly: false,
    storageStatus: "ready",
    lockStatus: "available",
    meta: { auth_paused: false, logged_out: false, auth_generation: 1 },
  };
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  cleanup();
  io.listeners.clear();
  host.remove();
});

const members = [member, { ...member, id: "b", name: "別の候補" }];
function PanelView({
  slot,
  b,
  row,
  verified,
}: {
  slot: PendingThreadSlot;
  b: PendingThreadBinding;
  row: ConversationDisplayRow;
  verified: boolean;
}) {
  const state = useSyncExternalStore(slot.subscribe, slot.get, slot.get);
  const live = verified ? [row] : [];
  return state ? (
    <PendingThreadPanel
      slot={slot}
      state={state}
      portal={host}
      visible
      eligibleRoot={() => true}
      members={members}
      blocked={false}
      readOrigin={() => verifiedPendingOrigin(b, [row], live, members, members)}
      readInitialRecipient={() => verifiedPendingInitialRecipient(b, [row], live, members, members)}
      close={() => {
        slot.close(true);
      }}
      onSent={() => {}}
    />
  ) : null;
}

function setup(initiallyVerified = true) {
  const slot = new PendingThreadSlot(),
    b = binding(),
    row = V(b);
  slot.open(b, true);
  const fixture = { slot, b, row };
  const result = render(<PanelView {...fixture} verified={initiallyVerified} />);
  return { slot, verify: () => result.rerender(<PanelView {...fixture} verified />) };
}
const bodyInput = () =>
  screen.getByRole("textbox", { name: "スレッドへのメッセージ" }) as HTMLTextAreaElement;
const send = () => screen.getByRole("button", { name: "送信" }) as HTMLButtonElement;

describe("未確定パネル：共通コンポーザと遅延確定", () => {
  it("検証済みの初期宛先を表示し、入力せずに閉じても何も作らない", () => {
    const { slot } = setup();
    expect(screen.getByLabelText("宛先の選択").textContent).toContain(member.name);
    expect(slot.dirty()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    expect(slot.get()).toBeNull();
    expect(io.create).not.toHaveBeenCalled();
    expect(io.enqueue).not.toHaveBeenCalled();
  });
  it("自動選択の解除にも手動選択にも上書きせず、その入力を閉じる操作から守る", () => {
    const { slot, verify } = setup();
    fireEvent.click(screen.getByLabelText("宛先の選択"));
    fireEvent.click(screen.getByRole("checkbox", { name: member.name }));
    expect(slot.get()?.local.draft.recipientMemberIds).toEqual([]);
    fireEvent.click(screen.getByRole("checkbox", { name: "別の候補" }));
    verify();
    expect(slot.get()?.local.draft.recipientMemberIds).toEqual(["b"]);
    expect(slot.dirty()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    expect(slot.get()?.local.draft.recipientMemberIds).toEqual(["b"]);
    expect(io.create).not.toHaveBeenCalled();
    expect(io.enqueue).not.toHaveBeenCalled();
  });
  it("表示後に起点が検証できても先に入力した本文を消さない", () => {
    const { slot, verify } = setup(false);
    fireEvent.change(bodyInput(), { target: { value: "先に入力" } });
    verify();
    expect(bodyInput().value).toBe("先に入力");
    expect(slot.get()?.local.draft.recipientMemberIds).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    expect(slot.get()?.local.draft.content).toBe("先に入力");
  });
  it.each(["unknown-create", "unknown-save"] as const)(
    "結果未確認 %s は編集・再送しない",
    async (phase) => {
      const { slot } = setup();
      if (phase === "unknown-create") io.create.mockRejectedValueOnce(new Error("unknown"));
      else io.enqueue.mockRejectedValueOnce(new Error("unknown"));
      fireEvent.change(bodyInput(), { target: { value: "一度だけ" } });
      fireEvent.click(send());
      await waitFor(() => expect(slot.get()?.phase).toBe(phase));
      expect(bodyInput().readOnly).toBe(true);
      expect(send().disabled).toBe(true);
      expect(screen.queryByRole("button", { name: "再試行" })).toBeNull();
      fireEvent.change(bodyInput(), { target: { value: "変更しない" } });
      fireEvent.submit(send().closest("form")!);
      fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
      expect(slot.get()?.phase).toBe(phase);
      expect(slot.get()?.local.draft.content).toBe("一度だけ");
      expect(io.create).toHaveBeenCalledTimes(1);
      expect(io.enqueue).toHaveBeenCalledTimes(phase === "unknown-save" ? 1 : 0);
    },
  );
});
