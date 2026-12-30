// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import {
  allocateOrderSeq,
  clearPendingBoardRefresh,
  clearUnconfirmedApproval,
  currentOrderSeq,
  hasUnresolvedApproval,
  loadApprovalResolution,
  loadApprovalResolutionMeta,
  loadConfirmedResolutionFor,
  loadPendingBoardRefreshes,
  loadUnconfirmedApproval,
  resolutionPredatesRecord,
  saveApprovalResolution,
  savePendingBoardRefresh,
  saveUnconfirmedApproval,
  saveUnconfirmedApprovalStamped,
  type UnconfirmedApproval,
} from "./approval-unconfirmed";

const record = (operationId: string): UnconfirmedApproval => ({
  job_id: "job-1",
  operation_id: operationId,
  approval_source: "job_detail",
});

// Round 8, item 10-A: normal allocation/publication premises a working
// shared lock manager, so the test environment provides one explicitly
// (individual tests may replace it with rejecting/custom managers).
beforeEach(() => {
  installSerialLocks();
});

afterEach(() => {
  window.localStorage.clear();
  Reflect.deleteProperty(window.navigator, "locks");
});

describe("unconfirmed approval storage (multi-screen rules, §4-2/§5)", () => {
  it("saves and loads a record", async () => {
    await expect(saveUnconfirmedApproval(record("op-1"))).resolves.toBe(true);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("refuses to overwrite a different operation_id for the same job", async () => {
    await expect(saveUnconfirmedApproval(record("op-1"))).resolves.toBe(true);
    await expect(saveUnconfirmedApproval(record("op-2"))).resolves.toBe(false);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("re-saving the same operation_id is idempotent", async () => {
    await expect(saveUnconfirmedApproval(record("op-1"))).resolves.toBe(true);
    await expect(saveUnconfirmedApproval(record("op-1"))).resolves.toBe(true);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("clearing is limited to the matching operation_id", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    // A late outcome for another operation must not erase this record.
    await expect(clearUnconfirmedApproval("job-1", "op-2")).resolves.toBe(false);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    await expect(clearUnconfirmedApproval("job-1", "op-1")).resolves.toBe(true);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
  });

  it("keeps the saved project_id for a later board refresh", async () => {
    await saveUnconfirmedApproval({ ...record("op-1"), project_id: "proj-9" });
    expect(loadUnconfirmedApproval("job-1")?.project_id).toBe("proj-9");
  });
});

describe("unconfirmed approval storage (cross-tab races, review item 3)", () => {
  // Both "tabs" are driven through the same storage functions with their
  // operations started before either settles — the interleaving the lock
  // must serialize: A checks empty → B checks empty → B saves → A saves.
  it("two competing saves started together keep exactly the first record", async () => {
    const saveA = saveUnconfirmedApproval(record("op-1"));
    const saveB = saveUnconfirmedApproval(record("op-2"));
    const [a, b] = await Promise.all([saveA, saveB]);
    // Exactly one save wins; the loser is refused instead of overwriting.
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(a).toBe(true);
    expect(b).toBe(false);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("a save that starts while a matching clear is in flight is not erased by that clear", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    // A: clear op-1 (match check → remove). B: save op-2, started while A's
    // clear is still in flight. Without a lock spanning check→remove, A's
    // remove would land after B's save and erase op-2.
    const clearA = clearUnconfirmedApproval("job-1", "op-1");
    const saveB = saveUnconfirmedApproval(record("op-2"));
    const [cleared, saved] = await Promise.all([clearA, saveB]);
    expect(cleared).toBe(true);
    expect(saved).toBe(true);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-2");
  });

  it("a clear for an old ID started before a competing save never removes the new record", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    const saveB = saveUnconfirmedApproval(record("op-2"));
    const clearA = clearUnconfirmedApproval("job-1", "op-1");
    const [saved, cleared] = await Promise.all([saveB, clearA]);
    // The save is refused (op-1 still recorded when it gets the lock), and
    // the clear removes only op-1.
    expect(saved).toBe(false);
    expect(cleared).toBe(true);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
  });
});

describe("shared approval resolutions (review item 4)", () => {
  it("publishes and reads back a confirmed resolution for the exact operation", async () => {
    await expect(saveApprovalResolution("job-1", "op-1", "invalid_state")).resolves.toBe(
      "published",
    );
    expect(loadApprovalResolution("job-1")).toEqual({
      job_id: "job-1",
      operation_id: "op-1",
      resolution: "invalid_state",
      at: expect.any(Number),
    });
    expect(loadApprovalResolution("job-2")).toBeNull();
  });

  // Review item 4-B: an old operation's late outcome must never overwrite
  // a newer operation's confirmed resolution in shared storage.
  it("refuses to overwrite a newer operation's resolution with an older one", async () => {
    await saveUnconfirmedApproval(record("op-2"));
    await expect(saveApprovalResolution("job-1", "op-2", "success")).resolves.toBe("published");
    await clearUnconfirmedApproval("job-1", "op-2");
    // The op-1 attempt settles late, after op-2 already succeeded: its
    // refusal is not published and the shared success survives.
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("superseded");
    expect(loadApprovalResolution("job-1")).toEqual({
      job_id: "job-1",
      operation_id: "op-2",
      resolution: "success",
      at: expect.any(Number),
    });
  });

  it("lets a genuinely newer operation supersede an older published resolution", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    await clearUnconfirmedApproval("job-1", "op-1");
    // A fresh approval (op-2) is created afterwards; while its record is
    // held, its own confirmed outcome replaces the older resolution.
    await saveUnconfirmedApproval(record("op-2"));
    await expect(saveApprovalResolution("job-1", "op-2", "success")).resolves.toBe("published");
    expect(loadApprovalResolution("job-1")?.operation_id).toBe("op-2");
  });
});

describe("Web Locks request rejection (review item 8)", () => {
  function rejectLocks() {
    const error = Object.assign(new Error("lock unavailable"), { name: "SecurityError" });
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: vi.fn().mockRejectedValue(error) },
    });
  }

  it("turns a rejected lock request on save into a plain save failure", async () => {
    rejectLocks();
    await expect(saveUnconfirmedApproval(record("op-1"))).resolves.toBe(false);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
  });

  it("turns a rejected lock request on clear into 'not removed', never a throw", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    rejectLocks();
    await expect(clearUnconfirmedApproval("job-1", "op-1")).resolves.toBe(false);
    // The record stays for a later resend; the caller is not thrown into
    // reclassifying an already-confirmed outcome.
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });
});

