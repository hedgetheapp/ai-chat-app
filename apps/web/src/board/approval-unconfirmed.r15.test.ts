// @vitest-environment jsdom
// Review round 15 regression tests:
// - items 4/9: the round-14 beforeConfirm early exit in the fresh
//   publication path returned "failed" on a failed publication-
//   completeness judgement WITHOUT running the post-write slot
//   restoration, although the attempt had already written its own
//   (older) slot over a newer operation's slot-only publication —
//   the newer result vanished from every shared reader. Optional
//   item B (one shared restoration implementation) is covered by the
//   same test: the exit now goes through restoreSlotFromNewerEvidence.
// - item 7-B: saveApprovalResolution notified this tab only when the
//   result was "published"; a publication that stored the slot and
//   then failed the confirmed-entry save changed the shared result
//   without notifying the same-tab board. The notification now
//   follows whether a shared copy actually changed.
// - item 9-B①: the pre-removal entry_seq complement in
//   clearUnconfirmedApprovalAfterPublish took its target from the
//   FIRST read and verified against that stale target, so it could
//   rewind a slot's correct entry_seq to a temporarily rewound
//   entry's seq (erasing the last copy of the correct seq) and could
//   remove the record while the two re-read copies disagreed
//   (entry 10 / slot 9). The target is now decided from the freshest
//   re-read, a smaller entry_seq is never written, and the two
//   re-read copies are compared directly.
// - items 7-B①/9-B① (optional C): the freshEntry and stagedEntry
//   early exits are also verified for both the complement shortage
//   and the entry_seq disagreement.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import {
  clearUnconfirmedApprovalAfterPublish,
  loadApprovalResolution,
  loadConfirmedResolutionFor,
  loadUnconfirmedApproval,
  resolutionPublicationComplete,
  saveApprovalResolution,
  subscribeUnconfirmedApprovals,
  type UnconfirmedApproval,
} from "./approval-unconfirmed";

const record = (operationId: string): UnconfirmedApproval => ({
  job_id: "job-1",
  operation_id: operationId,
  approval_source: "job_detail",
});

const SLOT_KEY = "ai-chat-app:u28:approval-resolution:job-1";
const RECORD_KEY = "ai-chat-app:u28:unconfirmed-approval:job-1";
const ORDER_SEQ_KEY = "ai-chat-app:u28:order-seq";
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
  vi.unstubAllGlobals();
});

describe("round 15, items 4/9: beforeConfirm early exit restores a newer operation's slot-only publication", () => {
  it("restores ID2's slot after the failed completeness judgement, instead of leaving ID1's rewound slot", async () => {
    // Shared counter at 8; tab A's publication of ID1 (op-1) allocates
    // entry seq 9 / slot seq 10 for itself. ID2 (op-2, record order
    // 10) could only publish its slot — its confirmed entry failed on
    // quota, so its staging row remains as evidence. Tab B completed
    // ID1 with a DIFFERENT entry seq (10). A's slot write lands over
    // ID2's slot-only publication, and B's entry lands right after
    // it, so A's beforeConfirm re-read finds the entry — but the
    // slot's entry_seq (9) disagrees with it (10), the completeness
    // judgement fails, and the round-14 code returned "failed"
    // without restoring ID2's slot.
    window.localStorage.setItem(ORDER_SEQ_KEY, "8");
    window.localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 8, project_id: "p" }),
    );
    window.localStorage.setItem(
      `${entryKey("op-2")}:pending:tok-2`,
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-2",
        resolution: "success",
        at: 2000,
        seq: 11,
        slot_seq: 13,
        record_seq: 10,
        project_id: "p",
        pending: true,
        pub_token: "tok-2",
      }),
    );
    const originalSet = Storage.prototype.setItem;
    let injected = false;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === SLOT_KEY && !injected) {
        const row = JSON.parse(value) as Record<string, unknown>;
        if (row.operation_id === "op-1" && row.pending !== true) {
          injected = true;
          // ID2's slot-only publication lands first…
          originalSet.call(
            this,
            SLOT_KEY,
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-2",
              resolution: "success",
              at: 2000,
              seq: 13,
              entry_seq: 11,
              record_seq: 10,
              project_id: "p",
            }),
          );
          // …then A's own (older) slot write overwrites it…
          const out = originalSet.call(this, k, value);
          // …and B's confirmed entry for ID1 (seq 10) lands, so the
          // beforeConfirm re-read sees an entry the slot disagrees
          // with.
          originalSet.call(
            this,
            entryKey("op-1"),
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-1",
              resolution: "refusal",
              at: 2000,
              seq: 10,
              record_seq: 8,
              project_id: "p",
            }),
          );
          return out;
        }
      }
      return originalSet.call(this, k, value);
    });

    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("failed");
    expect(injected).toBe(true);
    // The verdict and the retention are unchanged…
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    expect(stagingKeysFor("op-1").length).toBeGreaterThan(0);
    // …but ID2's newer result is back in the shared slot, restored
    // from its staging evidence, and the shared readers see it.
    const slot = readRow(SLOT_KEY);
    expect(slot.operation_id).toBe("op-2");
    expect(slot.resolution).toBe("success");
    expect(slot.record_seq).toBe(10);
    expect(loadConfirmedResolutionFor("job-1", "op-2")?.resolution).toBe("success");
    expect(loadApprovalResolution("job-1")?.operation_id).toBe("op-2");
  });
});

