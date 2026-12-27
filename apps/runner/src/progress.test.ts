import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProgressEvent } from "./adapter";
import {
  PROGRESS_MAX_INTERMEDIATE_SENDS,
  PROGRESS_MIN_INTERVAL_MS,
  PROGRESS_RESEND_INTERVAL_MS,
  ProgressPipeline,
} from "./progress";
import type { Ownership, ProgressReportBody, ProgressReportResult } from "./worker-api";

const ownership: Ownership = { leaseToken: "lease-1", generation: 3 };

type Call = { jobId: string; body: ProgressReportBody };

function fakeSender(
  options: {
    fail?: boolean;
    gate?: Promise<void>;
    reply?: (call: Call, index: number) => ProgressReportResult | Promise<ProgressReportResult>;
  } = {},
) {
  const calls: Call[] = [];
  return {
    calls,
    async reportProgress(
      jobId: string,
      _ownership: Ownership,
      body: ProgressReportBody,
    ): Promise<ProgressReportResult> {
      const call: Call = { jobId, body };
      const index = calls.length;
      calls.push(call);
      if (options.gate) await options.gate;
      if (options.fail) throw new Error("network down");
      if (options.reply) return options.reply(call, index);
      return { accepted: true, snapshotGeneration: null, snapshotSeq: null };
    },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const summary = (text: string): ProgressEvent => ({ kind: "public_summary", text });
const thought = (text: string): ProgressEvent => ({
  kind: "public_summary",
  text,
  stepKind: "thought",
});

describe("ProgressPipeline", () => {
  it("sends the first event immediately with seq 1", async () => {
    const sender = fakeSender();
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, { minIntervalMs: 0 });
    pipeline.push({ kind: "phase", phase: "考え中" });
    await tick();
    expect(sender.calls).toEqual([
      { jobId: "job-1", body: { seq: 1, kind: "phase", phase: "考え中" } },
    ]);
  });

  it("accumulates stepKind events in order and ignores others for steps", async () => {
    const sender = fakeSender();
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, { minIntervalMs: 0 });
    pipeline.push(thought("一"));
    pipeline.push({ kind: "phase", phase: "作業中" });
    pipeline.push({ kind: "public_summary", text: "要約", stepKind: "summary" });
    pipeline.push(summary("stepKind なし"));
    expect(pipeline.accumulatedSteps()).toEqual([
      { kind: "thought", text: "一" },
      { kind: "summary", text: "要約" },
    ]);
    await pipeline.flush();
  });

  it("keeps only the latest event while a send is in flight", async () => {
    const gate = deferred();
    const sender = fakeSender({ gate: gate.promise });
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, { minIntervalMs: 0 });
    pipeline.push(summary("1件目"));
    pipeline.push(summary("2件目"));
    pipeline.push(summary("3件目"));
    gate.resolve();
    await vi.waitFor(() => expect(sender.calls).toHaveLength(2));
    expect(sender.calls.map((c) => c.body)).toEqual([
      { seq: 1, kind: "public_summary", text: "1件目" },
      { seq: 2, kind: "public_summary", text: "3件目" },
    ]);
  });

  it("respects the minimum interval between sends", async () => {
    const sender = fakeSender();
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, { minIntervalMs: 40 });
    pipeline.push(summary("即時"));
    await tick();
    expect(sender.calls).toHaveLength(1);
    pipeline.push(summary("間隔後"));
    await tick();
    expect(sender.calls).toHaveLength(1);
    await sleep(60);
    expect(sender.calls).toHaveLength(2);
    expect(sender.calls[1]?.body).toEqual({ seq: 2, kind: "public_summary", text: "間隔後" });
  });

  it("stops intermediate sends at the cap and reserves the flush slot", async () => {
    const sender = fakeSender();
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, {
      minIntervalMs: 0,
      maxIntermediateSends: 2,
    });
    pipeline.push(summary("a"));
    await vi.waitFor(() => expect(sender.calls).toHaveLength(1));
    pipeline.push(summary("b"));
    await vi.waitFor(() => expect(sender.calls).toHaveLength(2));
    pipeline.push(summary("c"));
    await sleep(20);
    expect(sender.calls).toHaveLength(2);
    await pipeline.flush();
    expect(sender.calls).toHaveLength(3);
    expect(sender.calls[2]?.body).toEqual({ seq: 3, kind: "public_summary", text: "c" });
  });

  it("swallows send failures and still accumulates steps", async () => {
    const sender = fakeSender({ fail: true });
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, { minIntervalMs: 0 });
    pipeline.push(thought("失敗しても残る"));
    await pipeline.flush();
    expect(pipeline.accumulatedSteps()).toEqual([{ kind: "thought", text: "失敗しても残る" }]);
  });

  it("flush sends nothing when there is no pending event", async () => {
    const sender = fakeSender();
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, { minIntervalMs: 0 });
    await pipeline.flush();
    expect(sender.calls).toHaveLength(0);
  });

  it("discard stops pending sends", async () => {
    const sender = fakeSender();
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, { minIntervalMs: 40 });
    pipeline.push(summary("即時"));
    await tick();
    pipeline.push(summary("保留中"));
    pipeline.discard();
    await sleep(60);
    expect(sender.calls).toHaveLength(1);
  });
});

