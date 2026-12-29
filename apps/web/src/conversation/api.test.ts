import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { it } from "vitest";
import { parseConversationSyncResponse } from "./api";

function wire(jobFields: Record<string, unknown> = {}) {
  return {
    conversation_id: "conversation-1",
    boundary_seq: 1,
    applied_last_seq: null,
    has_more: false,
    reset_required: false,
    messages: [],
    job_snapshot: [
      {
        job_id: "job-1",
        message_id: "message-1",
        turn_seq: 1,
        status: "running",
        cancel_requested: false,
        baton_source_type: "user_instruction",
        baton_source_member_id: null,
        baton_source_job_id: null,
        result_message_id: null,
        error_code: null,
        error_message: null,
        started_at: "2026-12-28T12:00:00Z",
        ended_at: null,
        updated_at: "2026-12-28T12:01:00Z",
        live_phase: "work_started",
        live_summary: "進行中",
        ...jobFields,
      },
    ],
    summary: { needs_attention: false, auto_progressing: true },
    thread_reply_counts: [],
  };
}

function snapshot(fields: Record<string, unknown> = {}) {
  const sync = parseConversationSyncResponse(wire(fields));
  ok(sync);
  strictEqual(sync.job_snapshot.length, 1);
  const [job] = sync.job_snapshot;
  ok(job);
  strictEqual(job.job_id, "job-1");
  return job;
}

it("preserves the three independent live counters from a sync response", () => {
  const job = snapshot({ live_generation: 2, live_seq: 9, job_generation: 3 });
  deepStrictEqual([job.live_generation, job.live_seq, job.job_generation], [2, 9, 3]);
});

it("retains the job when an older Worker omits the counters", () => {
  const job = snapshot();
  deepStrictEqual(
    [job.live_generation ?? null, job.live_seq ?? null, job.job_generation ?? null],
    [null, null, null],
  );
  strictEqual(job.live_summary, "進行中");
});

it("normalizes each invalid counter without discarding the other fields", () => {
  for (const invalid of [null, "7", true, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const job = snapshot({ live_generation: invalid, live_seq: 0, job_generation: 7 });
    deepStrictEqual([job.live_generation, job.live_seq, job.job_generation], [null, 0, 7]);
  }
  const job = snapshot({ live_generation: Number.MAX_SAFE_INTEGER, live_seq: false });
  deepStrictEqual(
    [job.live_generation, job.live_seq, job.job_generation],
    [Number.MAX_SAFE_INTEGER, null, null],
  );
});

it("still rejects a job missing its required identity", () => {
  strictEqual(parseConversationSyncResponse(wire({ job_id: "" })), null);
});
