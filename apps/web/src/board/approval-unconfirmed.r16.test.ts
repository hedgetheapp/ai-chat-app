// @vitest-environment jsdom
// Review round 16 regression tests (optional item C of the round-16
// review):
// - items 4/9: updateApprovalResolutionProject() wrote the shared
//   slot with no post-write restoration, so its delayed project
//   backfill could overwrite a newer operation's slot-only
//   publication.
// - item 7: the complement branch's failure path set `changed`
//   unconditionally, so a re-publication that changed nothing (slot
//   complement AND staging save both failed) still notified this
//   tab — and the board aborted its in-flight healthy GET for the
//   extra refresh. Covered at the notification level and at the
//   BoardStore level (extra GET fails).
// - item 9-B①: the same-ID re-publication (complement branch) wrote
//   the entry's current, smaller seq into the slot's entry_seq,
//   rewinding the correct seq the pre-removal complement had
//   protected — verified through the REAL resolveUnconfirmedApproval
//   re-recovery after a held removal, not by hand-repairing the
//   entry (the round-15 test's blind spot).
// - item 9-B①: the pre-removal entry complement wrote the
//   entryFresh snapshot back even when the delayed side repaired
//   the entry after that re-read, rewinding the repaired entry.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import { resolveUnconfirmedApproval } from "./approval-recovery";
import {
  clearUnconfirmedApprovalAfterPublish,
  loadApprovalResolution,
  loadConfirmedResolutionFor,
  loadUnconfirmedApproval,
  saveApprovalResolution,
  subscribeUnconfirmedApprovals,
  updateApprovalResolutionProject,
  type UnconfirmedApproval,
} from "./approval-unconfirmed";
import { BoardStore } from "./store";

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

function readRow(key: string): Record<string, unknown> {
  return JSON.parse(window.localStorage.getItem(key) as string) as Record<string, unknown>;
}

function quotaOnSlotAndStaging(): void {
  const originalSet = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    k: string,
    value: string,
  ) {
    if (k === SLOT_KEY || k.includes(":pending:")) throw new Error("quota");
    return originalSet.call(this, k, value);
  });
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

describe("round 16, items 4/9: project backfill restores a newer operation's slot-only publication", () => {
  it("restores ID2's slot when it lands in the project backfill's check→write window", async () => {
    // ID1 (op-1) was published as a refusal without a project
    // (old-format record, already cleared). Its staging evidence
    // for ID2 (op-2, record order 10) is retained: ID2 could only
    // publish its slot. The backfill re-reads ID1's slot, then —
    // in the window before its write — ID2's slot-only publication
    // lands, and the backfill's older row overwrites it.
    window.localStorage.setItem(
      entryKey("op-1"),
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "refusal",
        at: 1000,
        seq: 6,
        record_seq: 8,
      }),
    );
    window.localStorage.setItem(
      SLOT_KEY,
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "refusal",
        at: 1000,
        seq: 7,
        entry_seq: 6,
        record_seq: 8,
      }),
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
        if (row.operation_id === "op-1" && row.project_id === "p") {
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
          // …then the backfill's older row overwrites it.
          return originalSet.call(this, k, value);
        }
      }
      return originalSet.call(this, k, value);
    });

    await expect(updateApprovalResolutionProject("job-1", "p")).resolves.toBe(true);
    expect(injected).toBe(true);
    // ID2's newer result is restored into the shared slot from its
    // staging evidence, and the shared readers see it again.
    const slot = readRow(SLOT_KEY);
    expect(slot.operation_id).toBe("op-2");
    expect(slot.resolution).toBe("success");
    expect(slot.seq).toBe(13);
    expect(slot.entry_seq).toBe(11);
    expect(loadConfirmedResolutionFor("job-1", "op-2")?.resolution).toBe("success");
    expect(loadApprovalResolution("job-1")?.operation_id).toBe("op-2");
  });
});

