// @vitest-environment jsdom
// Review round 13 regression tests:
// - items 4-B①/7-B①: a publication (fresh final-sync repair, and the
//   pre-removal reflection in clearUnconfirmedApprovalAfterPublish) is
//   complete only when BOTH published copies carry the complement
//   (project_id and record order). One copy alone no longer publishes
//   or deletes the record; the record and the complemented staging row
//   are kept so a later recovery can retry.
// - items 4/9 regression: a re-publish that needs NO completion must
//   not rewrite the shared slot — a delayed attempt for an old
//   operation overwrote a newer operation's slot-only publication.
// - item 9-B①: the completion verification also covers entry_seq — a
//   slot whose entry_seq stays behind the completed entry's seq (the
//   one-digit growth that no longer fits the quota) is not "published".
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import {
  clearUnconfirmedApprovalAfterPublish,
  loadConfirmedResolutionFor,
  loadUnconfirmedApproval,
  saveApprovalResolution,
  saveUnconfirmedApprovalStamped,
  supersedingResolution,
  type UnconfirmedApproval,
} from "./approval-unconfirmed";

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

describe("round 13, items 4-B①/7-B①: fresh publication — only one final-repair copy can be stored", () => {
  it.each([
    ["slot", SLOT_KEY],
    ["entry", entryKey("op-1")],
  ])(
    "when the %s repair write fails, the publication is 'failed', the record and the complemented staging row are kept, and the same operation's retry completes both copies",
    async (_name, sabotageKey) => {
      // Old-format record: no seq, no project. Tab A publishes; tab
      // B's complement (project p, first causal seq 9) lands exactly
      // in A's confirmed entry-write window (the beforeConfirm point),
      // A is then resumed, and from there one of the two final-repair
      // writes fails on quota.
      window.localStorage.setItem(
        RECORD_KEY,
        JSON.stringify({ ...record("op-1"), saved_at: 1000 }),
      );
      const originalSet = Storage.prototype.setItem;
      let sabotage = false;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        k: string,
        value: string,
      ) {
        if (k === entryKey("op-1")) {
          const row = JSON.parse(value) as Record<string, unknown>;
          if (row.pending !== true && !sabotage) {
            sabotage = true;
            originalSet.call(
              this,
              RECORD_KEY,
              JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 9, project_id: "p" }),
            );
            return originalSet.call(this, k, value);
          }
        }
        if (sabotage && k === sabotageKey) throw new Error("quota");
        return originalSet.call(this, k, value);
      });
      await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
      // The record (the complement's retry channel) is kept, and the
      // staging row itself carries the complement as evidence.
      expect(loadUnconfirmedApproval("job-1")).toMatchObject({
        operation_id: "op-1",
        seq: 9,
        project_id: "p",
      });
      const staging = stagingKeysFor("op-1");
      expect(staging.length).toBeGreaterThan(0);
      const stagedRow = readRow(staging[0] as string);
      expect(stagedRow.project_id).toBe("p");
      expect(stagedRow.record_seq).toBe(9);
      // Exactly one published copy carries the complement so far.
      const entryRow = readRow(entryKey("op-1"));
      const slotRow = readRow(SLOT_KEY);
      const carrying = [entryRow, slotRow].filter(
        (row) => row.project_id === "p" && row.record_seq === 9,
      );
      expect(carrying.length).toBe(1);

      // Capacity recovered: the SAME operation's retry (A resumed /
      // a same-ID recovery) completes both copies and publishes.
      vi.restoreAllMocks();
      await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe(
        "published",
      );
      expect(readRow(entryKey("op-1"))).toMatchObject({ project_id: "p", record_seq: 9 });
      expect(readRow(SLOT_KEY)).toMatchObject({ project_id: "p", record_seq: 9 });
      await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(true);
      expect(loadUnconfirmedApproval("job-1")).toBeNull();
    },
  );
});

describe("round 13, item 7-B②: pre-removal reflection — only one copy can be stored", () => {
  async function publishOldFormat(): Promise<number> {
    window.localStorage.setItem(RECORD_KEY, JSON.stringify({ ...record("op-1"), saved_at: 1000 }));
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("published");
    const complemented = await saveUnconfirmedApprovalStamped({
      ...record("op-1"),
      project_id: "p",
    });
    expect(complemented?.seq).toBeGreaterThan(0);
    return complemented?.seq as number;
  }

  it.each([
    ["slot", SLOT_KEY],
    ["entry", entryKey("op-1")],
  ])(
    "when the %s reflection fails, the record is kept; once it can be stored, both copies carry the complement before removal",
    async (_name, sabotageKey) => {
      const seq = await publishOldFormat();
      const originalSet = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        k: string,
        value: string,
      ) {
        if (k === sabotageKey) throw new Error("quota");
        return originalSet.call(this, k, value);
      });
      await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(false);
      expect(loadUnconfirmedApproval("job-1")).toMatchObject({ operation_id: "op-1" });
      vi.restoreAllMocks();
      await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(true);
      expect(loadUnconfirmedApproval("job-1")).toBeNull();
      expect(readRow(entryKey("op-1"))).toMatchObject({ project_id: "p", record_seq: seq });
      expect(readRow(SLOT_KEY)).toMatchObject({ project_id: "p", record_seq: seq });
    },
  );

  it("a copy that already carries the complement does not excuse the copy that lacks it", async () => {
    const seq = await publishOldFormat();
    // The entry copy alone was complemented earlier (e.g. by a
    // previous partial reflection); the slot still lacks it.
    const entry = readRow(entryKey("op-1"));
    window.localStorage.setItem(
      entryKey("op-1"),
      JSON.stringify({ ...entry, project_id: "p", record_seq: seq }),
    );
    await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(true);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
    // The slot was repaired BEFORE the removal, not left behind.
    expect(readRow(SLOT_KEY)).toMatchObject({ project_id: "p", record_seq: seq });
  });
});

