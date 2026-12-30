// @vitest-environment jsdom
// Review round 12 regression tests:
// - items 4-B①/7-B①: a completion whose complement (project / record
//   order) cannot be persisted onto BOTH published copies — the slot
//   reflection in the entry-completion branch, or both final-repair
//   writes in a fresh publication — must NOT be reported "published",
//   and the unconfirmed record must be kept so a later recovery can
//   retry the complement. The completed information is staged as
//   evidence in the meantime.
// - item 7-B②: a complement saved by another tab between publication
//   and record removal (it waited out the publication lock) is
//   reflected onto the published copies inside the removal lock
//   before the record is deleted; when the reflection cannot be
//   stored anywhere, the record is kept.
// - item 9-B②: a restored slot row must not retain slot_seq — the
//   field is consumed to decide the restored seq, and keeping it made
//   restored rows larger than normal slot rows, so a re-restore
//   under a tight quota failed and rewound the shared result.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import { resolveUnconfirmedApproval } from "./approval-recovery";
import {
  clearUnconfirmedApprovalAfterPublish,
  loadApprovalResolutionMeta,
  loadUnconfirmedApproval,
  saveApprovalResolution,
  saveUnconfirmedApprovalStamped,
  type ApprovalResolutionKind,
  type UnconfirmedApproval,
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

const SLOT_KEY = "ai-chat-app:u28:approval-resolution:job-1";
const RECORD_KEY = "ai-chat-app:u28:unconfirmed-approval:job-1";
const entryKey = (operationId: string) =>
  `ai-chat-app:u28:approval-resolution-entry:job-1:${operationId}`;

function stagingKeysFor(operationId: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const key = window.localStorage.key(i);
    if (key?.includes(`:${operationId}:pending:`)) keys.push(key);
  }
  return keys;
}

function readRow(key: string): Record<string, unknown> {
  return JSON.parse(window.localStorage.getItem(key) as string) as Record<string, unknown>;
}

beforeEach(() => {
  installSerialLocks();
});

afterEach(() => {
  window.localStorage.clear();
  Reflect.deleteProperty(window.navigator, "locks");
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("round 12, items 4-B①/7-B①: slot reflection fails on quota in the entry-completion branch", () => {
  it.each(["success", "refusal"] as ApprovalResolutionKind[])(
    "tab B's completion (%s) is not 'published' and the record is kept while the slot cannot carry it; a later recovery completes both copies, even after a delayed stale entry write displaced B's entry",
    async (kind) => {
      // Tab A publishes first, but its confirmed-entry write fails on
      // quota: slot only, staging retained (the round-11 fixture).
      const stored = await saveUnconfirmedApprovalStamped(record("op-1"));
      expect(stored).not.toBeNull();
      const originalSet = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        k: string,
        value: string,
      ) {
        if (k === entryKey("op-1")) throw new Error("quota");
        return originalSet.call(this, k, value);
      });
      await expect(
        saveApprovalResolution("job-1", "op-1", kind, { recordSeq: stored?.seq }),
      ).resolves.toBe("failed");
      vi.restoreAllMocks();

      // Tab B completes the entry (its entry write succeeds) but the
      // slot reflection alone fails on quota.
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        k: string,
        value: string,
      ) {
        if (k === SLOT_KEY) throw new Error("quota");
        return originalSet.call(this, k, value);
      });
      const tabB: UnconfirmedApproval = { ...record("op-1"), seq: 8, project_id: "p" };
      await expect(
        saveApprovalResolution("job-1", "op-1", kind, { recordSeq: 8, projectId: "p" }),
      ).resolves.toBe("failed");
      // The entry carries the completion, the slot does not — and the
      // completion is staged as evidence instead of being dropped.
      const entryAfterB = readRow(entryKey("op-1"));
      expect(entryAfterB.record_seq).toBe(8);
      expect(entryAfterB.project_id).toBe("p");
      const slotAfterB = readRow(SLOT_KEY);
      expect(slotAfterB.record_seq).not.toBe(8);
      expect(slotAfterB.project_id).toBeUndefined();
      expect(stagingKeysFor("op-1").length).toBeGreaterThan(0);

      // Through the real recovery path the outcome is confirmed, but
      // the record is NOT cleared while the slot cannot carry the
      // completion (the quota failure is still in force).
      await expect(resolveUnconfirmedApproval(tabB)).resolves.toBe(kind);
      expect(mocks.approve).not.toHaveBeenCalled();
      expect(loadUnconfirmedApproval("job-1")).not.toBeNull();

      // Tab A's delayed stale entry write now lands, displacing B's
      // completed entry with A's older snapshot (no project, the
      // record order A started from) — the exact overwrite that used
      // to erase the complement from both copies.
      const staleEntry = {
        job_id: "job-1",
        operation_id: "op-1",
        resolution: kind,
        at: Date.now(),
        seq: slotAfterB.entry_seq as number,
        record_seq: stored?.seq ?? 0,
      };
      window.localStorage.setItem(entryKey("op-1"), JSON.stringify(staleEntry));

      // Capacity recovered: the kept record drives one more recovery,
      // which now completes BOTH copies from the caller's complement.
      vi.restoreAllMocks();
      await expect(resolveUnconfirmedApproval(tabB)).resolves.toBe(kind);
      expect(loadUnconfirmedApproval("job-1")).toBeNull();
      const entryFinal = readRow(entryKey("op-1"));
      expect(entryFinal.record_seq).toBe(8);
      expect(entryFinal.project_id).toBe("p");
      const slotFinal = readRow(SLOT_KEY);
      expect(slotFinal.record_seq).toBe(8);
      expect(slotFinal.project_id).toBe("p");
      expect(loadApprovalResolutionMeta("job-1")).toMatchObject({
        operation_id: "op-1",
        record_seq: 8,
        project_id: "p",
      });
    },
  );
});