describe("review round 4: publish serialization, confirmed-vs-unconfirmed, ordering", () => {
  // Item 4-B: the resolution publish (check + write) must run inside the
  // same per-job exclusive lock as record saves/clears. A manual lock
  // manager shared by every caller stands in for two tabs on Web Locks:
  // nothing may be written before its grant, grants run in call order,
  // and a newer operation's save+publish queued behind an older publish
  // still ends up as the stored resolution.
  it("4-B: resolution publication is serialized with saves under the shared per-job lock", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    const names: string[] = [];
    // A faithful Web Locks model: requests for one name run strictly in
    // order, each only after the previous callback's promise settles
    // (round 6: callbacks are async now — they allocate their order
    // stamps under the separate global seq lock while holding the job
    // lock — so a manager that grants the next same-name request early
    // would not model the real API). The very first request is gated so
    // the test can prove nothing is written before any grant.
    const tails = new Map<string, Promise<unknown>>();
    let releaseFirst: (() => void) | undefined;
    let firstPending = true;
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, callback: () => unknown) => {
          names.push(name);
          const previous = tails.get(name) ?? Promise.resolve();
          const current = previous.then(async () => {
            if (firstPending) {
              firstPending = false;
              await new Promise<void>((resolve) => {
                releaseFirst = resolve;
              });
            }
            return callback();
          });
          tails.set(
            name,
            current.then(
              () => undefined,
              () => undefined,
            ),
          );
          return current;
        },
      },
    });
    // Tab A publishes ID1's refusal; tab B (queued behind A on the same
    // lock) publishes the same refusal, clears ID1, saves ID2 and
    // publishes ID2's success.
    const publishA = saveApprovalResolution("job-1", "op-1", "refusal");
    const publishB1 = saveApprovalResolution("job-1", "op-1", "refusal");
    const clearB = clearUnconfirmedApproval("job-1", "op-1");
    const saveB = saveUnconfirmedApproval(record("op-2"));
    const publishB2 = saveApprovalResolution("job-1", "op-2", "success");
    // No grant yet: despite all five calls having started, nothing was
    // checked-and-written outside the lock. (Round 6: publications also
    // allocate their order stamps under the separate global seq lock,
    // so only the per-job lock requests are counted here — all five of
    // them, under one identical name.)
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(loadApprovalResolution("job-1")).toBeNull();
    const jobLockNames = names.filter((name) => name.includes("unconfirmed-approval-lock"));
    expect(jobLockNames).toHaveLength(5);
    expect(new Set(jobLockNames).size).toBe(1);
    expect(jobLockNames[0]).toContain("job-1");
    releaseFirst?.();
    await expect(publishA).resolves.toBe("published");
    await expect(publishB1).resolves.toBe("published");
    await expect(clearB).resolves.toBe(true);
    await expect(saveB).resolves.toBe(true);
    await expect(publishB2).resolves.toBe("published");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-2",
      resolution: "success",
    });
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-2");
  });

  // Item 8: a record whose operation already has a shared confirmed
  // resolution is confirmed, not unconfirmed — even while the record
  // itself is still in storage (its clear failed).
  it("8: a surviving record with a confirmed resolution for its ID is not unresolved", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    expect(hasUnresolvedApproval("job-1")).toBe(true);
    await saveApprovalResolution("job-1", "op-1", "refusal");
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    expect(loadConfirmedResolutionFor("job-1", "op-1")?.resolution).toBe("refusal");
    expect(loadConfirmedResolutionFor("job-1", "op-2")).toBeNull();
    expect(hasUnresolvedApproval("job-1")).toBe(false);
  });

  // Item 9: ordering is by publication time vs the record's save time,
  // never by the mere fact that the operation_id differs.
  it("9: a resolution published at/before a record's save is stale for that record", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    await saveApprovalResolution("job-1", "op-1", "refusal");
    const shared = loadApprovalResolution("job-1");
    if (!shared) throw new Error("resolution missing");
    const newer: UnconfirmedApproval = {
      ...record("op-2"),
      saved_at: shared.at,
    };
    expect(resolutionPredatesRecord(shared, newer)).toBe(true);
    expect(resolutionPredatesRecord(shared, { ...newer, saved_at: shared.at - 1 })).toBe(false);
    // Records without a stamp cannot be ordered and are never stale-proof.
    expect(resolutionPredatesRecord(shared, record("op-2"))).toBe(false);
    expect(resolutionPredatesRecord(shared, null)).toBe(false);
  });
});

