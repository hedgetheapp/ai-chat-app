// @vitest-environment jsdom
// Review round 8 regression tests: items 4-B, 7-B, 9-B, 10-A, 11 (unit level).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installRejectingLocks, installSerialLocks } from "../test/fake-locks";
import { resolveUnconfirmedApproval } from "./approval-recovery";
import {
  allocateOrderSeq,
  clearUnconfirmedApproval,
  currentOrderSeq,
  hasUnresolvedApproval,
  loadApprovalResolution,
  loadApprovalResolutionMeta,
  loadConfirmedResolutionFor,
  loadPendingBoardRefreshes,
  loadUnconfirmedApproval,
  newestResolutionEntry,
  saveApprovalResolution,
  savePendingBoardRefresh,
  saveUnconfirmedApproval,
  saveUnconfirmedApprovalStamped,
  type UnconfirmedApproval,
  updateApprovalResolutionProject,
} from "./approval-unconfirmed";

const mocks = vi.hoisted(() => ({
  approve: vi.fn(),
  targetState: vi.fn(),
}));
vi.mock("../conversation/api", () => ({ approveJobApi: mocks.approve }));
vi.mock("./api", () => ({ fetchApprovalTargetState: mocks.targetState }));

const record = (operationId: string): UnconfirmedApproval => ({
  job_id: "job-1",
  operation_id: operationId,
  approval_source: "job_detail",
});

const ENTRY_PREFIX = "ai-chat-app:u28:approval-resolution-entry:";
const SLOT_KEY = "ai-chat-app:u28:approval-resolution:job-1";
const SEQ_KEY = "ai-chat-app:u28:order-seq";
const RECORD_KEY = "ai-chat-app:u28:unconfirmed-approval:job-1";

beforeEach(() => {
  installSerialLocks();
});

afterEach(() => {
  window.localStorage.clear();
  Reflect.deleteProperty(window.navigator, "locks");
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("round 8, item 10-A: no monotonic allocation without the shared lock", () => {
  it("Web Locks not provided at all: allocation fails and the counter never moves", async () => {
    window.localStorage.setItem(SEQ_KEY, "5");
    Reflect.deleteProperty(window.navigator, "locks");
    await expect(allocateOrderSeq()).resolves.toBe(0);
    expect(currentOrderSeq()).toBe(5);
    // A brand-new record is not saved, a resolution is not published,
    // and a board debt is not persisted in an unordered form.
    await expect(saveUnconfirmedApprovalStamped(record("op-1"))).resolves.toBeNull();
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
    window.localStorage.setItem(RECORD_KEY, JSON.stringify({ ...record("op-1"), saved_at: 1 }));
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    expect(loadApprovalResolution("job-1")).toBeNull();
    await expect(savePendingBoardRefresh("job-1")).resolves.toBe(false);
    expect(loadPendingBoardRefreshes()).toEqual([]);
    expect(window.localStorage.getItem(SEQ_KEY)).toBe("5");
  });

  it("total lock rejection: allocation fails and the counter never moves", async () => {
    window.localStorage.setItem(SEQ_KEY, "7");
    installRejectingLocks();
    await expect(allocateOrderSeq()).resolves.toBe(0);
    expect(currentOrderSeq()).toBe(7);
    await expect(saveUnconfirmedApprovalStamped(record("op-1"))).resolves.toBeNull();
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
  });

  it("after the lock manager recovers, the same ID re-confirms, publishes and clears", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    installRejectingLocks();
    mocks.approve.mockRejectedValue(
      Object.assign(new Error("acceptance_conditions_changed"), {
        status: 409,
        code: "acceptance_conditions_changed",
      }),
    );
    // Under total rejection the direct result is the refusal, nothing
    // is published, and the record is kept for recovery.
    await expect(resolveUnconfirmedApproval(record("op-1"))).resolves.toBe("refusal");
    expect(loadApprovalResolution("job-1")).toBeNull();
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    // Locks recover: the same operation_id now publishes and clears.
    installSerialLocks();
    await expect(resolveUnconfirmedApproval(record("op-1"))).resolves.toBe("refusal");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-1",
      resolution: "refusal",
    });
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
    expect(mocks.approve).toHaveBeenCalledTimes(2);
  });

  it("a directly confirmed refusal lifts this tab's suppression for that operation only", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    // Only the counter's lock is rejected: allocation (and therefore
    // publication) fails, but the API result reaches this tab directly.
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
    mocks.approve.mockRejectedValue(
      Object.assign(new Error("acceptance_conditions_changed"), {
        status: 409,
        code: "acceptance_conditions_changed",
      }),
    );
    await expect(resolveUnconfirmedApproval(record("op-1"))).resolves.toBe("refusal");
    // Publication failed and the record survives, yet the operation
    // this tab confirmed directly is NOT unresolved (round-8 regression:
    // the conversation reject stayed disabled on exactly this path).
    expect(loadApprovalResolution("job-1")).toBeNull();
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    expect(hasUnresolvedApproval("job-1")).toBe(false);
    // A different, still-unconfirmed operation of the same job keeps
    // its suppression.
    window.localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ ...record("op-2"), saved_at: Date.now() }),
    );
    expect(hasUnresolvedApproval("job-1")).toBe(true);
  });
});

