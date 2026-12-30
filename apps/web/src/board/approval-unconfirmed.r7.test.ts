// @vitest-environment jsdom
// Review round 7 regression tests: items 4-B, 7-B, 9-B, 10-A.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import {
  allocateOrderSeq,
  clearUnconfirmedApproval,
  currentOrderSeq,
  hasUnresolvedApproval,
  loadApprovalResolution,
  loadApprovalResolutionMeta,
  loadConfirmedResolutionFor,
  loadUnconfirmedApproval,
  newestResolutionEntry,
  saveApprovalResolution,
  saveUnconfirmedApproval,
  saveUnconfirmedApprovalStamped,
  supersedingResolution,
  type UnconfirmedApproval,
  updateApprovalResolutionProject,
} from "./approval-unconfirmed";

const record = (operationId: string): UnconfirmedApproval => ({
  job_id: "job-1",
  operation_id: operationId,
  approval_source: "job_detail",
});

const ENTRY_PREFIX = "ai-chat-app:u28:approval-resolution-entry:";
const SLOT_KEY = "ai-chat-app:u28:approval-resolution:job-1";
const SEQ_KEY = "ai-chat-app:u28:order-seq";

// Round 8, item 10-A: normal allocation premises a working shared lock
// manager; the environment provides one explicitly.
beforeEach(() => {
  installSerialLocks();
});

afterEach(() => {
  window.localStorage.clear();
  Reflect.deleteProperty(window.navigator, "locks");
  vi.restoreAllMocks();
});

describe("round 7, item 10-A: rejected shared-lock request is an allocation failure", () => {
  // A lock manager that REJECTS only the shared-counter lock (other lock
  // names are granted serially): allocation must fail (0) instead of
  // falling back to a per-tab chain that cannot stop cross-tab counter
  // regression.
  function rejectSeqLockOnly() {
    const tails = new Map<string, Promise<unknown>>();
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, callback: () => unknown) => {
          if (name === "ai-chat-app:u28:order-seq-lock") return Promise.reject(new Error("denied"));
          const previous = tails.get(name) ?? Promise.resolve();
          const run = previous.then(callback);
          tails.set(
            name,
            run.then(
              () => undefined,
              () => undefined,
            ),
          );
          return run;
        },
      },
    });
  }

  it("allocateOrderSeq returns 0 and the counter never moves", async () => {
    window.localStorage.setItem(SEQ_KEY, "5");
    rejectSeqLockOnly();
    await expect(allocateOrderSeq()).resolves.toBe(0);
    expect(currentOrderSeq()).toBe(5);
    expect(window.localStorage.getItem(SEQ_KEY)).toBe("5");
  });

  it("a brand-new record is not saved and a resolution is not published", async () => {
    rejectSeqLockOnly();
    await expect(saveUnconfirmedApprovalStamped(record("op-1"))).resolves.toBeNull();
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
    window.localStorage.setItem(
      "ai-chat-app:u28:unconfirmed-approval:job-1",
      JSON.stringify({ ...record("op-1"), saved_at: 1 }),
    );
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    expect(loadApprovalResolution("job-1")).toBeNull();
    expect(loadConfirmedResolutionFor("job-1", "op-1")).toBeNull();
  });
});