describe("round 12, item 7-B①: both final-repair writes fail on quota in a fresh publication", () => {
  it("the publication is 'failed', the record and the staged complement are kept, and a retry publishes the complement", async () => {
    // Old-format record: no seq, no project.
    window.localStorage.setItem(RECORD_KEY, JSON.stringify({ ...record("op-1"), saved_at: 1000 }));
    const originalSet = Storage.prototype.setItem;
    let sabotageRepair = false;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === entryKey("op-1")) {
        const row = JSON.parse(value) as Record<string, unknown>;
        if (row.pending !== true && !sabotageRepair) {
          // Tab B's complement lands exactly in tab A's confirmed
          // entry-write window: the stored record gains project p
          // and its first causal seq (9). From here on, every repair
          // write to a published copy fails on quota.
          sabotageRepair = true;
          originalSet.call(
            this,
            RECORD_KEY,
            JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 9, project_id: "p" }),
          );
          return originalSet.call(this, k, value);
        }
      }
      if (sabotageRepair && (k === entryKey("op-1") || k === SLOT_KEY)) {
        throw new Error("quota");
      }
      return originalSet.call(this, k, value);
    });
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    // The record (the complement's only remaining home) is kept, and
    // this attempt's staging row was refreshed with the complement.
    const held = loadUnconfirmedApproval("job-1");
    expect(held).toMatchObject({ operation_id: "op-1", seq: 9, project_id: "p" });
    const staging = stagingKeysFor("op-1");
    expect(staging.length).toBeGreaterThan(0);
    const stagedRow = readRow(staging[0] as string);
    expect(stagedRow.project_id).toBe("p");
    expect(stagedRow.record_seq).toBe(9);
    // Neither published copy carries the complement yet.
    expect(readRow(entryKey("op-1")).project_id).toBeUndefined();
    expect(readRow(SLOT_KEY).project_id).toBeUndefined();

    // Capacity recovered: a retry completes both copies.
    vi.restoreAllMocks();
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("published");
    expect(readRow(entryKey("op-1"))).toMatchObject({ project_id: "p", record_seq: 9 });
    expect(readRow(SLOT_KEY)).toMatchObject({ project_id: "p", record_seq: 9 });
  });
});

describe("round 12, item 7-B②: complement landing between publication and removal", () => {
  async function publishOldFormat(kind: ApprovalResolutionKind): Promise<void> {
    window.localStorage.setItem(RECORD_KEY, JSON.stringify({ ...record("op-1"), saved_at: 1000 }));
    await expect(saveApprovalResolution("job-1", "op-1", kind)).resolves.toBe("published");
    expect(readRow(entryKey("op-1")).record_seq).toBe(0);
    expect(readRow(entryKey("op-1")).project_id).toBeUndefined();
  }

  it("the removal reflects a complement saved after publication onto both copies before deleting", async () => {
    await publishOldFormat("success");
    // Tab B's complement save: project learned, first causal seq
    // stamped (5) — it waited out the publication lock and succeeded
    // after publication, before tab A's removal.
    const complemented = await saveUnconfirmedApprovalStamped({
      ...record("op-1"),
      project_id: "p",
    });
    expect(complemented?.seq).toBeGreaterThan(0);
    await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(true);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
    expect(readRow(entryKey("op-1"))).toMatchObject({
      project_id: "p",
      record_seq: complemented?.seq,
    });
    expect(readRow(SLOT_KEY)).toMatchObject({ project_id: "p", record_seq: complemented?.seq });
    expect(loadApprovalResolutionMeta("job-1")).toMatchObject({
      project_id: "p",
      record_seq: complemented?.seq,
    });
  });

  it("the record is kept when the reflection cannot be stored anywhere, and removed once it can", async () => {
    await publishOldFormat("success");
    const complemented = await saveUnconfirmedApprovalStamped({
      ...record("op-1"),
      project_id: "p",
    });
    expect(complemented?.seq).toBeGreaterThan(0);
    const originalSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === entryKey("op-1") || k === SLOT_KEY) throw new Error("quota");
      return originalSet.call(this, k, value);
    });
    await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(false);
    expect(loadUnconfirmedApproval("job-1")).toMatchObject({ operation_id: "op-1" });
    vi.restoreAllMocks();
    await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(true);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
    expect(readRow(entryKey("op-1"))).toMatchObject({
      project_id: "p",
      record_seq: complemented?.seq,
    });
  });

  it("through the real recovery path, a complement landing in the publication's last write window survives the removal", async () => {
    window.localStorage.setItem(RECORD_KEY, JSON.stringify({ ...record("op-1"), saved_at: 1000 }));
    mocks.approve.mockResolvedValue({ ok: true });
    const originalSet = Storage.prototype.setItem;
    let armed = true;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (armed && k === entryKey("op-1")) {
        const row = JSON.parse(value) as Record<string, unknown>;
        if (row.pending !== true) {
          armed = false;
          // Tab B's complement save completes in the window between
          // tab A's publication and its record removal: the stored
          // record gains project p and seq 9 (modelled as the
          // completed save's stored row, as in the round-10/11
          // storage-boundary injections).
          originalSet.call(
            this,
            RECORD_KEY,
            JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 9, project_id: "p" }),
          );
        }
      }
      return originalSet.call(this, k, value);
    });
    await expect(resolveUnconfirmedApproval(record("op-1"))).resolves.toBe("success");
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
    expect(readRow(entryKey("op-1"))).toMatchObject({ project_id: "p", record_seq: 9 });
    expect(readRow(SLOT_KEY)).toMatchObject({ project_id: "p", record_seq: 9 });
    expect(loadApprovalResolutionMeta("job-1")).toMatchObject({
      project_id: "p",
      record_seq: 9,
    });
  });
});

