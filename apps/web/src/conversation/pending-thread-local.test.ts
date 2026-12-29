import { describe, expect, it } from "vitest";
import {
  closeLocalPending,
  localInputRemaining,
  openLocalPending,
  type PendingThreadBinding,
  type PendingThreadLocal,
  updateLocalPending,
} from "./pending-thread-local";

const binding = (): PendingThreadBinding => ({
  parentId: "fixture-parent",
  projectId: "fixture-project",
  rootMessageId: "fixture-root",
  rootMemberId: null,
  path: "/fixture",
  owner: Symbol("fixture-owner"),
  surface: Symbol("fixture-surface"),
  activation: Symbol("fixture-activation"),
});

function opened(b: PendingThreadBinding): PendingThreadLocal {
  const result = openLocalPending(null, b, true);
  if (!result.ok || !result.state) throw new Error("fixture open failed");
  return result.state;
}

function edited(
  state: PendingThreadLocal,
  b: PendingThreadBinding,
  content: string,
  recipientMemberIds: readonly string[] = [],
): PendingThreadLocal {
  const result = updateLocalPending(state, state, b, { content, recipientMemberIds });
  if (!result.ok || !result.state) throw new Error("fixture edit failed");
  return result.state;
}

describe("local pending thread candidate (not a live thread or a send path)", () => {
  it("opens clean local state with no thread id and no persisted destination", () => {
    const b = binding();
    const s = opened(b);
    expect(s.kind).toBe("local_pending_thread");
    expect(s.binding).toEqual(b);
    expect(s).not.toHaveProperty("threadConversationId");
    expect(s.binding).not.toHaveProperty("id");
    expect(s.draft).toEqual({ content: "", recipientMemberIds: [] });
    expect(localInputRemaining(s)).toBe(false);
  });

  it("fails closed when the existing guard denies an open", () => {
    expect(openLocalPending(null, binding(), false)).toEqual({
      ok: false,
      state: null,
      reason: "existing_workspace_denied",
    });
  });

  it("does not reset a draft on a repeated rendering of the same activation", () => {
    const b = binding();
    const s = edited(opened(b), b, "未送信");
    expect(openLocalPending(s, b, true)).toEqual({ ok: true, state: s });
  });

  it("keeps the old draft when a different owner, surface, root, scope or generation asks to open", () => {
    const b = binding();
    const s = edited(opened(b), b, "残す");
    for (const other of [
      { ...b, owner: Symbol() },
      { ...b, surface: Symbol() },
      { ...b, rootMessageId: "other" },
      { ...b, rootMemberId: "other" },
      { ...b, parentId: "other" },
      { ...b, projectId: null },
      { ...b, path: "/other" },
      { ...b, activation: Symbol() },
    ]) {
      expect(openLocalPending(s, other, true)).toEqual({
        ok: false,
        state: s,
        reason: "owner_or_generation_changed",
      });
      expect(closeLocalPending(s, s, other, true)).toEqual({
        ok: false,
        state: s,
        reason: "owner_or_generation_changed",
      });
    }
  });

  it("preserves the current edit against an older snapshot, even for the same owner", () => {
    const b = binding();
    const previous = opened(b);
    const current = edited(previous, b, "新しい入力");
    expect(updateLocalPending(current, previous, b, { content: "" })).toEqual({
      ok: false,
      state: current,
      reason: "owner_or_generation_changed",
    });
    expect(closeLocalPending(current, previous, b, true)).toEqual({
      ok: false,
      state: current,
      reason: "owner_or_generation_changed",
    });
  });

  it("does not alias recipient arrays passed by a caller", () => {
    const b = binding();
    const ids = ["fixture-member"];
    const s = edited(opened(b), b, "本文", ids);
    ids.push("later-value");
    expect(s.draft.recipientMemberIds).toEqual(["fixture-member"]);
  });

  it("refuses close despite an upstream approval if local user input still remains", () => {
    const b = binding();
    for (const s of [
      edited(opened(b), b, "未送信"),
      edited(opened(b), b, " "),
      edited(opened(b), b, "", ["fixture-member"]),
    ]) {
      expect(localInputRemaining(s)).toBe(true);
      const result = closeLocalPending(s, s, b, true);
      expect(result).toEqual({ ok: false, state: s, reason: "input_remaining" });
      expect(result.state).toBe(s);
    }
  });

  it("refuses close on denial even for a clean draft", () => {
    const b = binding();
    const s = opened(b);
    expect(closeLocalPending(s, s, b, false)).toEqual({
      ok: false,
      state: s,
      reason: "existing_workspace_denied",
    });
  });

  it("closes empty local state without retaining a draft; a new activation is clean", () => {
    const b = binding();
    const s = opened(b);
    expect(closeLocalPending(s, s, b, true)).toEqual({ ok: true, state: null });
    const nextBinding = { ...b, activation: Symbol() };
    const next = opened(nextBinding);
    expect(next.draft).toEqual({ content: "", recipientMemberIds: [] });
    expect(updateLocalPending(next, s, b, { content: "late" }).ok).toBe(false);
  });

  it("only an explicit current edit can clear local input before normal guarded close", () => {
    const b = binding();
    const s = edited(opened(b), b, "入力", ["fixture-member"]);
    const cleared = edited(s, b, "", []);
    expect(localInputRemaining(cleared)).toBe(false);
    expect(closeLocalPending(cleared, cleared, b, true)).toEqual({ ok: true, state: null });
  });
});
