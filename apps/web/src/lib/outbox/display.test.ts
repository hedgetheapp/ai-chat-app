import { describe, expect, it } from "vitest";
import { evaluateReplyBodySyncState, isMessageBranchable } from "../../conversation/labels";
import type { SyncJobSnapshot } from "../../conversation/types";
import { buildConversationDisplayRows, OutboxDisplayModel } from "./display";
import {
  type ConfirmedMessage,
  createInitialMetaRecord,
  type OutboxEntry,
  type OutboxSnapshot,
} from "./types";

function entry(id: string, seq = 1, overrides: Partial<OutboxEntry> = {}): OutboxEntry {
  return {
    message_id: id,
    conversation_id: "conv",
    request: { message_id: id, content_md: "本人の発言", recipients: [{ member_id: "ai" }] },
    enqueue_seq: seq,
    enqueued_at: 1000,
    state: "acked",
    attempt_count: 1,
    last_attempt_at: 900,
    last_error_class: null,
    last_error_code: null,
    last_error_message: null,
    acceptance_unknown: false,
    consecutive_temp_failures: 0,
    temp_failure_started_at: null,
    next_attempt_at: null,
    save_ack: { ack: true, message_id: id, job_ids: ["job"], server_seq: seq, turn_seq: seq },
    replaces_message_id: null,
    attempt_auth_generation: null,
    reconcile_failed: false,
    ...overrides,
  };
}

function confirmed(id: string, seq: number): ConfirmedMessage {
  return {
    id,
    conversation_id: "conv",
    project_id: "project",
    server_seq: seq,
    turn_seq: seq,
    sender_type: "user",
    sender_member_id: null,
    content_md: "取得済み本文",
    delivery_status: "accepted",
    job_id: null,
    created_at: "2026-12-25T00:00:00.000Z",
    updated_at: "2026-12-25T00:00:00.000Z",
  };
}

function snapshot(entries: readonly OutboxEntry[], seq: number): OutboxSnapshot {
  return {
    entries,
    meta: createInitialMetaRecord(0),
    storageStatus: "ready",
    lockStatus: "available",
    isLeader: false,
    readOnly: false,
    pendingAckCommitCount: 0,
    snapshotSeq: seq,
    updatedAt: seq,
  };
}