describe("pending board refresh debts (review item 7)", () => {
  it("persists, lists and clears a board refresh debt", async () => {
    await savePendingBoardRefresh("job-1");
    const debts = loadPendingBoardRefreshes();
    expect(debts).toHaveLength(1);
    expect(debts[0]?.job_id).toBe("job-1");
    clearPendingBoardRefresh("job-1");
    expect(loadPendingBoardRefreshes()).toEqual([]);
  });
});

describe("review round 5: causal ordering under lock degradation and clock rollback", () => {
  // Item 4-B: when one tab's publish runs with a rejected Web Locks
  // request (local fallback only) and lands after a newer operation has
  // already resolved, the shared slot may flip — but readers must still
  // surface the newer operation's confirmed result, because every
  // outcome is also kept under its own operation's key and ordered by
  // the record seq of the operation it settles.
  it("4-B: a lock-degraded late publish does not hide the newer operation's result", async () => {
    await saveUnconfirmedApproval(record("op-2"));
    await expect(saveApprovalResolution("job-1", "op-2", "success")).resolves.toBe("published");
    await clearUnconfirmedApproval("job-1", "op-2");
    const error = Object.assign(new Error("lock unavailable"), { name: "SecurityError" });
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: vi.fn().mockRejectedValue(error) },
    });
    // Round 8, item 10-A: with every lock request rejected, the older
    // operation's publish no longer proceeds under a local-only lock —
    // it is refused ("superseded" by the newer operation's shared
    // result, before any allocation is even attempted) — and the newer
    // success remains what readers adopt.
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("superseded");
    expect(loadConfirmedResolutionFor("job-1", "op-1")).toBeNull();
    expect(loadConfirmedResolutionFor("job-1", "op-2")?.resolution).toBe("success");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-2",
      resolution: "success",
    });
  });

  // Item 9: ordering is causal. A record saved after another operation's
  // resolution is never settled by it — regardless of timestamps.
  it("9: supersedingResolution requires causal proof, not a different ID", async () => {
    const { supersedingResolution } = await import("./approval-unconfirmed");
    await saveUnconfirmedApproval(record("op-1"));
    const first = loadUnconfirmedApproval("job-1");
    await saveApprovalResolution("job-1", "op-1", "refusal");
    await clearUnconfirmedApproval("job-1", "op-1");
    await saveUnconfirmedApproval(record("op-2"));
    const second = loadUnconfirmedApproval("job-1");
    // While op-2's record is held, op-1's resolution cannot supersede it.
    expect(supersedingResolution("job-1", "op-2", second?.seq, second?.saved_at)).toBeNull();
    // op-2 resolves and is cleared; op-3 is saved afterwards. op-2's
    // resolution supersedes a late op-1 outcome by record order alone.
    await saveApprovalResolution("job-1", "op-2", "success");
    await clearUnconfirmedApproval("job-1", "op-2");
    expect(supersedingResolution("job-1", "op-1", first?.seq, first?.saved_at)).toMatchObject({
      operation_id: "op-2",
      resolution: "success",
    });
  });

  it("9: records carry a monotonic seq that never goes backwards", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    const first = loadUnconfirmedApproval("job-1");
    await clearUnconfirmedApproval("job-1", "op-1");
    await saveUnconfirmedApproval(record("op-2"));
    const second = loadUnconfirmedApproval("job-1");
    expect(first?.seq).toBeGreaterThan(0);
    expect(second?.seq).toBeGreaterThan(first?.seq ?? 0);
  });
});

