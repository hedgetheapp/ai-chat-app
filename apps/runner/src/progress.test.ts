import { describe, expect, it, vi } from "vitest";
import type { ProgressEvent } from "./adapter";
import { ProgressPipeline } from "./progress";
import type { Ownership, ProgressReportBody } from "./worker-api";

const ownership: Ownership = { leaseToken: "lease-1", generation: 3 };

type Call = { jobId: string; body: ProgressReportBody };

function fakeSender(options: { fail?: boolean; gate?: Promise<void> } = {}) {
  const calls: Call[] = [];
  return {
    calls,
    async reportProgress(jobId: string, _ownership: Ownership, body: ProgressReportBody) {
      calls.push({ jobId, body });
      if (options.gate) await options.gate;
      if (options.fail) throw new Error("network down");
      return { accepted: true };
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
    pipeline.discard();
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

  it("stops intermediate sends at the cap", async () => {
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
    pipeline.discard();
    await sleep(20);
    expect(sender.calls).toHaveLength(2);
  });

  it("swallows send failures and still accumulates steps", async () => {
    const sender = fakeSender({ fail: true });
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, { minIntervalMs: 0 });
    pipeline.push(thought("失敗しても残る"));
    await tick();
    pipeline.discard();
    expect(pipeline.accumulatedSteps()).toEqual([{ kind: "thought", text: "失敗しても残る" }]);
  });

  it("discard keeps accumulated steps and sends no pending event", async () => {
    const sender = fakeSender();
    const pipeline = new ProgressPipeline(sender, "job-1", ownership, { minIntervalMs: 40 });
    pipeline.push(thought("即時"));
    await tick();
    pipeline.push(thought("保留中"));
    pipeline.discard();
    await sleep(60);
    expect(sender.calls.map((call) => call.body)).toEqual([
      { seq: 1, kind: "public_summary", text: "即時" },
    ]);
    expect(pipeline.accumulatedSteps()).toEqual([
      { kind: "thought", text: "即時" },
      { kind: "thought", text: "保留中" },
    ]);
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