describe("round 13, items 4/9 regression: a no-completion re-publish must not rewrite the shared slot", () => {
  it("a newer operation's slot-only publication is not overwritten by the old operation's delayed re-publish", async () => {
    // ID1 (op-1) is fully published (both copies complete) and its
    // record is removed — tab B's completed work.
    const stored1 = await saveUnconfirmedApprovalStamped({
      ...record("op-1"),
      project_id: "p",
    });
    const seq1 = stored1?.seq as number;
    await expect(
      saveApprovalResolution("job-1", "op-1", "refusal", { recordSeq: seq1, projectId: "p" }),
    ).resolves.toBe("published");
    await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(true);
    // The user approves again: ID2's record is saved.
    const stored2 = await saveUnconfirmedApprovalStamped({
      ...record("op-2"),
      project_id: "p",
    });
    const seq2 = stored2?.seq as number;
    expect(seq2).toBeGreaterThan(seq1);
    const op2SlotRow = {
      job_id: "job-1",
      operation_id: "op-2",
      resolution: "success",
      at: Date.now(),
      seq: 901,
      entry_seq: 900,
      record_seq: seq2,
      project_id: "p",
    };
    // Tab A's delayed re-publish of op-1 (its outcome arrived late)
    // needs NO completion. If it attempts to write the slot, tab B's
    // slot-only publication of op-2 (slot stored, entry failed on
    // quota) lands in that exact window, just before A's write.
    const originalSet = Storage.prototype.setItem;
    let injected = false;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === SLOT_KEY) {
        const row = JSON.parse(value) as Record<string, unknown>;
        if (row.operation_id === "op-1" && !injected) {
          injected = true;
          originalSet.call(this, SLOT_KEY, JSON.stringify(op2SlotRow));
        }
      }
      return originalSet.call(this, k, value);
    });
    await expect(
      saveApprovalResolution("job-1", "op-1", "refusal", { recordSeq: seq1, projectId: "p" }),
    ).resolves.toBe("published");
    if (!injected) {
      // A never touched the slot (the fixed behaviour): B's slot-only
      // publication simply lands after A's re-publish finished.
      window.localStorage.setItem(SLOT_KEY, JSON.stringify(op2SlotRow));
    }
    // The shared slot still holds the NEWER operation's result, and
    // readers adopt it as superseding op-1's.
    expect(readRow(SLOT_KEY).operation_id).toBe("op-2");
    expect(loadConfirmedResolutionFor("job-1", "op-2")?.resolution).toBe("success");
    expect(supersedingResolution("job-1", "op-1", seq1)?.operation_id).toBe("op-2");
  });
});

describe("round 13, item 9-B①: entry_seq digit growth alone exceeding the quota", () => {
  it("a slot whose entry_seq cannot grow from 9 to the completed entry's 10 is not 'published'", async () => {
    const stored = await saveUnconfirmedApprovalStamped({
      ...record("op-1"),
      project_id: "p",
    });
    const recordSeq = stored?.seq as number;
    // B completed the entry with seq 10; the slot still points at
    // entry_seq 9. Everything else (project, record order) is already
    // complete on both copies — the ONLY missing piece is the
    // one-character entry_seq growth on the slot.
    window.localStorage.setItem(
      entryKey("op-1"),
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "success",
        at: 1700000000000,
        seq: 10,
        record_seq: recordSeq,
        project_id: "p",
      }),
    );
    const slotRow = {
      job_id: "job-1",
      operation_id: "op-1",
      resolution: "success",
      at: 1700000000000,
      seq: 11,
      entry_seq: 9,
      record_seq: recordSeq,
      project_id: "p",
    };
    window.localStorage.setItem(SLOT_KEY, JSON.stringify(slotRow));
    const slotLength = JSON.stringify(slotRow).length;
    const originalSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      // The quota fits the current slot row exactly; the +1 character
      // of the entry_seq growth (9 → 10) is what no longer fits.
      if (k === SLOT_KEY && value.length > slotLength) throw new Error("quota");
      return originalSet.call(this, k, value);
    });
    await expect(
      saveApprovalResolution("job-1", "op-1", "success", {
        recordSeq,
        projectId: "p",
      }),
    ).resolves.toBe("failed");
    expect(loadUnconfirmedApproval("job-1")).not.toBeNull();
    expect(readRow(SLOT_KEY).entry_seq).toBe(9);
    // Capacity recovered: the retry publishes with entry_seq aligned.
    vi.restoreAllMocks();
    await expect(
      saveApprovalResolution("job-1", "op-1", "success", {
        recordSeq,
        projectId: "p",
      }),
    ).resolves.toBe("published");
    expect(readRow(SLOT_KEY).entry_seq).toBe(10);
  });
});