describe("review round 6: shared counter atomicity, publication durability, legacy ordering", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const SEQ_KEY = "ai-chat-app:u28:order-seq";
  const ENTRY_PREFIX = "ai-chat-app:u28:approval-resolution-entry:";

  function failWritesFor(predicate: (key: string) => boolean) {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (predicate(k)) throw new Error("quota");
      return original.call(this, k, value);
    });
  }

  // Item 10-A: allocations from independent module instances (separate
  // tabs) sharing one storage and one lock manager are strictly
  // increasing and never duplicate or regress, even when started
  // concurrently across different jobs.
  it("10-A: concurrent allocations across independent module instances never regress or duplicate", async () => {
    let tail: Promise<unknown> = Promise.resolve();
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: {
        request: (_name: string, callback: () => unknown) => {
          const run = tail.then(callback);
          tail = run.then(
            () => undefined,
            () => undefined,
          );
          return run;
        },
      },
    });
    const first = await import("./approval-unconfirmed");
    vi.resetModules();
    const second = await import("./approval-unconfirmed");
    const seqs = await Promise.all([
      first.allocateOrderSeq(),
      second.allocateOrderSeq(),
      first.allocateOrderSeq(),
      second.allocateOrderSeq(),
      second.allocateOrderSeq(),
    ]);
    expect(new Set(seqs).size).toBe(5);
    expect([...seqs].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(second.currentOrderSeq()).toBe(5);
    expect(window.localStorage.getItem(SEQ_KEY)).toBe("5");
  });

  // Item 10-B: when the counter cannot be persisted, allocation reports
  // failure (0) and callers do not fall back to wall-clock ordering: a
  // new record is not saved, and a resolution is reported unpublished
  // with nothing written.
  it("10-B: allocation failure blocks new records and publications instead of degrading to wall clock", async () => {
    failWritesFor((k) => k === SEQ_KEY);
    await expect(allocateOrderSeq()).resolves.toBe(0);
    await expect(saveUnconfirmedApprovalStamped(record("op-1"))).resolves.toBeNull();
    await expect(saveUnconfirmedApproval(record("op-1"))).resolves.toBe(false);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
    vi.restoreAllMocks();
    await saveUnconfirmedApproval(record("op-1"));
    failWritesFor((k) => k === SEQ_KEY);
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    expect(loadApprovalResolution("job-1")).toBeNull();
    expect(loadConfirmedResolutionFor("job-1", "op-1")).toBeNull();
    // The record survives for a same-ID resend once storage recovers.
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  // Item 4-B: when the per-operation entry cannot be stored (quota),
  // the publication as a whole fails and the shared slot is NOT
  // overwritten — so a late older publish can never become the only
  // surviving copy of the newest result, and the newest operation's
  // record stays for recovery.
  it("4-B: an entry write failure makes the publication fail without touching the shared slot", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    await clearUnconfirmedApproval("job-1", "op-1");
    await saveUnconfirmedApproval(record("op-2"));
    failWritesFor((k) => k.startsWith(ENTRY_PREFIX));
    await expect(saveApprovalResolution("job-1", "op-2", "success")).resolves.toBe("failed");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-1",
      resolution: "refusal",
    });
    expect(loadConfirmedResolutionFor("job-1", "op-2")).toBeNull();
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-2");
    // Once capacity recovers, the same publication succeeds and the
    // newest result is the one readers adopt.
    vi.restoreAllMocks();
    await expect(saveApprovalResolution("job-1", "op-2", "success")).resolves.toBe("published");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-2",
      resolution: "success",
    });
    expect(loadConfirmedResolutionFor("job-1", "op-2")?.resolution).toBe("success");
  });

  // Item 9-B (legacy side): a seq-less record that carries only saved_at
  // is ordered against a newer operation's resolution by the causal
  // entry proof, not by the wall clock — a 60s rollback must not let
  // the older operation's late outcome win.
  it("9-B: a seq-less legacy record is superseded by causal entry order, not the rolled-back clock", async () => {
    const { supersedingResolution } = await import("./approval-unconfirmed");
    let nowMs = 1_700_000_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      // op-1 in the old format: saved_at only, no seq (written raw).
      window.localStorage.setItem(
        "ai-chat-app:u28:unconfirmed-approval:job-1",
        JSON.stringify({
          job_id: "job-1",
          operation_id: "op-1",
          approval_source: "job_detail",
          saved_at: nowMs,
        }),
      );
      await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
      await clearUnconfirmedApproval("job-1", "op-1");
      // The clock rolls back before op-2 is saved and resolved, so every
      // wall-clock stamp of op-2 predates op-1's saved_at.
      nowMs -= 60_000;
      await saveUnconfirmedApproval(record("op-2"));
      await expect(saveApprovalResolution("job-1", "op-2", "success")).resolves.toBe("published");
      await clearUnconfirmedApproval("job-1", "op-2");
      const meta = loadApprovalResolutionMeta("job-1");
      expect(meta?.operation_id).toBe("op-2");
      expect(meta?.at).toBeLessThan(nowMs + 60_000);
      expect(supersedingResolution("job-1", "op-1", undefined, nowMs + 60_000)).toMatchObject({
        operation_id: "op-2",
        resolution: "success",
      });
    } finally {
      dateSpy.mockRestore();
    }
  });

  // Item 9-B (tap path): the stamped record returned by the save is the
  // one carrying the persisted seq, so the normal tap path orders late
  // outcomes causally from the start.
  it("9-B: saveUnconfirmedApprovalStamped returns the persisted seq", async () => {
    const stamped = await saveUnconfirmedApprovalStamped(record("op-1"));
    expect(stamped?.operation_id).toBe("op-1");
    expect(stamped?.seq).toBeGreaterThan(0);
    expect(loadUnconfirmedApproval("job-1")?.seq).toBe(stamped?.seq);
    expect(currentOrderSeq()).toBe(stamped?.seq);
  });
});