describe("ack 済みの表示専用行", () => {
  it("合成は表示だけに留め、確定行・カーソル・分岐・本文到着の証拠にはしない", () => {
    const own = entry("own", 4);
    const model = new OutboxDisplayModel(snapshot([], 0));
    model.applySnapshot(snapshot([own], 1));
    const display = model.getConversationDisplay("conv");
    const row = display.rows[0]!;
    expect(row).toEqual({
      kind: "provisional",
      message_id: "own",
      server_seq: 4,
      entry: own,
      syncing_after_remote_delete: false,
    });
    expect(row).not.toHaveProperty("message");
    expect(display.cursor_seq).toBe(0);
    expect(model.hasConfirmedMatch("conv", "own", 4)).toBe(false);
    expect(model.getPendingCount()).toEqual({ available: true, count: 0 });
    expect(isMessageBranchable(row)).toBe(false);
    const job: SyncJobSnapshot = {
      job_id: "job",
      message_id: "origin",
      turn_seq: 1,
      status: "completed",
      cancel_requested: false,
      baton_source_type: "user_instruction",
      baton_source_member_id: null,
      baton_source_job_id: null,
      result_message_id: "own",
      error_code: null,
      error_message: null,
      started_at: "2026-12-25T00:00:00.000Z",
      ended_at: "2026-12-25T00:00:01.000Z",
      updated_at: "2026-12-25T00:00:01.000Z",
    };
    expect(
      evaluateReplyBodySyncState({
        job,
        confirmedRows: display.rows,
        hasCaughtUpToBoundary: true,
        hasSyncError: false,
      }),
    ).not.toBe("resolved");

    const actual = confirmed("own", 4);
    model.applyConfirmedMessages("conv", [actual], 4);
    const after = model.getConversationDisplay("conv");
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0]).toMatchObject({
      kind: "confirmed",
      message: actual,
      local_outbox: own,
    });
    expect(model.hasConfirmedMatch("conv", "own", 4)).toBe(true);
    expect(isMessageBranchable(after.rows[0]!)).toBe(true);
    expect(
      evaluateReplyBodySyncState({
        job,
        confirmedRows: after.rows,
        hasCaughtUpToBoundary: true,
        hasSyncError: false,
      }),
    ).toBe("resolved");
  });

  it("server_seq 順・同値 ID 順を維持し、他タブ削除由来も含めて重複を除く", () => {
    const mid = entry("b", 2);
    const duplicate = { ...mid, reconcile_failed: true };
    const removed = entry("d", 3);
    const rows = buildConversationDisplayRows(
      [confirmed("end", 5), confirmed("c", 2), confirmed("start", 1)],
      [mid],
      [duplicate, removed],
    );
    expect(rows.map((r) => [r.kind, r.message_id])).toEqual([
      ["confirmed", "start"],
      ["provisional", "b"],
      ["confirmed", "c"],
      ["provisional", "d"],
      ["confirmed", "end"],
    ]);
    expect(rows[1]).toMatchObject({ entry: mid, syncing_after_remote_delete: false });
    expect(rows[3]).toMatchObject({ entry: removed, syncing_after_remote_delete: true });
    const actual = confirmed("d", 3);
    expect(buildConversationDisplayRows([actual], [], [removed])).toEqual([
      {
        kind: "confirmed",
        message_id: "d",
        server_seq: 3,
        message: actual,
        display_category: "normal",
        has_body: true,
        local_outbox: null,
      },
    ]);
  });

  it("未達・save_ack なし・他タブ削除・競合の既存 local 行を保つ", () => {
    const queued = entry("queued", 1, { state: "queued", save_ack: null });
    const sending = entry("sending", 2, { state: "sending", save_ack: null });
    const auth = entry("auth", 3, { state: "paused_auth", save_ack: null });
    const failed = entry("failed", 4, { state: "failed_permanent", save_ack: null });
    const noAck = entry("no-ack", 5, { save_ack: null });
    const removed = entry("removed", 6, { state: "sending", save_ack: null });
    const conflict = entry("conflict", 7, {
      state: "failed_permanent",
      save_ack: null,
      last_error_class: "http_409",
      last_error_code: "fingerprint_mismatch",
    });
    const rows = buildConversationDisplayRows(
      [confirmed("conflict", 7)],
      [failed, sending, auth, noAck, conflict, queued],
      [removed],
    );
    expect(rows.map((r) => [r.kind, r.message_id])).toEqual([
      ["confirmed", "conflict"],
      ["local", "queued"],
      ["local", "sending"],
      ["local", "auth"],
      ["local", "failed"],
      ["local", "no-ack"],
      ["local", "removed"],
      ["local", "conflict"],
    ]);
    expect(rows[6]).toMatchObject({ entry: removed, syncing_after_remote_delete: true });
    expect(rows[7]).toMatchObject({ entry: conflict, is_conflict_separate: true });
  });

  it.each(["cancelled", "replaced"] as const)(
    "tombstone %s で他タブ削除後の仮確定行も直ちに消える",
    (reason) => {
      const own = entry("own");
      const model = new OutboxDisplayModel(snapshot([], 0));
      model.applySnapshot(snapshot([own], 1));
      model.applySnapshot(snapshot([], 2));
      expect(model.getConversationDisplay("conv").rows).toMatchObject([
        { kind: "provisional", message_id: "own", syncing_after_remote_delete: true },
      ]);
      model.applySnapshot({
        ...snapshot([], 3),
        deletionTombstones: [{ message_id: "own", reason, deleted_at: 3 }],
      });
      expect(model.getConversationDisplay("conv").rows).toEqual([]);
    },
  );
});
