import { describe, expect, it } from "vitest";
import {
  applyInitialRecipient,
  closeLocalPending,
  localInputRemaining,
  openLocalPending,
  type PendingThreadBinding,
  type PendingThreadLocal,
  updateLocalPending,
} from "./pending-thread-local";

// R3b 仕様（r3-separation-design.md §3.2）：起点メンバーの自動セットは
// baseline 契約で dirty と両立させる。自動セット分は入力として数えず、
// 利用者の変更は通常の下書きとして保全する。

const binding = (): PendingThreadBinding => ({
  parentId: "fixture-parent",
  projectId: "fixture-project",
  rootMessageId: "fixture-root",
  rootMemberId: "fixture-member",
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
  patch: { content?: string; recipientMemberIds?: readonly string[] },
): PendingThreadLocal {
  const result = updateLocalPending(state, state, b, patch);
  if (!result.ok || !result.state) throw new Error("fixture edit failed");
  return result.state;
}

describe("pending thread baseline and initial recipient (R3b)", () => {
  it("opens with a baseline equal to the empty draft and no input remaining", () => {
    const b = binding();
    const s = opened(b);
    expect(s.baseline).toEqual({ content: "", recipientMemberIds: [] });
    expect(localInputRemaining(s)).toBe(false);
  });

  it("auto-set updates draft and baseline together, so it is not user input", () => {
    const b = binding();
    const s = opened(b);
    const result = applyInitialRecipient(s, s, b, "fixture-member");
    if (!result.ok || !result.state) throw new Error("auto-set refused");
    expect(result.state.draft.recipientMemberIds).toEqual(["fixture-member"]);
    expect(result.state.baseline.recipientMemberIds).toEqual(["fixture-member"]);
    expect(localInputRemaining(result.state)).toBe(false);
    // 何も入力せず閉じたら、作成も破棄確認も発生しない前提として素直に閉じられる
    expect(closeLocalPending(result.state, result.state, b, true)).toEqual({
      ok: true,
      state: null,
    });
  });

  it("refuses auto-set after the user typed content", () => {
    const b = binding();
    const s = edited(opened(b), b, { content: "入力済み" });
    const result = applyInitialRecipient(s, s, b, "fixture-member");
    expect(result.ok).toBe(false);
    expect(result.state).toBe(s);
  });

  it("refuses auto-set after the user already chose a recipient", () => {
    const b = binding();
    const s = edited(opened(b), b, { recipientMemberIds: ["someone-else"] });
    const result = applyInitialRecipient(s, s, b, "fixture-member");
    expect(result.ok).toBe(false);
    expect(result.state).toBe(s);
  });

  it("refuses auto-set for a stale snapshot or a different binding", () => {
    const b = binding();
    const previous = opened(b);
    const current = edited(previous, b, { content: "" });
    expect(applyInitialRecipient(current, previous, b, "fixture-member").ok).toBe(false);
    const s = opened(b);
    expect(applyInitialRecipient(s, s, { ...b, rootMessageId: "other" }, "fixture-member").ok).toBe(
      false,
    );
  });

  it("treats a user change away from the auto-set recipient as a normal retained draft", () => {
    const b = binding();
    const s = opened(b);
    const applied = applyInitialRecipient(s, s, b, "fixture-member");
    if (!applied.ok || !applied.state) throw new Error("auto-set refused");
    const changed = edited(applied.state, b, { recipientMemberIds: ["someone-else"] });
    expect(localInputRemaining(changed)).toBe(true);
    expect(closeLocalPending(changed, changed, b, true)).toEqual({
      ok: false,
      state: changed,
      reason: "input_remaining",
    });
    const cleared = edited(applied.state, b, { recipientMemberIds: [] });
    expect(localInputRemaining(cleared)).toBe(true);
  });

  it("content typed after auto-set is retained input as usual", () => {
    const b = binding();
    const s = opened(b);
    const applied = applyInitialRecipient(s, s, b, "fixture-member");
    if (!applied.ok || !applied.state) throw new Error("auto-set refused");
    const typed = edited(applied.state, b, { content: "本文" });
    expect(localInputRemaining(typed)).toBe(true);
  });
});