describe("round 8, item 4-B: publication ownership and first-publish durability", () => {
  it("the rollback never deletes another tab's confirmed entry in the check→delete window", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === SLOT_KEY) {
        // Another tab completes the SAME operation's publication while
        // this tab's slot write is in flight: the entry becomes a
        // confirmed entry owned by that other publication (different
        // ownership token), then this tab's slot write fails.
        // Round 9: this tab's in-flight entry now lives on its own
        // staging key, so the other tab's completion is modelled by
        // writing ITS confirmed entry on the entry key directly (an
        // older build's pending row there is completed in place).
        const entryKey = `${ENTRY_PREFIX}job-1:op-1`;
        const raw = window.localStorage.getItem(entryKey);
        if (raw) {
          const row = JSON.parse(raw) as Record<string, unknown>;
          delete row.pending;
          row.pub_token = "other-tab-token";
          original.call(this, entryKey, JSON.stringify(row));
        } else {
          original.call(
            this,
            entryKey,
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
        }
        throw new Error("quota");
      }
      return original.call(this, k, value);
    });
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    // The other tab's confirmed entry survived this tab's rollback.
    expect(loadConfirmedResolutionFor("job-1", "op-1")?.resolution).toBe("success");
    const entry = JSON.parse(
      window.localStorage.getItem(`${ENTRY_PREFIX}job-1:op-1`) as string,
    ) as Record<string, unknown>;
    expect(entry.pub_token).toBe("other-tab-token");
    expect(entry.pending).toBeUndefined();
  });

  it("a first publication whose confirmed entry cannot be stored is 'failed', not 'published'", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    const original = Storage.prototype.setItem;
    let entryWrites = 0;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k.startsWith(ENTRY_PREFIX)) {
        entryWrites += 1;
        // The pending write succeeds; the confirmed rewrite fails.
        if (entryWrites >= 2) throw new Error("quota");
      }
      return original.call(this, k, value);
    });
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    // The caller keeps the unconfirmed record for a same-ID recovery.
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    vi.restoreAllMocks();
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("published");
    expect(loadConfirmedResolutionFor("job-1", "op-1")?.resolution).toBe("success");
  });
});

