// @vitest-environment jsdom
// Review round 14 regression tests:
// - items 4/9: the completion (complement) branch of saveApprovalResolution
//   writes the shared slot after a final re-read, but had no post-write
//   restoration — a newer operation's slot-only publication landing in the
//   check→write window was overwritten and lost from every shared reader.
// - items 7-B①/9-B①: the early exits that find a confirmed entry (freshEntry
//   after allocation, stagedEntry after staging, beforeConfirm before the
//   entry write) reported "published" on the entry's existence alone,
//   without the round-13 completion judgement (both copies carrying the
//   complement + entry_seq agreement), and deleted the record / staging
//   rows. The pre-removal verification in clearUnconfirmedApprovalAfterPublish
//   also ignored entry_seq disagreement.
// - item 7-B②: clearUnconfirmedApprovalAfterPublish notified this tab's
//   subscribers only when the record was removed; a partial pre-removal
//   reflection (one copy complemented, removal held) changed the shared
//   result without notifying the same-tab board.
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

describe("round 14, items 4/9: completion branch — slot-only publication of a newer operation in the check→write window", () => {
  it("restores the newer operation's slot after the complement write overwrites it", async () => {
    // ID1's refusal is published in both copies, but neither copy
    // carries the complement the held record has (project p, record
    // order 9), so this call takes the completion branch and rewrites
    // the slot. ID2's own publication could only store its slot
    // (its confirmed entry failed on quota; its staging row remains
    // as evidence, record order 10).
    window.localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 9, project_id: "p" }),
    );
    window.localStorage.setItem(
      entryKey("op-1"),
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "refusal",
        at: 1000,
        seq: 5,
        record_seq: 0,
      }),
    );
    window.localStorage.setItem(
      SLOT_KEY,
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "refusal",
        at: 1000,
        seq: 6,
        entry_seq: 5,
        record_seq: 0,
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
        slot_seq: 12,
        record_seq: 10,
        project_id: "p",
        pending: true,
        pub_token: "tok-2",
      }),
    );
    // ID2's slot-only publication lands after this call's final
    // re-read of the slot, immediately before its complement write.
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
          originalSet.call(
            this,
            SLOT_KEY,
            JSON.stringify({
              job_id: "job-1",
              operation_id: "op-2",
              resolution: "success",
              at: 2000,
              seq: 12,
              entry_seq: 11,
              record_seq: 10,
              project_id: "p",
            }),
          );
        }
      }
      return originalSet.call(this, k, value);
    });

    await expect(saveApprovalResolution("job-1", "op-1", "refusal")).resolves.toBe("published");
    expect(injected).toBe(true);
    // The newer operation's result is back in the shared slot, and
    // the shared readers see it again.
    const slot = readRow(SLOT_KEY);
    expect(slot.operation_id).toBe("op-2");
    expect(slot.resolution).toBe("success");
    expect(slot.record_seq).toBe(10);
    expect(loadConfirmedResolutionFor("job-1", "op-2")?.resolution).toBe("success");
    expect(loadApprovalResolution("job-1")?.operation_id).toBe("op-2");
  });
});

describe("round 14, items 7-B①/9-B①: early exits on a confirmed entry require publication completion", () => {
  it("beforeConfirm: another tab stored only the entry (seq grew 9 → 10, slot entry_seq left behind) — 'failed', record and staging kept; the resumed retry completes it", async () => {
    // The shared counter is at 8, so this publication allocates
    // entry seq 9 for itself. The other tab's entry lands — with
    // seq 10, one digit longer — after this publication's slot write
    // and before its beforeConfirm re-read; its own slot complement
    // failed, so the slot still points at entry seq 9.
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
      if (k === SLOT_KEY && !injected) {
        const row = JSON.parse(value) as Record<string, unknown>;
        if (row.operation_id === "op-1" && row.pending !== true) {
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
        }
      }
      return out;
    });

    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("failed");
    expect(injected).toBe(true);
    // Neither the record nor the staging rows were deleted on the
    // strength of the entry alone, and the publication is indeed
    // incomplete (entry_seq disagreement).
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    expect(stagingKeysFor("op-1").length).toBeGreaterThan(0);
    expect(resolutionPublicationComplete("job-1", "op-1")).toBe(false);

    // The resumed retry (same operation, capacity recovered) now
    // completes the publication: the slot is reflected to entry
    // seq 10 and the judgement passes.
    vi.restoreAllMocks();
    await expect(saveApprovalResolution("job-1", "op-1", "success")).resolves.toBe("published");
    expect(resolutionPublicationComplete("job-1", "op-1")).toBe(true);
    expect(readRow(SLOT_KEY).entry_seq).toBe(10);
  });

  it("pre-removal verification: an entry_seq disagreement blocks removal while the slot cannot be reflected", async () => {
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
        seq: 9,
        entry_seq: 9,
        record_seq: 8,
        project_id: "p",
      }),
    );
    const originalSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === SLOT_KEY) throw new Error("quota");
      return originalSet.call(this, k, value);
    });
    await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(false);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });
});

