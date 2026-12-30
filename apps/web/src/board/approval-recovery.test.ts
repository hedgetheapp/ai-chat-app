// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import { resolveUnconfirmedApproval } from "./approval-recovery";
import {
  clearUnconfirmedApproval,
  loadApprovalResolution,
  loadUnconfirmedApproval,
  saveApprovalResolution,
  saveUnconfirmedApproval,
  type UnconfirmedApproval,
} from "./approval-unconfirmed";

const mocks = vi.hoisted(() => ({
  approve: vi.fn(),
  targetState: vi.fn(),
}));

vi.mock("../conversation/api", () => ({ approveJobApi: mocks.approve }));
vi.mock("./api", () => ({ fetchApprovalTargetState: mocks.targetState }));

const rec: UnconfirmedApproval = {
  job_id: "job-1",
  operation_id: "op-1",
  approval_source: "job_detail",
  document_id: "rev-1",
  revision: 3,
};

const refusal = (code: string) => Object.assign(new Error(code), { status: 409, code });

function rejectLocks() {
  const error = Object.assign(new Error("lock unavailable"), { name: "SecurityError" });
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: vi.fn().mockRejectedValue(error) },
  });
}

// Round 8, item 10-A: normal allocation/publication premises a working
// shared lock manager; the environment provides one explicitly.
beforeEach(() => {
  installSerialLocks();
});

afterEach(() => {
  window.localStorage.clear();
  Reflect.deleteProperty(window.navigator, "locks");
  vi.clearAllMocks();
});

// Review item 8 + round 8, item 10-A: the failure domains are split.
// - When only the record CLEAR (deletion) cannot take its lock, an
//   already-published confirmed outcome stays shared (covered elsewhere).
// - When the lock manager rejects EVERYTHING (this describe), no causal
//   seq can be allocated, so publication itself fails: nothing is
//   shared and the counter does not move. The directly confirmed server
//   result is STILL the return value (never reclassified as
//   unconfirmed), and the record stays for a same-ID recovery once the
//   lock manager recovers (see the round-8 recovery test file).
describe("resolveUnconfirmedApproval with total Web Locks rejection", () => {
  it("keeps a confirmed success a success, unpublished, with the record kept", async () => {
    await saveUnconfirmedApproval(rec);
    rejectLocks();
    mocks.approve.mockResolvedValue({ status: "completed", successor_job_id: "job-next" });
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("success");
    // Changed in round 8 (item 10-A): under total rejection the outcome
    // can no longer be PUBLISHED (no monotonic seq is available), so
    // shared storage stays empty; the direct result and the record are
    // what survive.
    expect(loadApprovalResolution("job-1")).toBeNull();
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("keeps a definitive refusal a refusal, unpublished, with the record kept", async () => {
    await saveUnconfirmedApproval(rec);
    rejectLocks();
    mocks.approve.mockRejectedValue(refusal("acceptance_conditions_changed"));
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("refusal");
    expect(loadApprovalResolution("job-1")).toBeNull();
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("keeps a confirmed invalid_state ending, unpublished, with the record kept", async () => {
    await saveUnconfirmedApproval(rec);
    rejectLocks();
    mocks.approve.mockRejectedValue(refusal("invalid_state"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "cancelled",
      target: { state: "explicit_null" },
    });
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("invalid_state");
    expect(loadApprovalResolution("job-1")).toBeNull();
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("keeps a confirmed target_changed ending, unpublished, with the record kept", async () => {
    await saveUnconfirmedApproval(rec);
    rejectLocks();
    mocks.approve.mockRejectedValue(refusal("approval_target_changed"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "waiting_approval",
      target: { state: "explicit_null" },
    });
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("target_changed");
    expect(loadApprovalResolution("job-1")).toBeNull();
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });
});

// Round 9, item 10 (restored separation): deletion-ONLY failure. The
// per-job lock request is rejected — so the record CLEAR (which takes
// that lock strictly) fails — while every other lock (the shared seq
// counter, and the publication's fall-back-tolerant lock) still works.
// Publication therefore SUCCEEDS and the confirmed outcome is shared;
// only the cleanup is left undone and the record survives. Round 8
// replaced these four cases with total-rejection (unpublished) cases
// above; both conditions are now covered independently.
describe("resolveUnconfirmedApproval when only the record clear fails (item 8, restored)", () => {
  function rejectOnlyJobLock() {
    const error = Object.assign(new Error("lock unavailable"), { name: "SecurityError" });
    const tails = new Map<string, Promise<unknown>>();
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, callback: () => unknown) => {
          if (name.includes("unconfirmed-approval-lock")) return Promise.reject(error);
          const previous = tails.get(name) ?? Promise.resolve();
          const run = previous.then(callback, callback);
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

  it("publishes a confirmed success and keeps the record when only the clear fails", async () => {
    await saveUnconfirmedApproval(rec);
    rejectOnlyJobLock();
    mocks.approve.mockResolvedValue({ status: "completed", successor_job_id: "job-next" });
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("success");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-1",
      resolution: "success",
    });
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("publishes a definitive refusal and keeps the record when only the clear fails", async () => {
    await saveUnconfirmedApproval(rec);
    rejectOnlyJobLock();
    mocks.approve.mockRejectedValue(refusal("acceptance_conditions_changed"));
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("refusal");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-1",
      resolution: "refusal",
    });
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("publishes an invalid_state ending and keeps the record when only the clear fails", async () => {
    await saveUnconfirmedApproval(rec);
    rejectOnlyJobLock();
    mocks.approve.mockRejectedValue(refusal("invalid_state"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "cancelled",
      target: { state: "explicit_null" },
    });
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("invalid_state");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-1",
      resolution: "invalid_state",
    });
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("publishes a target_changed ending and keeps the record when only the clear fails", async () => {
    await saveUnconfirmedApproval(rec);
    rejectOnlyJobLock();
    mocks.approve.mockRejectedValue(refusal("approval_target_changed"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "waiting_approval",
      target: { state: "explicit_null" },
    });
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("target_changed");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-1",
      resolution: "target_changed",
    });
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });
});

// Review round 4, item 9: when publishing the NEW operation's confirmed
// resolution fails (storage quota on the resolution key), the record
// must survive — it is the only channel left that can re-confirm the
// outcome — and the older operation's shared resolution stays untouched.
describe("resolveUnconfirmedApproval when publishing the new resolution fails (item 9)", () => {
  // The setItem spy must not leak into later tests (the file-level
  // afterEach only clears mocks, it does not restore spies).
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const resolutionKey = "ai-chat-app:u28:approval-resolution:job-1";
  function failResolutionWrites() {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === resolutionKey) throw new Error("quota");
      return original.call(this, key, value);
    });
  }

  it("keeps the record and the old shared refusal when a new success cannot be published", async () => {
    await saveUnconfirmedApproval(rec);
    await saveApprovalResolution("job-1", "op-1", "refusal");
    await clearUnconfirmedApproval("job-1", "op-1");
    const newer: UnconfirmedApproval = { ...rec, operation_id: "op-2" };
    await saveUnconfirmedApproval(newer);
    failResolutionWrites();
    mocks.approve.mockResolvedValue({ status: "completed", successor_job_id: "job-next" });
    await expect(resolveUnconfirmedApproval(newer)).resolves.toBe("success");
    // The directly confirmed success is the return value, the record is
    // kept for a same-ID re-confirmation, and the stale refusal was not
    // replaced — nor was the record dropped leaving it as the only word.
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-2");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-1",
      resolution: "refusal",
    });
  });

  it("keeps the record when a new invalid_state ending cannot be published", async () => {
    await saveUnconfirmedApproval(rec);
    await saveApprovalResolution("job-1", "op-1", "refusal");
    await clearUnconfirmedApproval("job-1", "op-1");
    const newer: UnconfirmedApproval = { ...rec, operation_id: "op-2" };
    await saveUnconfirmedApproval(newer);
    failResolutionWrites();
    mocks.approve.mockRejectedValue(refusal("invalid_state"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "cancelled",
      target: { state: "explicit_null" },
    });
    await expect(resolveUnconfirmedApproval(newer)).resolves.toBe("invalid_state");
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-2");
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-1",
      resolution: "refusal",
    });
  });
});

