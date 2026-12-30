// @vitest-environment jsdom
// Review round 10 regression tests: items 4-B①/7-B (a publication that
// completes in the final check→write window is restored from the slot
// copy, never lost), 9-B (a delayed slot write must not reverse a newer
// operation's slot-only result; a conclusively newer slot is not
// overwritten at all), 10-A① (the directly-confirmed registry ends when
// ANOTHER tab removes the record, and a late response cannot
// re-register an operation whose record is already gone).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import {
  loadApprovalResolution,
  loadApprovalResolutionMeta,
  loadDirectlyConfirmedResolution,
  noteDirectlyConfirmedResolution,
  saveApprovalResolution,
  saveUnconfirmedApproval,
  type UnconfirmedApproval,
} from "./approval-unconfirmed";

const record = (operationId: string): UnconfirmedApproval => ({
  job_id: "job-1",
  operation_id: operationId,
  approval_source: "job_detail",
});

const ENTRY_KEY = "ai-chat-app:u28:approval-resolution-entry:job-1:op-1";
const SLOT_KEY = "ai-chat-app:u28:approval-resolution:job-1";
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

describe("round 10, items 4-B①/7-B/9-B: the final check→write window", () => {
  it("a publication completing between the final check and the entry write is restored, not overwritten", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    const originalSet = Storage.prototype.setItem;
    let armed = true;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (armed && k === ENTRY_KEY) {
        const row = JSON.parse(value) as Record<string, unknown>;
        if (!row.pending && row.pub_token !== "other-tab") {
          armed = false;
          // Tab B completes the SAME operation's publication in the
          // window between A's final check and A's entry write: B's
          // entry AND slot both carry its enriched stamps (entry seq
          // 50, record_seq 9, project p). As in the real publication,
          // B's slot carries its OWN seq (51, allocated after the
          // entry's) plus entry_seq 50 — the post-write reconciliation
          // must restore B's entry with its EXACT seq, not the slot's.
          const completed = {
            job_id: "job-1",
            operation_id: "op-1",
            resolution: "success",
            at: Date.now(),
            seq: 50,
            record_seq: 9,
            project_id: "p",
          };
          originalSet.call(
            this,
            ENTRY_KEY,
            JSON.stringify({ ...completed, pub_token: "other-tab" }),
          );
          originalSet.call(
            this,
            SLOT_KEY,
            JSON.stringify({ ...completed, seq: 51, entry_seq: 50 }),
          );
        }
      }
      return originalSet.call(this, k, value);
    });
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("published");
    const entry = JSON.parse(window.localStorage.getItem(ENTRY_KEY) as string) as Record<
      string,
      unknown
    >;
    expect(entry.seq).toBe(50);
    expect(entry.record_seq).toBe(9);
    expect(entry.project_id).toBe("p");
    const meta = loadApprovalResolutionMeta("job-1");
    expect(meta?.project_id).toBe("p");
    expect(meta?.record_seq).toBe(9);
  });

  it("a delayed slot write does not reverse a newer operation's slot-only result", async () => {
    // ID1 in the legacy format: saved_at only, no seq.
    window.localStorage.setItem(RECORD_KEY, JSON.stringify({ ...record("op-1"), saved_at: 1000 }));
    const originalSet = Storage.prototype.setItem;
    let armed = true;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (armed && k === SLOT_KEY) {
        const row = JSON.parse(value) as Record<string, unknown>;
        if (row.operation_id === "op-1") {
          armed = false;
          // In the window before ID1's delayed slot write lands, tab B
          // confirms ID1, starts ID2, and publishes ID2 — whose slot
          // write succeeds but whose confirmed entry fails on quota,
          // so ID2's retained staging row is the evidence of its
          // result (its record is kept, seq 5).
          originalSet.call(
            this,
            RECORD_KEY,
            JSON.stringify({ ...record("op-2"), saved_at: 2000, seq: 5 }),
          );
          originalSet.call(
            this,
            SLOT_KEY,
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-2",
              resolution: "success",
              at: Date.now(),
              seq: 60,
              record_seq: 5,
            }),
          );
          originalSet.call(
            this,
            "ai-chat-app:u28:approval-resolution-entry:job-1:op-2:pending:id2-attempt",
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-2",
              resolution: "success",
              at: Date.now(),
              seq: 60,
              record_seq: 5,
              pending: true,
              pub_token: "id2-attempt",
            }),
          );
        }
      }
      return originalSet.call(this, k, value);
    });
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    // ID1's own entry is intact…
    expect(JSON.parse(window.localStorage.getItem(ENTRY_KEY) as string).resolution).toBe("refusal");
    // …but the shared slot again shows ID2's newer result, restored
    // from the evidence ID2's incomplete publication left behind.
    const slot = JSON.parse(window.localStorage.getItem(SLOT_KEY) as string) as Record<
      string,
      unknown
    >;
    expect(slot.operation_id).toBe("op-2");
    expect(slot.seq).toBe(60);
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-2",
      resolution: "success",
    });
  });

  it("a conclusively newer operation's slot is not overwritten by an older publication", async () => {
    // The slot holds op-2's result (record order 5); op-1's record
    // (record order 2) is still held, so its publication proceeds —
    // but only its own entry may be written.
    window.localStorage.setItem(
      SLOT_KEY,
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-2",
        resolution: "success",
        at: Date.now(),
        seq: 40,
        record_seq: 5,
      }),
    );
    window.localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 2 }),
    );
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    const slot = JSON.parse(window.localStorage.getItem(SLOT_KEY) as string) as Record<
      string,
      unknown
    >;
    expect(slot.operation_id).toBe("op-2");
    expect(slot.seq).toBe(40);
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-2",
      resolution: "success",
    });
  });
});

describe("round 10, item 10-A①: the direct-confirmation registry follows the record", () => {
  it("another tab's record removal ends the registry entry; a late response cannot re-register", async () => {
    await saveUnconfirmedApproval(record("op-1"));
    noteDirectlyConfirmedResolution("job-1", "op-1", "refusal");
    expect(loadDirectlyConfirmedResolution("job-1", "op-1")).toBe("refusal");
    // Tab B resolves the same operation and removes the record. This
    // tab learns of it only through the storage event.
    const oldValue = window.localStorage.getItem(RECORD_KEY);
    window.localStorage.removeItem(RECORD_KEY);
    window.dispatchEvent(
      new StorageEvent("storage", { key: RECORD_KEY, oldValue, newValue: null }),
    );
    expect(loadDirectlyConfirmedResolution("job-1", "op-1")).toBeNull();
    // A's own same-ID response now arrives late: with the record
    // already gone, noting it must not resurrect the registry entry.
    noteDirectlyConfirmedResolution("job-1", "op-1", "refusal");
    expect(loadDirectlyConfirmedResolution("job-1", "op-1")).toBeNull();
  });

  it("a confirmation is not registered while a different operation's record is held", async () => {
    await saveUnconfirmedApproval(record("op-2"));
    noteDirectlyConfirmedResolution("job-1", "op-1", "success");
    expect(loadDirectlyConfirmedResolution("job-1", "op-1")).toBeNull();
    expect(loadDirectlyConfirmedResolution("job-1", "op-2")).toBeNull();
  });
});