describe("round 14, item 7-B②: partial pre-removal reflection notifies this tab even when removal is held", () => {
  it("notifies subscribers when only the entry copy could be complemented", async () => {
    window.localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 9, project_id: "p" }),
    );
    window.localStorage.setItem(
      entryKey("op-1"),
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "success",
        at: 1000,
        seq: 5,
        record_seq: 0,
      }),
    );
    window.localStorage.setItem(
      SLOT_KEY,
      JSON.stringify({
        job_id: "job-1",
        operation_id: "op-1",
        resolution: "success",
        at: 1000,
        seq: 6,
        entry_seq: 5,
        record_seq: 0,
      }),
    );
    const originalSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === SLOT_KEY) throw new Error("quota");
      return originalSet.call(this, k, value);
    });
    let notified = 0;
    const unsubscribe = subscribeUnconfirmedApprovals(() => {
      notified += 1;
    });
    try {
      await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(false);
    } finally {
      unsubscribe();
    }
    // The record is kept, the entry copy now carries the project —
    // and this tab's subscribers were told the shared result changed.
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    expect(readRow(entryKey("op-1")).project_id).toBe("p");
    expect(notified).toBeGreaterThan(0);
  });

  it("the same-tab BoardStore re-reads the board after a partial reflection", async () => {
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
    const board = {
      project: { id: "p", name: "制作", status: "active", sort_order: 1 },
      generated_at: now,
      action_required_total: 1,
      columns: [
        {
          member_id: "alice",
          name: "アリス",
          is_history_column: false,
          is_active_assignment: true,
          is_archived: false,
          effective_settings: { model: "model-x" },
          action_required_count: 1,
          growth: {
            rpg_level: 1,
            rpg_exp: 0,
            rpg_frame_tier: "bronze",
            total_active_sec: 0,
            completed_tasks_count: 0,
            created_docs_count: 0,
          },
          groups: {
            awaiting_action: { ...empty, cards: [card], total_count: 1 },
            failed: empty,
            working: empty,
            waiting: empty,
            completed: { ...empty, window_days: 7, older_count: 0, total_count: 0 },
          },
        },
      ],
      commander: { app_user_id: "u", display_name: "清志", commander_level: 1, commander_exp: 0 },
    };
    let boardReads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path.endsWith("/board")) {
          boardReads += 1;
          return Response.json(board);
        }
        return Response.json({ conversations: [], members: [], assignments: [] });
      }),
    );
    const store = new BoardStore("p");
    const stop = store.start();
    try {
      await vi.waitFor(() => expect(boardReads).toBe(1));
      await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
      // The shared success was published without the project; the
      // record (kept) carries it. The pre-removal reflection can
      // complement the entry copy only — the slot write fails.
      window.localStorage.setItem(
        RECORD_KEY,
        JSON.stringify({ ...record("op-1"), saved_at: 1000, seq: 9, project_id: "p" }),
      );
      window.localStorage.setItem(
        entryKey("op-1"),
        JSON.stringify({
          job_id: "job-1",
          operation_id: "op-1",
          resolution: "success",
          at: 1000,
          seq: 5,
          record_seq: 0,
        }),
      );
      window.localStorage.setItem(
        SLOT_KEY,
        JSON.stringify({
          job_id: "job-1",
          operation_id: "op-1",
          resolution: "success",
          at: 1000,
          seq: 6,
          entry_seq: 5,
          record_seq: 0,
        }),
      );
      const originalSet = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        k: string,
        value: string,
      ) {
        if (k === SLOT_KEY) throw new Error("quota");
        return originalSet.call(this, k, value);
      });
      await expect(clearUnconfirmedApprovalAfterPublish("job-1", "op-1")).resolves.toBe(false);
      expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
      // The board learned — through the same-tab notification — that
      // the shared result now carries its project, and re-read.
      await vi.waitFor(() => expect(boardReads).toBeGreaterThan(1), { timeout: 5000 });
    } finally {
      stop();
    }
  }, 20000);
});