describe("round 7, item 4-B: in-flight publications are not confirmed results", () => {
  it("a pending per-operation entry alone confirms nothing and settles nothing", async () => {
    await saveUnconfirmedApproval(record("op-2"));
    const rec = loadUnconfirmedApproval("job-1");
    // Tab A mid-publication: the per-operation entry exists, the shared
    // slot write has not landed yet.
    window.localStorage.setItem(
      `${ENTRY_PREFIX}job-1:op-2`,
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-2",
        resolution: "success",
        at: Date.now(),
        seq: 99,
        record_seq: rec?.seq ?? 0,
        pending: true,
      }),
    );
    // Tab B's recovery must not adopt it as published.
    expect(loadConfirmedResolutionFor("job-1", "op-2")).toBeNull();
    expect(newestResolutionEntry("job-1")).toBeNull();
    expect(hasUnresolvedApproval("job-1")).toBe(true);
    // Completing the publication confirms it, reusing the pending seq.
    await expect(saveApprovalResolution("job-1", "op-2", "success")).resolves.toBe("published");
    expect(loadConfirmedResolutionFor("job-1", "op-2")?.resolution).toBe("success");
    expect(newestResolutionEntry("job-1")?.seq).toBe(99);
  });

  it("a slot write failure after another tab confirmed the entry does not erase the result", async () => {
    await saveUnconfirmedApproval(record("op-2"));
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === SLOT_KEY) {
        // Another tab completes the same operation's publication while
        // this tab's slot write is in flight, then the write fails.
        // Round 9: this tab's in-flight entry now lives on its own
        // staging key, so the other tab's completion is modelled by
        // writing ITS confirmed entry on the entry key directly (an
        // older build's pending row there is completed in place).
        const entryKey = `${ENTRY_PREFIX}job-1:op-2`;
        const raw = window.localStorage.getItem(entryKey);
        if (raw) {
          const row = JSON.parse(raw) as Record<string, unknown>;
          delete row.pending;
          original.call(this, entryKey, JSON.stringify(row));
        } else {
          original.call(
            this,
            entryKey,
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-2",
              resolution: "success",
              at: Date.now(),
              seq: 50,
              record_seq: 1,
              pub_token: "other-tab-token",
            }),
          );
        }
        throw new Error("quota");
      }
      return original.call(this, k, value);
    });
    await expect(saveApprovalResolution("job-1", "op-2", "success")).resolves.toBe("failed");
    // The confirmed entry written by the other tab survives the rollback.
    expect(loadConfirmedResolutionFor("job-1", "op-2")?.resolution).toBe("success");
  });

  it("reporting 'published' for an already-slotted result verifies the entry save", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    // Lose the per-operation entry; the slot alone remains.
    window.localStorage.removeItem(`${ENTRY_PREFIX}job-1:op-1`);
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k.startsWith(ENTRY_PREFIX)) throw new Error("quota");
      return original.call(this, k, value);
    });
    // The entry save cannot be verified, so this is a failure, not a
    // silent "published".
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("failed");
    vi.restoreAllMocks();
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    expect(loadConfirmedResolutionFor("job-1", "op-1")?.resolution).toBe("refusal");
  });
});

describe("round 7, item 9-B: delayed re-publication never rewrites causal order", () => {
  it("a late re-publish of an old operation keeps its original entry seq", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    const first = loadUnconfirmedApproval("job-1");
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    const entrySeq1 = newestResolutionEntry("job-1")?.seq;
    await clearUnconfirmedApproval("job-1", "op-1");
    // A newer operation resolves in between.
    await saveUnconfirmedApproval(record("op-2"));
    await expect(saveApprovalResolution("job-1", "op-2", "success")).resolves.toBe("published");
    await clearUnconfirmedApproval("job-1", "op-2");
    // The old operation's delayed re-publication must not re-stamp its
    // entry with a newer seq and invert the superseding judgement.
    await saveApprovalResolution("job-1", "op-1", "refusal");
    const entries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k?.startsWith(`${ENTRY_PREFIX}job-1:op-1`))
        entries.push(JSON.parse(window.localStorage.getItem(k) as string));
    }
    expect(entries).toHaveLength(1);
    expect(entries[0]?.seq).toBe(entrySeq1);
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-2",
      resolution: "success",
    });
    expect(supersedingResolution("job-1", "op-1", first?.seq, first?.saved_at)).toMatchObject({
      operation_id: "op-2",
      resolution: "success",
    });
  });
});

describe("round 7, item 7-B: project backfill onto an already-published resolution", () => {
  it("propagates a project learned after publication, preserving order stamps", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("published");
    await clearUnconfirmedApproval("job-1", "op-1");
    const before = loadApprovalResolutionMeta("job-1");
    expect(before?.project_id).toBeUndefined();
    await expect(updateApprovalResolutionProject("job-1", "p")).resolves.toBe(true);
    const after = loadApprovalResolutionMeta("job-1");
    expect(after?.project_id).toBe("p");
    expect(after?.seq).toBe(before?.seq);
    expect(after?.operation_id).toBe("op-1");
    // Idempotent once the project is known.
    await expect(updateApprovalResolutionProject("job-1", "p")).resolves.toBe(false);
  });
});
