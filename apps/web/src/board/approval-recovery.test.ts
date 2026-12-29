// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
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

afterEach(() => {
  window.localStorage.clear();
  Reflect.deleteProperty(window.navigator, "locks");
  vi.clearAllMocks();
});

// Review item 8: a Web Locks failure while clearing the record (after the
// approve API has already confirmed an outcome) must not reclassify that
// outcome as unconfirmed. The approve call and the terminal bookkeeping
// are separate failure domains.
describe("resolveUnconfirmedApproval with Web Locks rejection on cleanup", () => {
  it("keeps a confirmed success a success when the record clear cannot take the lock", async () => {
    await saveUnconfirmedApproval(rec);
    rejectLocks();
    mocks.approve.mockResolvedValue({ status: "completed", successor_job_id: "job-next" });
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("success");
    // The confirmed outcome is still shared; only the record cleanup was
    // left undone (the record stays for a later resend).
    expect(loadApprovalResolution("job-1")).toEqual({
      job_id: "job-1",
      operation_id: "op-1",
      resolution: "success",
      at: expect.any(Number),
    });
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("keeps a definitive refusal a refusal when the record clear cannot take the lock", async () => {
    await saveUnconfirmedApproval(rec);
    rejectLocks();
    mocks.approve.mockRejectedValue(refusal("acceptance_conditions_changed"));
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("refusal");
    expect(loadApprovalResolution("job-1")?.resolution).toBe("refusal");
  });

  it("keeps a confirmed invalid_state ending when the record clear cannot take the lock", async () => {
    await saveUnconfirmedApproval(rec);
    rejectLocks();
    mocks.approve.mockRejectedValue(refusal("invalid_state"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "cancelled",
      target: { state: "explicit_null" },
    });
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("invalid_state");
    expect(loadApprovalResolution("job-1")?.resolution).toBe("invalid_state");
  });

  it("keeps a confirmed target_changed ending when the record clear cannot take the lock", async () => {
    await saveUnconfirmedApproval(rec);
    rejectLocks();
    mocks.approve.mockRejectedValue(refusal("approval_target_changed"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "waiting_approval",
      target: { state: "explicit_null" },
    });
    await expect(resolveUnconfirmedApproval(rec)).resolves.toBe("target_changed");
    expect(loadApprovalResolution("job-1")?.resolution).toBe("target_changed");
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
