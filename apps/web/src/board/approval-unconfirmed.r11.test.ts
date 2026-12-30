// @vitest-environment jsdom
// Review round 11 regression tests: items 4-B①/7-B (a completion made
// by the OTHER tab through the real resolveUnconfirmedApproval() — the
// existing-slot / entry-missing branch — must be reflected onto BOTH
// copies so a delayed publication cannot erase it; a record enriched
// while a publication waits on its seq allocations, or right up to its
// slot write, must reach the published row), 9-B② (a newer operation's
// result arriving in the slot-restore write window must not be rewound;
// a restored slot keeps its original slot seq), and the item 9
// regression (staging rows retained by a failed publication are removed
// once the publication completes).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import { resolveUnconfirmedApproval } from "./approval-recovery";
import {
  loadApprovalResolution,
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

describe("round 11, items 4-B①/7-B: the other tab's real recovery completes an entry-only publication", () => {
  it.each(["success", "refusal"] as ApprovalResolutionKind[])(
    "tab B's resolveUnconfirmedApproval (%s) reflects its completion onto both copies, ends the staging rows, and a delayed stale publication from tab A cannot erase it",
    async (kind) => {
      // Tab A publishes first, but its confirmed-entry write fails on
      // quota: the slot is stored (with A's entry_seq on it) and the
      // staging row is retained as the incomplete publication's
      // evidence.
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
      const slotAfterA = readRow(SLOT_KEY);
      expect(slotAfterA.operation_id).toBe("op-1");
      expect(typeof slotAfterA.entry_seq).toBe("number");
      expect(stagingKeysFor("op-1").length).toBeGreaterThan(0);
      expect(window.localStorage.getItem(entryKey("op-1"))).toBeNull();

      // Tab B recovers the SAME operation through the real recovery
      // path. The slot already confirms the outcome, so B never
      // resends; B's caller copy carries what B's detail learned in
      // the meantime (project p, a richer record order of 8).
      const tabB: UnconfirmedApproval = { ...record("op-1"), seq: 8, project_id: "p" };
      await expect(resolveUnconfirmedApproval(tabB)).resolves.toBe(kind);
      expect(mocks.approve).not.toHaveBeenCalled();

      // B's completion is on BOTH copies: the entry it completed and
      // the slot both carry project p and record order 8, and the
      // slot's entry_seq points at the completed entry's seq.
      const entryAfterB = readRow(entryKey("op-1"));
      expect(entryAfterB.record_seq).toBe(8);
      expect(entryAfterB.project_id).toBe("p");
      const slotAfterB = readRow(SLOT_KEY);
      expect(slotAfterB.record_seq).toBe(8);
      expect(slotAfterB.project_id).toBe("p");
      expect(slotAfterB.entry_seq).toBe(entryAfterB.seq);
      // The publication is complete, so the retained staging rows of
      // this operation are finished (item 9 regression).
      expect(stagingKeysFor("op-1")).toEqual([]);
      expect(loadUnconfirmedApproval("job-1")).toBeNull();

      // Tab A's delayed publication now finishes with its stale
      // values: it must adopt B's completion, not overwrite it.
      await expect(
        saveApprovalResolution("job-1", "op-1", kind, { recordSeq: stored?.seq }),
      ).resolves.toBe("published");
      const entryFinal = readRow(entryKey("op-1"));
      expect(entryFinal.seq).toBe(entryAfterB.seq);
      expect(entryFinal.record_seq).toBe(8);
      expect(entryFinal.project_id).toBe("p");
      const meta = loadApprovalResolution("job-1");
      expect(meta).toMatchObject({ operation_id: "op-1", resolution: kind });
    },
  );
});

describe("round 11, item 7-B: complements landing during the publication wait", () => {
  it("a record enriched by the other tab while this publication waits on seq allocation is published with the enriched project and record order", async () => {
    // Old-format record: no seq, no project.
    window.localStorage.setItem(RECORD_KEY, JSON.stringify({ ...record("op-1"), saved_at: 1000 }));
    // A lock manager that, the first time the shared counter lock is
    // taken (tab A's entry-seq allocation), first lets tab B's real
    // record save complete — B's detail learned project p and
    // re-saves the same record, stamping its first causal seq.
    const tails = new Map<string, Promise<unknown>>();
    let gateUsed = false;
    let complementing = false;
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, callback: () => unknown) => {
          if (complementing) return Promise.resolve().then(callback);
          const previous = tails.get(name) ?? Promise.resolve();
          const run = previous.then(async () => {
            if (!gateUsed && name === "ai-chat-app:u28:order-seq-lock") {
              gateUsed = true;
              complementing = true;
              try {
                await saveUnconfirmedApprovalStamped({ ...record("op-1"), project_id: "p" });
              } finally {
                complementing = false;
              }
            }
            return callback();
          });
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
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("published");
    const heldSeq = loadUnconfirmedApproval("job-1")?.seq;
    expect(heldSeq).toBeGreaterThan(0);
    const entry = readRow(entryKey("op-1"));
    expect(entry.project_id).toBe("p");
    expect(entry.record_seq).toBe(heldSeq);
    const slot = readRow(SLOT_KEY);
    expect(slot.project_id).toBe("p");
    expect(slot.record_seq).toBe(heldSeq);
  });

  it("a record enriched in the slot-write window still reaches both published copies", async () => {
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
          // The other tab's record save (project learned, first seq
          // stamped) lands exactly in this tab's slot-write window.
          // Modelled as the completed save's stored row, as in the
          // round-10 tests' storage-boundary injections.
          originalSet.call(
            this,
            RECORD_KEY,
            JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 9, project_id: "p" }),
          );
        }
      }
      return originalSet.call(this, k, value);
    });
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("published");
    const entry = readRow(entryKey("op-1"));
    expect(entry.project_id).toBe("p");
    expect(entry.record_seq).toBe(9);
    const slot = readRow(SLOT_KEY);
    expect(slot.project_id).toBe("p");
    expect(slot.record_seq).toBe(9);
  });
});

