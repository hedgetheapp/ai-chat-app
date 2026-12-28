import { describe, expect, it } from "vitest";
import type { ConfirmedMessage, ConversationDisplayRow } from "../lib/outbox";
import type { PendingThreadBinding } from "./pending-thread-local";
import { verifiedPendingInitialRecipient } from "./pending-thread-origin";
import type { ConversationMember } from "./types";

// R3b 仕様（r3-separation-design.md §3.1）：初期宛先の自動セットは、
// verifiedPendingOrigin と同じ二重確認を通過した起点メンバーに限る。
// 検証できない場合は推測で補わない。

const member = {
  id: "m",
  name: "既知の候補",
  role_title: "",
  icon_preset_id: null,
  is_archived: false,
} as ConversationMember;
const binding = (patch: Partial<PendingThreadBinding> = {}): PendingThreadBinding => ({
  parentId: "p",
  projectId: null,
  rootMessageId: "r",
  rootMemberId: "m",
  path: "/",
  owner: Symbol(),
  surface: Symbol(),
  activation: Symbol(),
  ...patch,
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

describe("verifiedPendingInitialRecipient (R3b)", () => {
  it("returns the origin member id only for a verified ai_member root with a unique live candidate", () => {
    const b = binding();
    const root = V(b);
    expect(verifiedPendingInitialRecipient(b, [root], [root], [member], [member])).toBe("m");
  });

  it("returns null for a user root (no origin member to auto-set)", () => {
    const b = binding({ rootMemberId: null });
    const root = V(b, { sender_type: "user", sender_member_id: null, delivery_status: "accepted" });
    expect(verifiedPendingInitialRecipient(b, [root], [root], [member], [member])).toBeNull();
  });

  it("returns null when the candidate is absent, archived, duplicated or nameless", () => {
    const b = binding();
    const root = V(b);
    expect(verifiedPendingInitialRecipient(b, [root], [root], [member], [])).toBeNull();
    expect(
      verifiedPendingInitialRecipient(
        b,
        [root],
        [root],
        [member],
        [{ ...member, is_archived: true }],
      ),
    ).toBeNull();
    expect(
      verifiedPendingInitialRecipient(b, [root], [root], [member], [member, { ...member }]),
    ).toBeNull();
    expect(
      verifiedPendingInitialRecipient(b, [root], [root], [member], [{ ...member, name: " " }]),
    ).toBeNull();
  });

  it("returns null when shown and live rows disagree, or the root is not uniquely shown", () => {
    const b = binding();
    const root = V(b);
    expect(
      verifiedPendingInitialRecipient(
        b,
        [root],
        [V(b, { content_md: "別の内容" })],
        [member],
        [member],
      ),
    ).toBeNull();
    expect(verifiedPendingInitialRecipient(b, [root, root], [root], [member], [member])).toBeNull();
    expect(verifiedPendingInitialRecipient(b, [root], [], [member], [member])).toBeNull();
    expect(
      verifiedPendingInitialRecipient(
        b,
        [root],
        [V(b, { sender_member_id: "other" })],
        [member],
        [member],
      ),
    ).toBeNull();
  });
});