describe("ProgressPipeline live progress", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const confirmed = (seq: number, generation = ownership.generation): ProgressReportResult => ({
    accepted: true,
    snapshotGeneration: generation,
    snapshotSeq: seq,
  });

  const unconfirmed: ProgressReportResult = {
    accepted: true,
    snapshotGeneration: null,
    snapshotSeq: null,
  };

  it("uses the claim-derived 900ms interval when liveProgress is enabled", async () => {
    vi.useFakeTimers();
    const sender = fakeSender({ reply: ({ body }) => confirmed(body.seq) });
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, {
      minIntervalMs: 900,
      liveProgress: true,
    });

    pipeline.push(summary("1件目"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.calls).toHaveLength(1);

    pipeline.push(summary("2件目"));
    await vi.advanceTimersByTimeAsync(899);
    expect(sender.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(sender.calls).toHaveLength(2);
    expect(sender.calls[1]?.body).toEqual({ seq: 2, kind: "public_summary", text: "2件目" });
  });

  it("degrades to 4000ms interval instead of stopping after the 30-send cap when liveProgress is enabled", async () => {
    vi.useFakeTimers();
    const sender = fakeSender({ reply: ({ body }) => confirmed(body.seq) });
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, {
      minIntervalMs: 900,
      liveProgress: true,
    });

    pipeline.push(summary("s1"));
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 2; i <= PROGRESS_MAX_INTERMEDIATE_SENDS; i += 1) {
      pipeline.push(summary(`s${i}`));
      await vi.advanceTimersByTimeAsync(900);
    }
    expect(sender.calls).toHaveLength(PROGRESS_MAX_INTERMEDIATE_SENDS);

    pipeline.push(summary("s31"));
    await vi.advanceTimersByTimeAsync(PROGRESS_MIN_INTERVAL_MS - 1);
    expect(sender.calls).toHaveLength(PROGRESS_MAX_INTERMEDIATE_SENDS);

    await vi.advanceTimersByTimeAsync(1);
    expect(sender.calls).toHaveLength(PROGRESS_MAX_INTERMEDIATE_SENDS + 1);
    expect(sender.calls.at(-1)?.body).toEqual({
      seq: PROGRESS_MAX_INTERMEDIATE_SENDS + 1,
      kind: "public_summary",
      text: "s31",
    });

    pipeline.push(summary("s32"));
    await vi.advanceTimersByTimeAsync(PROGRESS_MIN_INTERVAL_MS - 1);
    expect(sender.calls).toHaveLength(PROGRESS_MAX_INTERMEDIATE_SENDS + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sender.calls).toHaveLength(PROGRESS_MAX_INTERMEDIATE_SENDS + 2);
  });

  it("keeps stopping at the cap when liveProgress is disabled or minIntervalMs is omitted", async () => {
    vi.useFakeTimers();
    const senderA = fakeSender();
    const disabled = new ProgressPipeline(senderA, "job-1", ownership, {
      minIntervalMs: 900,
      maxIntermediateSends: 2,
    });
    disabled.push(summary("a"));
    await vi.advanceTimersByTimeAsync(0);
    disabled.push(summary("b"));
    await vi.advanceTimersByTimeAsync(900);
    disabled.push(summary("c"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(senderA.calls).toHaveLength(2);

    const senderB = fakeSender();
    const noInterval = new ProgressPipeline(senderB, "job-2", ownership, {
      liveProgress: true,
      maxIntermediateSends: 2,
    });
    noInterval.push(summary("a"));
    await vi.advanceTimersByTimeAsync(0);
    noInterval.push(summary("b"));
    await vi.advanceTimersByTimeAsync(PROGRESS_MIN_INTERVAL_MS);
    noInterval.push(summary("c"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(senderB.calls).toHaveLength(2);
  });

  it("resends the latest event with the same seq and resend=true every 5s until confirmed", async () => {
    vi.useFakeTimers();
    const sender = fakeSender({
      reply: (_call, index) => (index < 2 ? unconfirmed : confirmed(1)),
    });
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, {
      minIntervalMs: 900,
      liveProgress: true,
    });

    pipeline.push(summary("最新"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.calls).toHaveLength(1);
    expect(sender.calls[0]?.body).toEqual({ seq: 1, kind: "public_summary", text: "最新" });

    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS - 1);
    expect(sender.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(sender.calls).toHaveLength(2);
    expect(sender.calls[1]?.body).toEqual({
      seq: 1,
      kind: "public_summary",
      text: "最新",
      resend: true,
    });

    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS);
    expect(sender.calls).toHaveLength(3);
    expect(sender.calls[2]?.body).toEqual({
      seq: 1,
      kind: "public_summary",
      text: "最新",
      resend: true,
    });

    // index 2 returned confirmed(1), so no further resends happen.
    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS * 3);
    expect(sender.calls).toHaveLength(3);
  });

  it("stops resending when snapshot_seq is greater than the held seq in the same generation", async () => {
    vi.useFakeTimers();
    const sender = fakeSender({
      reply: () => confirmed(5),
    });
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, {
      minIntervalMs: 900,
      liveProgress: true,
    });

    pipeline.push(summary("seq1"));
    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS * 3);
    expect(sender.calls).toHaveLength(1);
  });

  it("does not treat mismatched generation, lower seq, or null values as confirmation", async () => {
    vi.useFakeTimers();
    const replies: ProgressReportResult[] = [
      confirmed(1, ownership.generation - 1),
      confirmed(1, ownership.generation + 1),
      { accepted: true, snapshotGeneration: ownership.generation, snapshotSeq: null },
      { accepted: true, snapshotGeneration: null, snapshotSeq: 1 },
      { accepted: true, snapshotGeneration: ownership.generation, snapshotSeq: 1 },
    ];
    const sender = fakeSender({
      reply: (_call, index) => replies[index] ?? unconfirmed,
    });
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, {
      minIntervalMs: 900,
      liveProgress: true,
    });

    pipeline.push(summary("1件目"));
    await vi.advanceTimersByTimeAsync(0);
    pipeline.push(summary("2件目"));
    await vi.advanceTimersByTimeAsync(900);
    // index 0 (seq 1) was superseded by seq 2; index 1 (seq 2) got wrong generation+1.
    expect(sender.calls).toHaveLength(2);

    // index 2: null seq -> resend continues
    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS);
    expect(sender.calls).toHaveLength(3);

    // index 3: null gen -> resend continues
    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS);
    expect(sender.calls).toHaveLength(4);

    // index 4: snapshot_seq (1) < held seq (2) -> resend continues
    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS);
    expect(sender.calls).toHaveLength(5);

    // Subsequent replies are unconfirmed so resends continue.
    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS);
    expect(sender.calls).toHaveLength(6);
    expect(sender.calls.slice(2).every((c) => c.body.resend === true && c.body.seq === 2)).toBe(
      true,
    );

    pipeline.discard();
  });

  it("resets the resend timer when a new real change arrives", async () => {
    vi.useFakeTimers();
    const sender = fakeSender({ reply: () => unconfirmed });
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, {
      minIntervalMs: 900,
      liveProgress: true,
    });

    pipeline.push(summary("1件目"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(3_000);
    pipeline.push(summary("2件目"));
    await vi.advanceTimersByTimeAsync(0);
    expect(sender.calls).toHaveLength(2);

    // 5s from the 1st event (2s after the 2nd) must not trigger resend.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sender.calls).toHaveLength(2);

    // 5s from the 2nd event triggers resend of seq 2.
    await vi.advanceTimersByTimeAsync(2_999);
    expect(sender.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sender.calls).toHaveLength(3);
    expect(sender.calls[2]?.body).toEqual({
      seq: 2,
      kind: "public_summary",
      text: "2件目",
      resend: true,
    });

    pipeline.discard();
  });

  it("cancels resend on flush and discard and does not resend after thrown errors", async () => {
    vi.useFakeTimers();

    const flushSender = fakeSender({ reply: () => unconfirmed });
    const flushPipeline = new ProgressPipeline(flushSender, "job-1", ownership, {
      minIntervalMs: 900,
      liveProgress: true,
    });
    flushPipeline.push(summary("a"));
    await vi.advanceTimersByTimeAsync(0);
    flushPipeline.push(summary("b"));
    await flushPipeline.flush();
    expect(flushSender.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS * 3);
    expect(flushSender.calls).toHaveLength(2);

    const discardSender = fakeSender({ reply: () => unconfirmed });
    const discardPipeline = new ProgressPipeline(discardSender, "job-2", ownership, {
      minIntervalMs: 900,
      liveProgress: true,
    });
    discardPipeline.push(summary("a"));
    await vi.advanceTimersByTimeAsync(0);
    discardPipeline.discard();
    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS * 3);
    expect(discardSender.calls).toHaveLength(1);

    const errorSender = fakeSender({ fail: true });
    const errorPipeline = new ProgressPipeline(errorSender, "job-3", ownership, {
      minIntervalMs: 900,
      liveProgress: true,
    });
    errorPipeline.push(summary("a"));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS * 3);
    expect(errorSender.calls).toHaveLength(1);
  });

  it("does not resend when liveProgress is disabled", async () => {
    vi.useFakeTimers();
    const sender = fakeSender({ reply: () => unconfirmed });
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, {
      minIntervalMs: 900,
    });
    pipeline.push(summary("a"));
    await vi.advanceTimersByTimeAsync(PROGRESS_RESEND_INTERVAL_MS * 3);
    expect(sender.calls).toHaveLength(1);
  });
});