// Review round 4, item 8: a record that survived a failed clear already
// has its outcome confirmed in shared storage. Resolving it again must
// not resend the approval — it only retries the cleanup bookkeeping.
describe("resolveUnconfirmedApproval for an already-confirmed record (item 8)", () => {
  it("returns the confirmed outcome without resending, and retries the clear", async () => {
    await saveUnconfirmedApproval(rec);
    await saveApprovalResolution("job-1", "op-1", "refusal");
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("refusal");
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
  });
});

// Review item 4-B at the shared-storage boundary: a late success replay
// for an old operation resolves locally, but publishing it must not
// overwrite the newer operation's confirmed resolution.
describe("resolveUnconfirmedApproval publishing guard (review item 4-B)", () => {
  it("does not overwrite a newer operation's shared resolution with a late old outcome", async () => {
    // op-2 (newer) already resolved successfully elsewhere and its record
    // was cleared; op-1's delayed response now arrives as a success replay.
    const newer: UnconfirmedApproval = { ...rec, operation_id: "op-2" };
    await saveUnconfirmedApproval(newer);
    await saveApprovalResolution("job-1", "op-2", "success");
    await clearUnconfirmedApproval("job-1", "op-2");
    mocks.approve.mockResolvedValue({ status: "completed", successor_job_id: "job-next" });
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("success");
    expect(loadApprovalResolution("job-1")).toEqual({
      job_id: "job-1",
      operation_id: "op-2",
      resolution: "success",
      at: expect.any(Number),
    });
  });
});
