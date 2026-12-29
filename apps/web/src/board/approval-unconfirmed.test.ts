// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingBoardRefresh,
  clearUnconfirmedApproval,
  loadApprovalResolution,
  loadPendingBoardRefreshes,
  loadUnconfirmedApproval,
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
  it("publishes and reads back a confirmed resolution for the exact operation", () => {
    saveApprovalResolution("job-1", "op-1", "invalid_state");
    expect(loadApprovalResolution("job-1")).toEqual({
      job_id: "job-1",
      operation_id: "op-1",
      resolution: "invalid_state",
    });
    expect(loadApprovalResolution("job-2")).toBeNull();
  });

  // Review item 4-B: an old operation's late outcome must never overwrite
  // a newer operation's confirmed resolution in shared storage.
  it("refuses to overwrite a newer operation's resolution with an older one", async () => {
    await saveUnconfirmedApproval(record("op-2"));
    expect(saveApprovalResolution("job-1", "op-2", "success")).toBe(true);
    await clearUnconfirmedApproval("job-1", "op-2");
    // The op-1 attempt settles late, after op-2 already succeeded: its
    // refusal is not published and the shared success survives.
    expect(saveApprovalResolution("job-1", "op-1", "refusal")).toBe(false);
    expect(loadApprovalResolution("job-1")).toEqual({
      job_id: "job-1",
      operation_id: "op-2",
      resolution: "success",
    });
  });

  it("lets a genuinely newer operation supersede an older published resolution", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    expect(saveApprovalResolution("job-1", "op-1", "refusal")).toBe(true);
    await clearUnconfirmedApproval("job-1", "op-1");
    // A fresh approval (op-2) is created afterwards; while its record is
    // held, its own confirmed outcome replaces the older resolution.
    await saveUnconfirmedApproval(record("op-2"));
    expect(saveApprovalResolution("job-1", "op-2", "success")).toBe(true);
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