describe("round 12, item 9-B②: restored slot rows carry no slot_seq", () => {
  function seedRestoreFixture() {
    window.localStorage.setItem(RECORD_KEY, JSON.stringify({ ...record("op-1"), saved_at: 1000 }));
    window.localStorage.setItem(
      entryKey("op-2"),
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-2",
        resolution: "success",
        at: 1700000000000,
        seq: 60,
        slot_seq: 61,
        record_seq: 5,
      }),
    );
  }

  it("the restored slot row has exactly the shape of a normal slot row", async () => {
    seedRestoreFixture();
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    const slot = readRow(SLOT_KEY);
    expect(slot.operation_id).toBe("op-2");
    expect(slot.seq).toBe(61);
    expect(slot.entry_seq).toBe(60);
    expect("slot_seq" in slot).toBe(false);
    const normalSlotRow = {
      job_id: "job-1",
      operation_id: "op-2",
      resolution: "success",
      at: 1700000000000,
      seq: 61,
      entry_seq: 60,
      record_seq: 5,
    };
    expect(Object.keys(slot).sort()).toEqual(Object.keys(normalSlotRow).sort());
    expect(JSON.stringify(slot).length).toBe(JSON.stringify(normalSlotRow).length);
  });

  it("a re-restore in the restore-write window succeeds under a quota that only fits a normal slot row", async () => {
    seedRestoreFixture();
    const op3Staging = {
      job_id: "job-1",
      operation_id: "op-3",
      resolution: "success",
      at: 1700000001000,
      seq: 70,
      slot_seq: 71,
      record_seq: 9,
      pending: true,
      pub_token: "id3-attempt",
    };
    const op3NormalSlotRow = {
      job_id: "job-1",
      operation_id: "op-3",
      resolution: "success",
      at: 1700000001000,
      seq: 71,
      entry_seq: 70,
      record_seq: 9,
    };
    const op3Quota = JSON.stringify(op3NormalSlotRow).length;
    const originalSet = Storage.prototype.setItem;
    let armed = true;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === SLOT_KEY) {
        const row = JSON.parse(value) as Record<string, unknown>;
        if (row.operation_id === "op-3" && value.length > op3Quota) {
          // The storage quota fits exactly a normal slot row for
          // op-3; anything larger (e.g. a row still carrying
          // slot_seq) fails — the reviewer's real-quota condition.
          throw new Error("quota");
        }
        if (armed && row.operation_id === "op-2") {
          armed = false;
          // ID3's result arrives exactly in the restore-write window
          // (slot write succeeds, entry fails on quota; its staging
          // row is the evidence), as in the round-11 fixture.
          originalSet.call(this, SLOT_KEY, JSON.stringify({ ...op3NormalSlotRow }));
          originalSet.call(
            this,
            "ai-chat-app:u28:approval-resolution-entry:job-1:op-3:pending:id3-attempt",
            JSON.stringify(op3Staging),
          );
        }
      }
      return originalSet.call(this, k, value);
    });
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    const slot = readRow(SLOT_KEY);
    expect(slot.operation_id).toBe("op-3");
    expect(slot.seq).toBe(71);
    expect(slot.entry_seq).toBe(70);
    expect("slot_seq" in slot).toBe(false);
  });
});
