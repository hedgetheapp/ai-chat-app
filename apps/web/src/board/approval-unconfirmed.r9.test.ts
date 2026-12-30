// @vitest-environment jsdom
// Review round 9 regression tests: items 4-B (rollback can no longer
// destroy another tab's confirmed entry — there is no entry deletion
// left in the publication path), 9-B (a confirmed entry that lands
// after the delayed publication's re-check is never rewritten), 9-C
// (slot-only state is distinguishable from a completed publication),
// 10 (direct confirmations notify subscribers).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import {
  hasUnresolvedApproval,
  loadConfirmedResolutionEntryFor,
  loadConfirmedResolutionFor,
  noteDirectlyConfirmedResolution,
  saveApprovalResolution,
  saveUnconfirmedApproval,
  subscribeUnconfirmedApprovals,
  type UnconfirmedApproval,
  unconfirmedApprovalsVersion,
} from "./approval-unconfirmed";

const record = (operationId: string): UnconfirmedApproval => ({
  job_id: "job-1",
  operation_id: operationId,
  approval_source: "job_detail",
});

const ENTRY_KEY = "ai-chat-app:u28:approval-resolution-entry:job-1:op-1";
const SLOT_KEY = "ai-chat-app:u28:approval-resolution:job-1";

beforeEach(() => {
  installSerialLocks();
});

afterEach(() => {
  window.localStorage.clear();
  Reflect.deleteProperty(window.navigator, "locks");
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("round 9, item 4-B: a failed publication never deletes or rewrites a confirmed entry", () => {
  it("the rollback removes only the attempt's own staging key, even when a confirmed entry lands mid-slot-write", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    const removedKeys: string[] = [];
    const originalRemove = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (
      this: Storage,
      k: string,
    ) {
      removedKeys.push(k);
      return originalRemove.call(this, k);
    });
    const originalSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === SLOT_KEY) {
        // Another tab confirms the SAME operation (its entry lands on
        // the entry key) while this tab's slot write is in flight;
        // then this tab's slot write fails and it rolls back.
        originalSet.call(
          this,
          ENTRY_KEY,
          JSON.stringify({
            job_id: "job-1",
            operation_id: "op-1",
            resolution: "success",
            at: Date.now(),
            seq: 50,
            record_seq: 1,
            pub_token: "other-tab-token",
          }),
        );
        throw new Error("quota");
      }
      return originalSet.call(this, k, value);
    });
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    // The other tab's confirmed entry is fully intact…
    const entry = JSON.parse(window.localStorage.getItem(ENTRY_KEY) as string) as Record<
      string,
      unknown
    >;
    expect(entry.pub_token).toBe("other-tab-token");
    expect(entry.seq).toBe(50);
    expect(loadConfirmedResolutionFor("job-1", "op-1")?.resolution).toBe("success");
    // …and the rollback never even attempted to remove the entry key:
    // every removal this publication performed names its own staging
    // key (":pending:" segment) and nothing else.
    expect(removedKeys).not.toContain(ENTRY_KEY);
    expect(removedKeys.every((k) => k.includes(":pending:"))).toBe(true);
    // No staging row is left behind either.
    const leftovers: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k?.includes(":pending:")) leftovers.push(k);
    }
    expect(leftovers).toEqual([]);
  });
});

describe("round 9, item 9-B: a confirmed entry landing after the re-check is adopted, never rewritten", () => {
  it("a delayed publication whose staging write is interrupted by another tab's confirmation keeps that entry's seq", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    const originalSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k.includes(":pending:")) {
        // This attempt passed its post-allocation re-check and is
        // about to stage; in that exact window the other tab confirms
        // the same operation with seq 8.
        originalSet.call(
          this,
          ENTRY_KEY,
          JSON.stringify({
            job_id: "job-1",
            operation_id: "op-1",
            resolution: "refusal",
            at: Date.now(),
            seq: 8,
            record_seq: 1,
            pub_token: "other-tab-token",
          }),
        );
      }
      return originalSet.call(this, k, value);
    });
    // The delayed attempt (its own allocated seq is lower) must adopt
    // the confirmed entry instead of rewriting it as seq 6.
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    const entry = JSON.parse(window.localStorage.getItem(ENTRY_KEY) as string) as Record<
      string,
      unknown
    >;
    expect(entry.seq).toBe(8);
    expect(entry.pub_token).toBe("other-tab-token");
    // The slot was not overwritten by the delayed attempt either (the
    // adoption happens before its slot write).
    expect(window.localStorage.getItem(SLOT_KEY)).toBeNull();
  });
});

describe("round 9, item 9-C: slot-only is not a completed publication", () => {
  it("loadConfirmedResolutionEntryFor separates a slot-only state from an entry-backed one", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    // The state a failed first publication leaves behind: slot stored,
    // confirmed entry never landed.
    window.localStorage.setItem(
      SLOT_KEY,
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "refusal",
        at: Date.now(),
        seq: 3,
        record_seq: 1,
      }),
    );
    expect(loadConfirmedResolutionFor("job-1", "op-1")?.resolution).toBe("refusal");
    expect(loadConfirmedResolutionEntryFor("job-1", "op-1")).toBeNull();
    // Completing the publication restores the entry.
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    expect(loadConfirmedResolutionEntryFor("job-1", "op-1")?.resolution).toBe("refusal");
  });
});

describe("round 9, item 10: direct confirmations notify subscribers", () => {
  it("noting a direct confirmation bumps the subscription version and lifts the suppression", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    expect(hasUnresolvedApproval("job-1")).toBe(true);
    const listener = vi.fn();
    const unsubscribe = subscribeUnconfirmedApprovals(listener);
    const before = unconfirmedApprovalsVersion();
    noteDirectlyConfirmedResolution("job-1", "op-1", "refusal");
    // Subscribers (the conversation status bar's external store) are
    // notified immediately — no unrelated notification is needed for
    // the reject button to become usable again.
    expect(unconfirmedApprovalsVersion()).toBeGreaterThan(before);
    expect(listener).toHaveBeenCalled();
    expect(hasUnresolvedApproval("job-1")).toBe(false);
    // Noting the same fact again is not a new change.
    const after = unconfirmedApprovalsVersion();
    noteDirectlyConfirmedResolution("job-1", "op-1", "refusal");
    expect(unconfirmedApprovalsVersion()).toBe(after);
    unsubscribe();
  });
});