describe("round 15, item 7-B: a publication that changed a shared copy notifies this tab even when it fails", () => {
  it("notifies subscribers when the slot was stored but the confirmed-entry save failed", async () => {
    // Old-format record whose project complement (from another tab)
    // is already on the record when the recovery's publication runs:
    // the slot — now carrying the project — is stored, then the
    // confirmed-entry save fails on quota (and the board-refresh
    // debt save in the recovery layer fails likewise), so the
    // publication returns "failed". The shared result HAS changed:
    // the success and its project are readable from the slot.
    window.localStorage.setItem(ORDER_SEQ_KEY, "4");
    window.localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 4, project_id: "p" }),
    );
    const originalSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === entryKey("op-1")) throw new Error("quota");
      return originalSet.call(this, k, value);
    });
    let notified = 0;
    const unsubscribe = subscribeUnconfirmedApprovals(() => {
      notified += 1;
    });
    try {
      await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    } finally {
      unsubscribe();
    }
    // The record is kept for a same-ID retry (publication incomplete)…
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    // …the shared slot carries the success and the project…
    const slot = readRow(SLOT_KEY);
    expect(slot.operation_id).toBe("op-1");
    expect(slot.resolution).toBe("success");
    expect(slot.project_id).toBe("p");
    // …and this tab's subscribers were told the shared result
    // changed, although the publication verdict was "failed".
    expect(notified).toBeGreaterThan(0);
  });
});

describe("round 15, item 9-B①: pre-removal entry_seq complement never rewinds the slot and verifies the re-read copies directly", () => {
  it("does not remove the record while the entry is temporarily rewound below the slot's entry_seq, and never writes the smaller seq into the slot", async () => {
    // A delayed publication rewound the confirmed entry to seq 9
    // after tab B had completed it at seq 10; the slot still holds
    // the correct entry_seq 10. The round-14 removal took 9 as its
    // target, wrote it into the slot (both copies 9 — the correct
    // seq erased everywhere) and removed the record.
    window.localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 8, project_id: "p" }),
    );
    window.localStorage.setItem(
      entryKey("op-1"),
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "success",
        at: 1000,
        seq: 9,
        record_seq: 8,
        project_id: "p",
      }),
    );
    window.localStorage.setItem(
      SLOT_KEY,
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "success",
        at: 1000,
        seq: 11,
        entry_seq: 10,
        record_seq: 8,
        project_id: "p",
      }),
    );
    await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(false);
    // The slot's correct seq survived, and the record is kept while
    // the copies disagree.
    expect(readRow(SLOT_KEY).entry_seq).toBe(10);
    expect(readRow(entryKey("op-1")).seq).toBe(9);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    // The delayed publication's own post-write repair restores the
    // entry to 10 from the slot's surviving value; the retried
    // removal now verifies 10 === 10 directly and proceeds.
    window.localStorage.setItem(
      entryKey("op-1"),
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "success",
        at: 1000,
        seq: 10,
        record_seq: 8,
        project_id: "p",
      }),
    );
    await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(true);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
    expect(readRow(SLOT_KEY).entry_seq).toBe(10);
    expect(resolutionPublicationComplete("job-1", "op-1")).toBe(true);
  });

  it("decides the complement target from the freshest re-read: an entry repaired between the first read and the complement write is not rewound into the slot", async () => {
    // Same completed publication (entry seq 10 / slot entry_seq 10),
    // momentarily rewound on the entry side (9) when the removal
    // first reads it. The delayed side repairs the entry back to 10
    // after that first read but before the complement write: the
    // round-14 code still wrote its stale target (9) into the slot
    // and removed the record on copies it had itself left at
    // entry 10 / slot 9.
    window.localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 8, project_id: "p" }),
    );
    window.localStorage.setItem(
      entryKey("op-1"),
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "success",
        at: 1000,
        seq: 9,
        record_seq: 8,
        project_id: "p",
      }),
    );
    window.localStorage.setItem(
      SLOT_KEY,
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "success",
        at: 1000,
        seq: 11,
        entry_seq: 10,
        record_seq: 8,
        project_id: "p",
      }),
    );
    const originalGet = Storage.prototype.getItem;
    const originalSet = Storage.prototype.setItem;
    let entryReads = 0;
    let repaired = false;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      k: string,
    ) {
      if (k === entryKey("op-1")) {
        entryReads += 1;
        if (entryReads === 2 && !repaired) {
          // The delayed side's post-write repair lands between the
          // removal's first read and its complement decision.
          repaired = true;
          originalSet.call(
            this,
            entryKey("op-1"),
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-1",
              resolution: "success",
              at: 1000,
              seq: 10,
              record_seq: 8,
              project_id: "p",
            }),
          );
        }
      }
      return originalGet.call(this, k);
    });
    const removed = await clearUnconfirmedApprovalAfterPublish("job-1", "op-1");
    expect(repaired).toBe(true);
    // Whatever the removal decided, the slot was never rewound and
    // no inconsistent pair was left behind by the removal itself.
    expect(readRow(SLOT_KEY).entry_seq).toBe(10);
    expect(readRow(entryKey("op-1")).seq).toBe(10);
    expect(removed).toBe(true);
    expect(resolutionPublicationComplete("job-1", "op-1")).toBe(true);
  });
});

