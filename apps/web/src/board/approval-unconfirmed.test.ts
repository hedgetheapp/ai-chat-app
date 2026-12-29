// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingBoardRefresh,
  clearUnconfirmedApproval,
  hasUnresolvedApproval,
  loadApprovalResolution,
  loadConfirmedResolutionFor,
  loadPendingBoardRefreshes,
  loadUnconfirmedApproval,
  resolutionPredatesRecord,
  saveApprovalResolution,
  savePendingBoardRefresh,
  saveUnconfirmedApproval,
  type UnconfirmedApproval,
} from "./approval-unconfirmed";

const record = (operationId: string): UnconfirmedApproval => ({
  job_id: "job-1",
  operation_id: operationId,
  approval_source: "job_detail",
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
    const grants: Array<() => void> = [];
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, callback: () => unknown) => {
          names.push(name);
          return new Promise((resolve) => {
            grants.push(() => {
              Promise.resolve().then(callback).then(resolve, resolve);
            });
          });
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
    // checked-and-written outside the lock.
    expect(loadApprovalResolution("job-1")).toBeNull();
    expect(names).toHaveLength(5);
    expect(new Set(names).size).toBe(1);
    expect(names[0]).toContain("job-1");
    while (grants.length) {
      const grant = grants.shift();
      if (!grant) break;
      grant();
      // Let the granted callback finish and the next caller queue up.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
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
  it("persists, lists and clears a board refresh debt", () => {
    savePendingBoardRefresh("job-1");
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
    // The degraded publish of the older operation's refusal proceeds
    // under the local lock (availability for the confirmed outcome
    // itself), yet the newer success remains what readers adopt.
    await saveApprovalResolution("job-1", "op-1", "refusal");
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
    expect(
      supersedingResolution("job-1", "op-1", first?.seq, first?.saved_at),
    ).toMatchObject({ operation_id: "op-2", resolution: "success" });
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