describe("round 11, item 9-B②: the slot restore must not rewind a newer operation", () => {
  function seedRestoreFixture() {
    // ID1 in the legacy format: saved_at only, no seq.
    window.localStorage.setItem(RECORD_KEY, JSON.stringify({ ...record("op-1"), saved_at: 1000 }));
    // ID2's confirmed entry: entry seq 60, its publication's slot
    // seq 61 (carried on the entry by this build).
    window.localStorage.setItem(
      entryKey("op-2"),
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-2",
        resolution: "success",
        at: Date.now(),
        seq: 60,
        slot_seq: 61,
        record_seq: 5,
      }),
    );
  }

  it("a restored slot keeps the original slot seq of the operation it restores", async () => {
    seedRestoreFixture();
    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    const slot = readRow(SLOT_KEY);
    expect(slot.operation_id).toBe("op-2");
    expect(slot.seq).toBe(61);
    expect(slot.entry_seq).toBe(60);
  });

  it("a newer operation arriving in the restore-write window is restored too, not rewound to the older candidate", async () => {
    seedRestoreFixture();
    const originalSet = Storage.prototype.setItem;
    let armed = true;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (armed && k === SLOT_KEY) {
        const row = JSON.parse(value) as Record<string, unknown>;
        if (row.operation_id === "op-2") {
          armed = false;
          // ID3's result arrives exactly in the restore-write window:
          // its slot write succeeds but its confirmed entry fails on
          // quota, so its retained staging row (entry seq 70, slot
          // seq 71, record order 9) is the evidence of its result.
          originalSet.call(
            this,
            SLOT_KEY,
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-3",
              resolution: "success",
              at: Date.now(),
              seq: 71,
              entry_seq: 70,
              record_seq: 9,
            }),
          );
          originalSet.call(
            this,
            "ai-chat-app:u28:approval-resolution-entry:job-1:op-3:pending:id3-attempt",
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-3",
              resolution: "success",
              at: Date.now(),
              seq: 70,
              slot_seq: 71,
              record_seq: 9,
              pending: true,
              pub_token: "id3-attempt",
            }),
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
    expect(loadApprovalResolution("job-1")).toMatchObject({
      operation_id: "op-3",
      resolution: "success",
    });
  });
});