describe("round 8, item 9-B: an entry published during the allocation wait keeps its seq", () => {
  it("a delayed re-publication adopts the seq another tab published while it waited", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    // Tab A's per-job publication lock is REJECTED (so A proceeds on
    // its local chain and does not hold the cross-tab job lock — the
    // reviewer's interleaving), and A's first seq-lock request is
    // gated: A parks inside its allocation wait while tab B, whose
    // requests are granted serially, publishes freely.
    let releaseGate: (() => void) | undefined;
    let gateArmed = true;
    let firstJobLock = true;
    const tails = new Map<string, Promise<unknown>>();
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, callback: () => unknown) => {
          if (name.includes("unconfirmed-approval-lock") && firstJobLock) {
            firstJobLock = false;
            return Promise.reject(new Error("denied"));
          }
          if (name === "ai-chat-app:u28:order-seq-lock" && gateArmed) {
            gateArmed = false;
            return new Promise<void>((resolve) => {
              releaseGate = resolve;
            }).then(callback);
          }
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
    const delayed = saveApprovalResolution("job-1", "op-1", "refusal");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(releaseGate).toBeDefined();
    // Tab B publishes the SAME operation, clears its record, then a
    // newer operation resolves in between.
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    const entrySeqB = newestResolutionEntry("job-1")?.seq;
    await clearUnconfirmedApproval("job-1", "op-1");
    await saveUnconfirmedApproval(record("op-2"));
    await expect(saveApprovalResolution("job-1", "op-2", "success")).resolves.toBe("published");
    await clearUnconfirmedApproval("job-1", "op-2");
    // Tab A resumes: its allocation now completes with a NEWER seq, but
    // the re-read after allocation finds B's confirmed entry for op-1,
    // so A must not re-stamp or overwrite anything.
    releaseGate?.();
    await expect(delayed).resolves.toBe("published");
    const entry = JSON.parse(
      window.localStorage.getItem(`${ENTRY_PREFIX}job-1:op-1`) as string,
    ) as Record<string, unknown>;
    expect(entry.seq).toBe(entrySeqB);
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-2",
      resolution: "success",
    });
  });
});

describe("round 8, item 7-B: project backfill on old-format (record_seq=0) copies", () => {
  const entryKey = `${ENTRY_PREFIX}job-1:op-1`;
  function seedOldFormatCopies(entryProject?: string, slotProject?: string) {
    const base = {
      job_id: "job-1",
      operation_id: "op-1",
      resolution: "success",
      at: 1000,
      record_seq: 0,
    };
    window.localStorage.setItem(
      entryKey,
      JSON.stringify({ ...base, seq: 1, ...(entryProject ? { project_id: entryProject } : {}) }),
    );
    window.localStorage.setItem(
      SLOT_KEY,
      JSON.stringify({ ...base, seq: 2, ...(slotProject ? { project_id: slotProject } : {}) }),
    );
  }

  it("a reader adopts a backfill stored on the entry copy only", async () => {
    seedOldFormatCopies("p", undefined);
    expect(loadApprovalResolutionMeta("job-1")?.project_id).toBe("p");
  });

  it("the backfill preserves each copy's original seq", async () => {
    seedOldFormatCopies(undefined, undefined);
    await expect(updateApprovalResolutionProject("job-1", "p")).resolves.toBe(true);
    const entry = JSON.parse(window.localStorage.getItem(entryKey) as string) as Record<
      string,
      unknown
    >;
    const slot = JSON.parse(window.localStorage.getItem(SLOT_KEY) as string) as Record<
      string,
      unknown
    >;
    expect(entry.project_id).toBe("p");
    expect(entry.seq).toBe(1);
    expect(entry.record_seq).toBe(0);
    expect(slot.project_id).toBe("p");
    expect(slot.seq).toBe(2);
    expect(slot.record_seq).toBe(0);
    expect(loadApprovalResolutionMeta("job-1")?.project_id).toBe("p");
  });
});

describe("round 8, item 11: the pre-write guard runs after the async save waits", () => {
  it("a failing guard writes nothing and reports through onGuardFailed", async () => {
    const onGuardFailed = vi.fn();
    await expect(
      saveUnconfirmedApprovalStamped(record("op-1"), {
        preWriteGuard: () => false,
        onGuardFailed,
      }),
    ).resolves.toBeNull();
    expect(onGuardFailed).toHaveBeenCalledTimes(1);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
  });

  it("a passing guard saves as before", async () => {
    const stamped = await saveUnconfirmedApprovalStamped(record("op-1"), {
      preWriteGuard: () => true,
    });
    expect(stamped?.operation_id).toBe("op-1");
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });
});
