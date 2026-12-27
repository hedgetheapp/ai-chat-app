import { describe, expect, it, vi } from "vitest";
import { executeOpenAiHttpTool } from "./openai-http-tools";
import { WorkerApi, WorkerApiError, WorkerApiNetworkError } from "./worker-api";

const ownership = { leaseToken: "fixture-lease", generation: 7 };
const job = "sample/id";
function setup(status: number, json: unknown) {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify(json), { status }));
  const api = new WorkerApi({
    baseUrl: "https://worker.invalid/",
    authToken: "fixture-only",
    fetchFn: send,
  });
  return { api, send };
}

describe("WorkerApi.fetchContext", () => {
  it("uses POST, encodes job ID, maps ownership and projects document_id", async () => {
    const body = {
      kind: "document",
      job_id: job,
      attempt_generation: 7,
      document: { id: "d", content_md: "abc" },
    };
    const { api, send } = setup(200, body);
    expect(await api.fetchContext(job, ownership, { kind: "document", documentId: "d" })).toEqual({
      kind: "ok",
      body,
    });
    const [url, init] = send.mock.calls[0] ?? [];
    expect(url).toBe("https://worker.invalid/api/v1/runner/jobs/sample%2Fid/context");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
    expect(JSON.parse(String(init?.body))).toEqual({
      lease_token: "fixture-lease",
      attempt_generation: 7,
      kind: "document",
      document_id: "d",
    });
  });
  it("omits an absent cursor and preserves a provided opaque cursor", async () => {
    for (const cursor of [undefined, "pg+2="]) {
      const { api, send } = setup(200, {
        kind: "history_full",
        job_id: job,
        attempt_generation: 7,
        entries: [],
        next_cursor: null,
      });
      await api.fetchContext(
        job,
        ownership,
        cursor === undefined ? { kind: "history_full" } : { kind: "history_full", cursor },
      );
      expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({
        kind: "history_full",
        lease_token: "fixture-lease",
        attempt_generation: 7,
        ...(cursor === undefined ? {} : { cursor }),
      });
    }
  });
  it("returns a conflict value with reason, error, or unknown", async () => {
    for (const [body, expected] of [
      [{ reason: "disposed", error: "fallback" }, "disposed"],
      [{ reason: null, error: "lost" }, "lost"],
      [{ error: 7 }, "unknown"],
      [null, "unknown"],
    ] as const) {
      const { api } = setup(409, body);
      expect(await api.fetchContext(job, ownership, { kind: "history_full" })).toEqual({
        kind: "conflict",
        reason: expected,
      });
    }
  });
  it("renders both a Worker conflict value and a legacy thrown 409 as the fixed tool error", async () => {
    const { api } = setup(409, { reason: "must not be displayed" });
    const reply = { content: "処理の所有権が変更されました。", isError: true };
    expect(
      await executeOpenAiHttpTool("read_history", "{}", (req) =>
        api.fetchContext(job, ownership, req),
      ),
    ).toEqual(reply);
    expect(
      await executeOpenAiHttpTool("read_history", "{}", async () => {
        throw new WorkerApiError(409, "must not be displayed");
      }),
    ).toEqual(reply);
  });
  it("aborts the Worker fetch itself, including when already aborted before entry", async () => {
    for (const alreadyAborted of [false, true]) {
      const outer = new AbortController();
      if (alreadyAborted) outer.abort();
      let wire: AbortSignal | undefined;
      let release!: () => void;
      const api = new WorkerApi({
        baseUrl: "https://worker.invalid",
        authToken: "fixture-only",
        fetchFn: (_url, init) =>
          new Promise<Response>((resolve, reject) => {
            release = () => resolve(new Response("{}", { status: 409 }));
            wire = init?.signal ?? undefined;
            if (!wire) throw new Error("signal missing");
            const signal: AbortSignal = wire;
            const abort = () => reject(signal.reason);
            if (signal.aborted) abort();
            else signal.addEventListener("abort", abort, { once: true });
          }),
      });
      const p = api.fetchContext(job, ownership, { kind: "history_full" }, outer.signal);
      try {
        if (!alreadyAborted) outer.abort();
        expect(wire?.aborted).toBe(true);
        await expect(p).rejects.toBeInstanceOf(WorkerApiNetworkError);
      } finally {
        release();
        await p.catch(() => undefined);
      }
    }
  });
  it("preserves the Worker timeout with a live external signal", async () => {
    vi.useFakeTimers();
    try {
      const outer = new AbortController();
      const api = new WorkerApi({
        baseUrl: "https://worker.invalid",
        authToken: "fixture-only",
        timeoutMs: 10,
        fetchFn: (_url, init) =>
          new Promise<Response>((_, reject) => {
            const signal = init?.signal;
            if (!signal) throw new Error("signal missing");
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      });
      const pending = api.fetchContext(job, ownership, { kind: "history_full" }, outer.signal);
      const rejected = expect(pending).rejects.toBeInstanceOf(WorkerApiNetworkError);
      await vi.advanceTimersByTimeAsync(10);
      await rejected;
      expect(outer.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it("rejects a different generation or job, and non-200 statuses", async () => {
    for (const body of [
      { job_id: job, attempt_generation: 6 },
      { job_id: "different", attempt_generation: 7 },
    ]) {
      await expect(
        setup(200, body).api.fetchContext(job, ownership, { kind: "history_full" }),
      ).rejects.toMatchObject({ error: "context_identity_mismatch" });
    }
    await expect(
      setup(503, { error: "busy" }).api.fetchContext(job, ownership, { kind: "history_full" }),
    ).rejects.toMatchObject({ status: 503 });
  });
});
