// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmedMessage, ConversationDisplayRow } from "../lib/outbox";
import type { PendingThreadBinding } from "./pending-thread-local";
import { pendingOriginCandidate, verifiedPendingOrigin } from "./pending-thread-origin";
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
  rootMemberId: null,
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
    sender_type: "user",
    sender_member_id: b.rootMemberId,
    content_md: body,
    delivery_status: "accepted",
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

type OriginDisplayProps = { visible?: boolean; blocked?: boolean };
function OriginView({
  slot,
  eligibleRoot,
  readOrigin,
  visible = true,
  blocked = false,
}: OriginDisplayProps & {
  slot: PendingThreadSlot;
  eligibleRoot: () => boolean;
  readOrigin: () => { content: string; speaker: string; candidateHint: string };
}) {
  const state = useSyncExternalStore(slot.subscribe, slot.get, slot.get);
  return state ? (
    <PendingThreadPanel
      slot={slot}
      state={state}
      portal={host}
      visible={visible}
      blocked={blocked}
      eligibleRoot={eligibleRoot}
      members={[member]}
      readOrigin={readOrigin}
      close={() => {
        slot.close(true);
      }}
      onSent={vi.fn()}
    />
  ) : null;
}

function renderPending() {
  const slot = new PendingThreadSlot();
  slot.open(binding(), true);
  let allowed = true;
  const readOrigin = vi.fn(() => ({ content: body, speaker: "清志", candidateHint: member.name }));
  const fixture = { slot, eligibleRoot: () => allowed, readOrigin };
  const r = render(<OriginView {...fixture} />);
  return {
    ...r,
    slot,
    show: (props: OriginDisplayProps = {}) => r.rerender(<OriginView {...fixture} {...props} />),
    readOrigin,
    setAllowed: (v: boolean) => {
      allowed = v;
    },
  };
}

describe("pending origin: presentation-only evidence and negative UI cases", () => {
  it("uses only a unique matching confirmed and shown source", () => {
    const b = binding(),
      root = V(b);
    expect(verifiedPendingOrigin(b, [root], [root], [], [])?.content).toBe(body);
    expect(verifiedPendingOrigin(b, [root, root], [root], [], [])).toBeNull();
    expect(verifiedPendingOrigin(b, [root], [], [], [])).toBeNull();
    expect(
      verifiedPendingOrigin(b, [root], [V(b, { content_md: "未表示の内容" })], [], []),
    ).toBeNull();
    expect(verifiedPendingOrigin(b, [root], [V(b, { project_id: "other" })], [], [])).toBeNull();
    expect(verifiedPendingOrigin(b, [root], [V(b, { sender_member_id: "m" })], [], [])).toBeNull();
    expect(
      verifiedPendingOrigin(
        b,
        [{ ...root, has_body: false } as ConversationDisplayRow],
        [root],
        [],
        [],
      ),
    ).toBeNull();
    expect(
      verifiedPendingOrigin(
        b,
        [{ ...root, display_category: "system_status_notice" } as ConversationDisplayRow],
        [root],
        [],
        [],
      ),
    ).toBeNull();
  });
  it("never guesses an absent, archived, ambiguous or empty candidate", () => {
    expect(pendingOriginCandidate("m", [member])).toBe(member.name);
    expect(pendingOriginCandidate(null, [member])).toBeNull();
    expect(pendingOriginCandidate("other", [member])).toBeNull();
    expect(pendingOriginCandidate("m", [{ ...member, is_archived: true }])).toBeNull();
    expect(pendingOriginCandidate("m", [member, { ...member }])).toBeNull();
    expect(pendingOriginCandidate("m", [{ ...member, name: " " }])).toBeNull();
  });
  it("shows the origin without selecting or writing recipient data", () => {
    const { slot } = renderPending();
    expect(screen.getByText(body)).toBeTruthy();
    expect(screen.getByText("清志")).toBeTruthy();
    expect(screen.getByText(/起点メンバー（選択候補・未選択）/)).toBeTruthy();
    expect(slot.get()?.local.draft.recipientMemberIds).toEqual([]);
    expect(slot.dirty()).toBe(false);
    expect(io.create).not.toHaveBeenCalled();
    expect(io.enqueue).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("閉じる"));
    expect(slot.get()).toBeNull();
    expect(io.create).not.toHaveBeenCalled();
    expect(io.enqueue).not.toHaveBeenCalled();
  });
  it("manual input is still a normal retained draft; hint cannot replace it", () => {
    const { slot } = renderPending();
    fireEvent.change(screen.getByRole("textbox", { name: "スレッドへのメッセージ" }), {
      target: { value: "first" },
    });
    fireEvent.click(screen.getByLabelText("宛先の選択"));
    fireEvent.click(screen.getByRole("checkbox", { name: "既知の候補" }));
    expect(slot.get()?.local.draft).toEqual({ content: "first", recipientMemberIds: ["m"] });
    expect(screen.queryByText(/起点メンバー（選択候補・未選択）/)).toBeNull();
    fireEvent.click(screen.getByText("閉じる"));
    expect(slot.get()?.local.draft.content).toBe("first");
    expect(io.create).not.toHaveBeenCalled();
    expect(io.enqueue).not.toHaveBeenCalled();
  });
  it("hides origin content and hint when visibility, root eligibility or block becomes unknown", () => {
    const { show, setAllowed } = renderPending();
    setAllowed(false);
    show();
    expect(screen.queryByText(body)).toBeNull();
    expect(screen.queryByText(/起点メンバー（選択候補・未選択）/)).toBeNull();
    setAllowed(true);
    show({ blocked: true });
    expect(screen.queryByText(body)).toBeNull();
    show({ visible: false });
    expect(screen.queryByText(body)).toBeNull();
    expect(io.create).not.toHaveBeenCalled();
    expect(io.enqueue).not.toHaveBeenCalled();
  });
  it("does not restore cached origin after observed auth generation change", () => {
    const { show } = renderPending();
    expect(screen.getByText(body)).toBeTruthy();
    act(() => {
      io.snapshot = { ...io.snapshot, meta: { ...io.snapshot.meta, auth_generation: 2 } };
      for (const f of io.listeners) f(io.snapshot);
    });
    expect(screen.queryByText(body)).toBeNull();
    act(() => {
      io.snapshot = { ...io.snapshot, meta: { ...io.snapshot.meta, auth_generation: 1 } };
      for (const f of io.listeners) f(io.snapshot);
    });
    show();
    expect(screen.queryByText(body)).toBeNull();
    expect(io.create).not.toHaveBeenCalled();
    expect(io.enqueue).not.toHaveBeenCalled();
  });
});
