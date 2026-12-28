import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutionInput, ProgressEvent } from "./adapter";
import { OpenAiHttpAdapter, type OpenAiHttpAdapterOptions } from "./adapter-openai-http";
import { serializeAuxiliaryContext, utf8ByteLength } from "./adapter-runtime";
import { OpenAiHttpStateStore } from "./openai-http-state";
import type { ContextFetcher } from "./openai-http-tools";
import type { ClaimResponse, HistoryEntry } from "./worker-api";

const providerId = "test-provider";
const baseUrl = "https://example.invalid/v1/";
const key = "dummy-key-only";
const at = "2026-01-01T00:00:00.000Z";
function entry(
  id: string,
  sender_type: HistoryEntry["sender_type"],
  content_md: string,
): HistoryEntry {
  return { id, turn_seq: 1, server_seq: 1, sender_type, sender_member_id: null, content_md };
}
function input(): ExecutionInput {
  const claim: ClaimResponse = {
    job: {
      id: "job-1",
      conversation_id: "conv",
      message_id: "current",
      provider_id: providerId,
      provider_key: providerId,
      target_member_id: "member",
      job_type: "reply",
      retry_policy: "at_least_once",
      effective_model: "  requested  ",
      effective_effort: "high",
      effective_custom_prompt: "instructions",
      effective_config_hash: "test",
      turn_seq: 4,
    },
    lease_token: "dummy-lease",
    lease_expires_at: at,
    attempt_generation: 3,
    session_plan: {
      mode: "client_history_replay",
      provider_session_id: "ignore-me",
      execution_session_id: null,
    },
    confirmed_history: [
      entry("sys", "system", "system text"),
      entry("u", "user", "previous"),
      entry("a", "ai_member", "answer"),
      entry("current", "user", "question"),
      entry("future", "user", "not supplied"),
    ],
  };
  return { jobId: claim.job.id, providerId, claim };
}
function response(data: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(data), init);
}
function answer(extra: Record<string, unknown> = {}) {
  return response({ choices: [{ message: { content: " final " } }], ...extra });
}
function toolsReply(...names: string[]) {
  return response({
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: names.map((name, i) => ({
            id: `call-${i}`,
            type: "function",
            function: {
              name,
              arguments: name === "read_history" ? "{}" : '{"document_id":"private-doc"}',
            },
          })),
        },
      },
    ],
  });
}
function make(fetchFn: typeof fetch, opt: Partial<OpenAiHttpAdapterOptions> = {}) {
  return new OpenAiHttpAdapter({
    providerId,
    baseUrl,
    apiKeySource: async () => key,
    fetchFn,
    timeoutMs: 5000,
    ...opt,
  });
}
function fetchMock() {
  return vi.fn<typeof fetch>();
}
function sent(f: ReturnType<typeof fetchMock>, i = 0) {
  const [url, init] = f.mock.calls[i] ?? [];
  if (!init || typeof init.body !== "string") throw Error("missing request");
  return { url, init, json: JSON.parse(init.body) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
afterEach(() => vi.useRealTimers());
describe("OpenAiHttpAdapter.start", () => {
  it("uses the owned turn, UTF-8 context and no history after that turn; maps usage incl zero", async () => {
    const f = fetchMock().mockResolvedValue(
      answer({
        model: "actual",
        usage: {
          prompt_tokens: 17,
          completion_tokens: 6,
          completion_tokens_details: { reasoning_tokens: 2 },
          prompt_tokens_details: { cached_tokens: 0 },
          total_tokens: 23,
        },
      }),
    );
    const i = input();
    i.claim.auxiliary_context = {
      root_message: { id: "root", sender_type: "user", sender_member_id: null, content_md: "補助" },
    };
    const a = make(f);
    const h = a.start(i);
    expect(await h.completion).toEqual({
      kind: "completed",
      contentMd: " final ",
      partialContentMd: " final ",
      sessionOutcome: {
        mode: "client_history_replay",
        provider_session_id: null,
        actual_model: "actual",
        usage: {
          input_tokens: 17,
          output_tokens: 6,
          thinking_tokens: 2,
          cached_tokens: 0,
          total_tokens: 23,
        },
      },
    });
    expect(h.partialContent()).toBe(" final ");
    expect(a.healthSnapshot()).toMatchObject({ state: "active" });
    const { url, init, json } = sent(f);
    expect(url).toBe("https://example.invalid/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${key}`);
    expect(json.model).toBe("requested");
    expect(json).not.toHaveProperty("reasoning_effort");
    expect(json.messages).toEqual([
      { role: "system", content: "instructions" },
      { role: "system", content: "system text" },
      { role: "user", content: "previous" },
      { role: "assistant", content: "answer" },
      { role: "user", content: serializeAuxiliaryContext(i.claim.auxiliary_context) },
      { role: "user", content: "question" },
    ]);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("uses opt-in effort, and modelId then effective_model when provider model is absent", async () => {
    for (const opts of [{ modelId: "fallback" }, { modelId: undefined }]) {
      const f = fetchMock().mockResolvedValue(
        answer({ usage: { completion_tokens: "unknown", total_tokens: -3 } }),
      );
      const o = await make(f, { ...opts, effortMode: "reasoning_effort" }).start(input())
        .completion;
      expect(o).toMatchObject({
        kind: "completed",
        sessionOutcome: { actual_model: opts.modelId ?? "requested", usage: null },
      });
      expect(sent(f).json.reasoning_effort).toBe("high");
    }
  });
  it("drops whole oldest entries, charges auxiliary context and omission marker to the byte limit", async () => {
    const i = input();
    i.claim.auxiliary_context = {
      root_message: { id: "r", sender_type: "user", sender_member_id: null, content_md: "補助" },
    };
    i.claim.confirmed_history = [
      entry("1", "user", "古".repeat(30)),
      entry("2", "user", "前".repeat(10)),
      entry("3", "ai_member", "新"),
      entry("current", "user", "現"),
    ];
    const m = "[older history omitted: 2 entries]";
    const aux = serializeAuxiliaryContext(i.claim.auxiliary_context);
    const budget = utf8ByteLength(aux ?? "") + utf8ByteLength(`${m}新`);
    const f = fetchMock().mockResolvedValue(answer());
    expect(await make(f, { maxHistoryTokens: budget }).start(i).completion).toMatchObject({
      kind: "completed",
    });
    expect(sent(f).json.messages.slice(1)).toEqual([
      { role: "system", content: m },
      { role: "assistant", content: "新" },
      { role: "user", content: aux },
      { role: "user", content: "現" },
    ]);
    const noSend = fetchMock();
    expect(await make(noSend, { maxHistoryTokens: budget - 1 }).start(i).completion).toMatchObject({
      kind: "failed",
      errorCode: "SESSION_UNRESUMABLE",
    });
    expect(noSend).not.toHaveBeenCalled();
  });
  it("executes two calls in one round, binds ownership and IDs, reports only static labels", async () => {
    const i = input();
    i.claim.auxiliary_context = {
      project_documents: [
        { id: "private-doc", title: "private title", content_md: "summary", updated_at: at },
      ],
    };
    const impl = vi
      .fn<ContextFetcher>()
      .mockResolvedValueOnce({
        kind: "ok",
        body: {
          kind: "document",
          document: { id: "private-doc", title: "private title", content_md: "document text" },
        },
      })
      .mockResolvedValueOnce({
        kind: "ok",
        body: {
          kind: "history_full",
          entries: [entry("h", "user", "history text")],
          next_cursor: null,
        },
      });
    const factory = vi.fn(() => impl);
    const events: ProgressEvent[] = [];
    i.onProgress = (e) => events.push(e);
    const f = fetchMock()
      .mockResolvedValueOnce(toolsReply("read_document", "read_history"))
      .mockResolvedValueOnce(answer());
    expect(
      await make(f, { contextFetcherFactory: factory, maxToolRounds: 1 }).start(i).completion,
    ).toMatchObject({ kind: "completed" });
    expect(factory).toHaveBeenCalledWith({
      jobId: i.jobId,
      leaseToken: "dummy-lease",
      generation: 3,
      signal: expect.any(AbortSignal),
    });
    expect(impl.mock.calls.map((c) => c[0])).toEqual([
      { kind: "document", documentId: "private-doc" },
      { kind: "history_full" },
    ]);
    expect(f).toHaveBeenCalledTimes(2);
    const first = sent(f).json;
    expect(first.tool_choice).toBe("auto");
    expect(first.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ function: expect.objectContaining({ name: "read_document" }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: "read_history" }) }),
      ]),
    );
    const messages = sent(f, 1).json.messages;
    expect(messages.slice(0, -3)).toEqual(first.messages);
    expect(messages.slice(-3)).toEqual([
      expect.objectContaining({
        role: "assistant",
        tool_calls: [
          expect.objectContaining({ id: "call-0" }),
          expect.objectContaining({ id: "call-1" }),
        ],
      }),
      { role: "tool", tool_call_id: "call-0", content: "document text" },
      { role: "tool", tool_call_id: "call-1", content: expect.stringContaining("history text") },
    ]);
    expect(events).toEqual([
      { kind: "public_summary", stepKind: "summary", text: "資料を参照" },
      { kind: "public_summary", stepKind: "summary", text: "会話履歴を参照" },
    ]);
  });
  it("does not look up an unlisted document even when the provider requests it", async () => {
    const impl = vi.fn<ContextFetcher>();
    const f = fetchMock()
      .mockResolvedValueOnce(toolsReply("read_document"))
      .mockResolvedValueOnce(answer());
    expect(
      await make(f, { contextFetcherFactory: () => impl }).start(input()).completion,
    ).toMatchObject({ kind: "completed" });
    expect(impl).not.toHaveBeenCalled();
    expect(sent(f, 1).json.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call-0" });
  });
  it("allows exactly maxToolRounds; never executes an extra call or retries", async () => {
    const f = fetchMock().mockImplementation(async () => toolsReply("read_history"));
    const impl = vi
      .fn<ContextFetcher>()
      .mockResolvedValue({ kind: "conflict", reason: "already_disposed" });
    const progress = vi.fn();
    const o = await make(f, { maxToolRounds: 1, contextFetcherFactory: () => impl }).start({
      ...input(),
      onProgress: progress,
    }).completion;
    expect(o).toMatchObject({
      kind: "failed",
      errorCode: "PROVIDER_RESPONSE_INVALID",
      errorMessage: expect.stringContaining("tool_round_limit"),
    });
    expect(impl).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("classifies 429, applies quota, gates before retry-after then recovers with a new start", async () => {
    let time = Date.parse(at);
    const store = new OpenAiHttpStateStore();
    const f = fetchMock()
      .mockResolvedValueOnce(
        response(
          { error: { message: "private text" } },
          { status: 429, headers: { "retry-after": "60" } },
        ),
      )
      .mockResolvedValueOnce(answer());
    const a = make(f, { stateStore: store, now: () => new Date(time) });
    const o = await a.start(input()).completion;
    expect(o).toMatchObject({
      kind: "failed",
      errorCode: "PROVIDER_RATE_LIMITED",
      errorMessage: expect.stringContaining("RATE_LIMITED"),
    });
    expect(JSON.stringify(o)).not.toContain("private text");
    expect(JSON.stringify(o)).not.toContain(key);
    expect(store.state).toMatchObject({
      name: "suspended_quota",
      retryAfterSec: 60,
      observedAt: at,
    });
    time += 59_999;
    expect(await a.start(input()).completion).toMatchObject({
      kind: "failed",
      errorCode: "PROVIDER_RATE_LIMITED",
    });
    expect(f).toHaveBeenCalledTimes(1);
    time++;
    expect(await a.start(input()).completion).toMatchObject({ kind: "completed" });
    expect(f).toHaveBeenCalledTimes(2);
    expect(a.healthSnapshot()).toMatchObject({ state: "active" });
  });
  it("does not send when key lookup returns null or throws; never leaks the exception", async () => {
    for (const apiKeySource of [
      async () => null,
      async () => {
        throw Error("private lookup");
      },
    ]) {
      const f = fetchMock();
      const a = make(f, { apiKeySource });
      const o = await a.start(input()).completion;
      expect(o).toMatchObject({
        kind: "failed",
        errorCode: "PROVIDER_AUTH_REQUIRED",
        errorMessage: expect.stringContaining("key_unavailable"),
      });
      expect(JSON.stringify(o)).not.toContain("private lookup");
      expect(a.healthSnapshot()).toMatchObject({
        state: "stopped_intervention",
        reason: "key_unavailable",
      });
      expect(f).not.toHaveBeenCalled();
    }
  });
  it("honors an existing intervention, with a separate configuration code for missing models", async () => {
    for (const kind of [
      "model_not_found",
      "client_restricted",
      "free_tier_changed",
      "auth_invalid",
    ] as const) {
      const store = new OpenAiHttpStateStore();
      store.apply({ type: "inference_failed", kind, at });
      const f = fetchMock();
      const o = await make(f, { stateStore: store }).start(input()).completion;
      expect(o).toMatchObject({
        kind: "failed",
        errorCode:
          kind === "model_not_found" ? "PROVIDER_CONFIG_INVALID" : "PROVIDER_AUTH_REQUIRED",
      });
      expect(f).not.toHaveBeenCalled();
    }
  });
  it("blank effective model is a preparation failure even with modelId configured", async () => {
    const i = input();
    i.claim.job.effective_model = "  ";
    const f = fetchMock();
    expect(await make(f, { modelId: "fallback" }).start(i).completion).toMatchObject({
      kind: "failed",
      errorCode: "PROVIDER_CONFIG_INVALID",
      errorMessage: expect.stringContaining("effective_model_missing"),
    });
    expect(f).not.toHaveBeenCalled();
  });
  it("stop aborts in-flight HTTP and settles immediately even if the transport ignores it", async () => {
    const start = deferred<AbortSignal>();
    const late = deferred<Response>();
    const f = fetchMock().mockImplementation(async (_url, init) => {
      if (!init?.signal) throw Error("missing signal");
      start.resolve(init.signal);
      return late.promise;
    });
    const a = make(f);
    const h = a.start(input());
    const signal = await start.promise;
    expect(await h.stop(0, 0)).toBe("exited");
    expect(signal.aborted).toBe(true);
    expect(await h.completion).toMatchObject({
      kind: "failed",
      errorCode: "EXECUTION_STOPPED",
      partialContentMd: null,
    });
    expect(h.cancellationOutcomeUnknown?.()).toBe(false);
    late.resolve(answer());
    await Promise.resolve();
    await Promise.resolve();
    expect(a.healthSnapshot()).toMatchObject({ state: "unobserved" });
    expect(h.partialContent()).toBeNull();
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("stop during key lookup cannot start a late HTTP request", async () => {
    const pending = deferred<string | null>();
    const f = fetchMock();
    const a = make(f, { apiKeySource: () => pending.promise });
    const h = a.start(input());
    await h.stop(0, 0);
    pending.resolve(key);
    expect(await h.completion).toMatchObject({ errorCode: "EXECUTION_STOPPED" });
    await Promise.resolve();
    expect(f).not.toHaveBeenCalled();
    expect(a.healthSnapshot()).toMatchObject({ state: "unobserved" });
  });
  it("one deadline covers key lookup, tools, and round two, without a fresh timeout per send", async () => {
    vi.useFakeTimers();
    const second = deferred<Response>();
    let signal: AbortSignal | null | undefined;
    const f = fetchMock()
      .mockResolvedValueOnce(toolsReply("read_history"))
      .mockImplementationOnce(async (_url, init) => {
        signal = init?.signal;
        return second.promise;
      });
    const a = make(f, {
      timeoutMs: 100,
      apiKeySource: () => new Promise((r) => setTimeout(() => r(key), 30)),
      contextFetcherFactory: () => () =>
        new Promise((r) =>
          setTimeout(() => r({ kind: "conflict", reason: "already_disposed" }), 50),
        ),
    });
    const h = a.start(input());
    await vi.advanceTimersByTimeAsync(99);
    expect(f).toHaveBeenCalledTimes(2);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(await h.completion).toMatchObject({
      kind: "failed",
      errorCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      errorMessage: expect.stringContaining("TIMEOUT"),
    });
    second.resolve(answer());
    await vi.advanceTimersByTimeAsync(1);
    expect(a.healthSnapshot()).toMatchObject({ state: "unobserved" });
  });
  it("the deadline also settles a stalled context fetch; late results cannot trigger another send", async () => {
    vi.useFakeTimers();
    const wait = deferred<Awaited<ReturnType<ContextFetcher>>>();
    const impl = vi.fn<ContextFetcher>().mockReturnValue(wait.promise);
    const f = fetchMock().mockResolvedValueOnce(toolsReply("read_history"));
    const a = make(f, { timeoutMs: 50, contextFetcherFactory: () => impl });
    const h = a.start(input());
    await vi.advanceTimersByTimeAsync(49);
    expect(impl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await h.completion).toMatchObject({
      kind: "failed",
      errorMessage: expect.stringContaining("TIMEOUT"),
    });
    wait.resolve({ kind: "conflict", reason: "already_disposed" });
    await vi.advanceTimersByTimeAsync(1);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("rejects invalid/blank provider replies without putting raw bytes in diagnostics", async () => {
    for (const res of [
      response({ choices: [{ message: { content: " " } }] }),
      new Response("private bad json"),
      response({ choices: [{ message: { tool_calls: [{ id: "private bad call" }] } }] }),
    ]) {
      const f = fetchMock().mockResolvedValue(res);
      const o = await make(f).start(input()).completion;
      expect(o).toMatchObject({ kind: "failed", errorCode: "PROVIDER_RESPONSE_INVALID" });
      expect(JSON.stringify(o)).not.toContain("private bad");
      expect(f).toHaveBeenCalledTimes(1);
    }
  });
  it("classifies a transport rejection without leaking its error message or retrying", async () => {
    const f = fetchMock().mockRejectedValue(new TypeError("private transport detail"));
    const a = make(f);
    const o = await a.start(input()).completion;
    expect(o).toMatchObject({
      kind: "failed",
      errorCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      errorMessage: expect.stringContaining("NETWORK_ERROR"),
    });
    expect(JSON.stringify(o)).not.toContain("private transport detail");
    expect(a.healthSnapshot()).toMatchObject({ state: "unobserved" });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("keeps a known 429 even if reading the optional error body fails", async () => {
    const res = new Response(null, { status: 429, headers: { "retry-after": "3" } });
    vi.spyOn(res, "text").mockRejectedValue(new Error("private body failure"));
    const f = fetchMock().mockResolvedValue(res);
    const a = make(f);
    const o = await a.start(input()).completion;
    expect(o).toMatchObject({ kind: "failed", errorCode: "PROVIDER_RATE_LIMITED" });
    expect(JSON.stringify(o)).not.toContain("private body failure");
    expect(a.healthSnapshot()).toMatchObject({ state: "suspended_quota" });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("does not send a different turn when the claimed current turn is missing", async () => {
    const i = input();
    i.claim.job.message_id = "missing";
    const f = fetchMock();
    expect(await make(f).start(i).completion).toMatchObject({
      kind: "failed",
      errorCode: "CURRENT_TURN_NOT_FOUND",
    });
    expect(f).not.toHaveBeenCalled();
  });
  it("expires during credential lookup without a send or a late state transition", async () => {
    vi.useFakeTimers();
    const pending = deferred<string | null>();
    const f = fetchMock();
    const a = make(f, { timeoutMs: 10, apiKeySource: () => pending.promise });
    const h = a.start(input());
    await vi.advanceTimersByTimeAsync(10);
    expect(await h.completion).toMatchObject({
      errorCode: "PROVIDER_TEMPORARILY_UNAVAILABLE",
      errorMessage: expect.stringContaining("TIMEOUT"),
    });
    pending.resolve(null);
    await vi.advanceTimersByTimeAsync(1);
    expect(f).not.toHaveBeenCalled();
    expect(a.healthSnapshot()).toMatchObject({ state: "unobserved" });
  });
});