describe("round 15, items 7-B①/9-B①: freshEntry and stagedEntry early exits verify shortage and entry_seq disagreement too", () => {
  it("freshEntry: a confirmed entry landing during allocation whose slot disagrees on entry_seq is 'failed', record and staging kept", async () => {
    // Counter at 8: this publication allocates entry seq 9 and slot
    // seq 10. Another tab's publication of the SAME operation lands
    // during the allocations: its entry carries seq 10, but its slot
    // complement failed, so the slot still points at entry seq 9.
    window.localStorage.setItem(ORDER_SEQ_KEY, "8");
    window.localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 8, project_id: "p" }),
    );
    const originalSet = Storage.prototype.setItem;
    let seqWrites = 0;
    let injected = false;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      const out = originalSet.call(this, k, value);
      if (k === ORDER_SEQ_KEY) {
        seqWrites += 1;
        if (seqWrites === 2 && !injected) {
          injected = true;
          originalSet.call(
            this,
            entryKey("op-1"),
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-1",
              resolution: "success",
              at: 2000,
              seq: 10,
              record_seq: 8,
              project_id: "p",
            }),
          );
          originalSet.call(
            this,
            SLOT_KEY,
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-1",
              resolution: "success",
              at: 2000,
              seq: 12,
              entry_seq: 9,
              record_seq: 8,
              project_id: "p",
            }),
          );
        }
      }
      return out;
    });
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    expect(injected).toBe(true);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    expect(resolutionPublicationComplete("job-1", "op-1")).toBe(false);
  });

  it("stagedEntry: a confirmed entry landing after staging, short of the record's project complement, is 'failed', record and staging kept", async () => {
    // Another tab stored ONLY the entry while this publication was
    // staging, and that entry lacks the project the held record
    // carries — the publication is incomplete in the round-13 sense
    // even though a confirmed entry exists.
    window.localStorage.setItem(ORDER_SEQ_KEY, "8");
    window.localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 8, project_id: "p" }),
    );
    const originalSet = Storage.prototype.setItem;
    let injected = false;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      const out = originalSet.call(this, k, value);
      if (k.includes(":pending:") && !injected) {
        injected = true;
        originalSet.call(
          this,
          entryKey("op-1"),
          JSON.stringify({
            job_id: "job-1",
            operation_id: "op-1",
            resolution: "success",
            at: 2000,
            seq: 7,
            record_seq: 8,
          }),
        );
      }
      return out;
    });
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    expect(injected).toBe(true);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    expect(stagingKeysFor("op-1").length).toBeGreaterThan(0);
    expect(resolutionPublicationComplete("job-1", "op-1")).toBe(false);
  });
});