describe("round 16, item 7: a re-publication that changed nothing does not notify", () => {
  it("notifies 0 times when the slot complement and the staging save both fail and storage is unchanged", async () => {
    // Entry seq 10 is confirmed; the slot still points at entry
    // seq 9. Growing the slot's entry_seq by one digit no longer
    // fits the quota (here: every slot / staging write throws), so
    // the re-publication fails with storage byte-for-byte identical.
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
        seq: 10,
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
        entry_seq: 9,
        record_seq: 8,
        project_id: "p",
      }),
    );
    const entryBefore = window.localStorage.getItem(entryKey("op-1"));
    const slotBefore = window.localStorage.getItem(SLOT_KEY);
    quotaOnSlotAndStaging();
    let notified = 0;
    const unsubscribe = subscribeUnconfirmedApprovals(() => {
      notified += 1;
    });
    try {
      await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    } finally {
      unsubscribe();
    }
    expect(window.localStorage.getItem(entryKey("op-1"))).toBe(entryBefore);
    expect(window.localStorage.getItem(SLOT_KEY)).toBe(slotBefore);
    expect(notified).toBe(0);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("does not abort the board's in-flight GET: no extra GET is started, and the in-flight response is adopted even though a later GET would fail", async () => {
    const now = "2026-12-16T00:00:00.000Z";
    const empty = { cards: [], total_count: 0, omitted_count: 0, has_more: false, next_cursor: null };
    const card = {
      card_type: "job",
      card_key: "job-1",
      member_id: "alice",
      group: "awaiting_action",
      title: "承認対象",
      status: "waiting_approval",
      canonical_status: "waiting_approval",
      status_label: "承認待ち",
      conversation_id: "c",
      message_id: "m",
      created_at: now,
      updated_at: now,
      baton: { source_type: "user_instruction", hop_count: 0, max_hops: 5 },
      linked_tasks: [],
      related_notes: [],
      error: null,
      estimated_sec: 60,
      started_at: now,
      ended_at: now,
      actual_sec: 0,
      elapsed_sec: null,
      execution_session: {
        id: "session",
        provider_session_id: "provider-record",
        has_session: true,
        continuity_state: "clean",
      },
    };
    const makeBoard = (withCard: boolean) => ({
      project: { id: "p", name: "制作", status: "active", sort_order: 1 },
      generated_at: now,
      action_required_total: withCard ? 1 : 0,
      columns: [
        {
          member_id: "alice",
          name: "アリス",
          is_history_column: false,
          is_active_assignment: true,
          is_archived: false,
          effective_settings: { model: "model-x" },
          action_required_count: withCard ? 1 : 0,
          growth: {
            rpg_level: 1,
            rpg_exp: 0,
            rpg_frame_tier: "bronze",
            total_active_sec: 0,
            completed_tasks_count: 0,
            created_docs_count: 0,
          },
          groups: {
            awaiting_action: withCard
              ? { ...empty, cards: [card], total_count: 1 }
              : empty,
            failed: empty,
            working: empty,
            waiting: empty,
            completed: { ...empty, window_days: 7, older_count: 0, total_count: 0 },
          },
        },
      ],
      commander: { app_user_id: "u", display_name: "清志", commander_level: 1, commander_exp: 0 },
    });
    // The shared success (entry 10 / slot entry_seq 9) is already
    // stored when the board starts, so its first landed load
    // schedules a covering refresh — that refresh is the healthy
    // in-flight GET below.
    window.localStorage.setItem(ORDER_SEQ_KEY, "8");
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
        seq: 10,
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
        entry_seq: 9,
        record_seq: 8,
        project_id: "p",
      }),
    );
    let boardReads = 0;
    const secondRelease: Array<() => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path.endsWith("/board")) {
          boardReads += 1;
          if (boardReads === 1) return Response.json(makeBoard(true));
          if (boardReads === 2)
            return new Promise<Response>((resolve) => {
              secondRelease.push(() => resolve(Response.json(makeBoard(false))));
            });
          // Any extra GET (the one a spurious notification would
          // start) fails.
          throw new Error("extra GET failed");
        }
        return Response.json({ conversations: [], members: [], assignments: [] });
      }),
    );
    const store = new BoardStore("p");
    const stop = store.start();
    try {
      await vi.waitFor(() => expect(boardReads).toBe(2));
      expect(store.snapshot().data?.action_required_total).toBe(1);
      // The no-change re-publication runs while GET 2 is in flight.
      quotaOnSlotAndStaging();
      await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
      // Give any spurious notification a chance to fire its timer
      // and start (and abort into) an extra GET.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(boardReads).toBe(2);
      // The healthy in-flight GET lands and is adopted.
      secondRelease[0]?.();
      await vi.waitFor(() =>
        expect(store.snapshot().data?.action_required_total).toBe(0),
      );
      expect(boardReads).toBe(2);
      expect(store.snapshot().error).toBe(false);
    } finally {
      stop();
    }
  });
});

describe("round 16, item 9-B①: re-publication never rewinds the slot's protected entry_seq", () => {
  it("after a held removal, the real resolveUnconfirmedApproval() re-recovery keeps slot entry_seq 10 and the record", async () => {
    // The round-15 state: a delayed write rewound the confirmed
    // entry to seq 9 while the slot kept the correct entry_seq 10;
    // the pre-removal complement correctly held the removal. The
    // round-15 test then repaired the entry BY HAND; here the
    // follow-up is the real re-recovery path, whose re-publication
    // must not pull the slot down to 9 and delete the record.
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
    await expect(
      resolveUnconfirmedApproval({ ...record("op-1"), saved_at: 1000, seq: 8, project_id: "p" }),
    ).resolves.toBe("success");
    // The correct seq survived in the slot, the entry was not
    // falsely "repaired" down to a 9/9 agreement, and the record is
    // kept while the two copies still disagree at the correct value.
    expect(readRow(SLOT_KEY).entry_seq).toBe(10);
    expect(readRow(entryKey("op-1")).seq).toBe(9);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });
});

describe("round 16, item 9-B①: pre-removal entry complement is based on the state immediately before its write", () => {
  it("does not rewind an entry the delayed side repaired after the entryFresh re-read", async () => {
    // Old-format complement: the entry (seq 6) lacks the record's
    // project; the slot already points at the correct entry seq 7.
    // The removal re-reads the entry at 6 (entryFresh), and the
    // delayed side's repair to 7 completes before the complement
    // write — simulated at the removal's second slot read, the
    // last storage read before that write.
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
        seq: 6,
        record_seq: 8,
      }),
    );
    window.localStorage.setItem(
      SLOT_KEY,
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "success",
        at: 1000,
        seq: 8,
        entry_seq: 7,
        record_seq: 8,
        project_id: "p",
      }),
    );
    const originalGet = Storage.prototype.getItem;
    const originalSet = Storage.prototype.setItem;
    let slotReads = 0;
    let repaired = false;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      k: string,
    ) {
      if (k === SLOT_KEY) {
        slotReads += 1;
        if (slotReads === 2 && !repaired) {
          repaired = true;
          originalSet.call(
            this,
            entryKey("op-1"),
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-1",
              resolution: "success",
              at: 1000,
              seq: 7,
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
    // The repaired entry was never written back at seq 6: both
    // copies agree at the repaired seq, so the removal proceeds.
    expect(readRow(entryKey("op-1")).seq).toBe(7);
    expect(readRow(SLOT_KEY).entry_seq).toBe(7);
    expect(removed).toBe(true);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
  });
});
