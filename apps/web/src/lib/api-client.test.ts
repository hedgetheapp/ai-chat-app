import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConversationApiError,
  fetchConversations,
  fetchMembers,
  isExplicitJobRefusal,
} from "../conversation/api";
import { fetchMembersList } from "../outbox/api";
import { fetchProvidersList } from "../settings/providers-api";
import { Refusal, request } from "../tasks/api";
import {
  ApiHttpError,
  classifyHttpStatus,
  createInFlightDedup,
  fetchJson,
  fetchJsonDedupedGET,
  isRecord,
  MEMBERS_ARCHIVED_LIST_SCOPE,
  PROVIDERS_LIST_SCOPE,
} from "./api-client";

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error("uninitialized deferred");
  };
  let reject: (reason: unknown) => void = () => {
    throw new Error("uninitialized deferred");
  };
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("HTTP transport (new helper only)", () => {
  it("classifies every kind without redefining a module's public errors", () => {
    for (const [status, kind] of [
      [200, "ok"],
      [299, "ok"],
      [401, "auth_required"],
      [403, "forbidden"],
      [404, "not_found"],
      [409, "conflict"],
      [429, "rate_limited"],
      [400, "client_error"],
      [422, "client_error"],
      [499, "client_error"],
      [500, "server_error"],
      [599, "server_error"],
      [0, "unknown"],
      [302, "unknown"],
      [600, "unknown"],
    ] as const) {
      expect(classifyHttpStatus(status)).toBe(kind);
    }
    expect(new ApiHttpError(409).kind).toBe("conflict");
    expect(isRecord({})).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord([])).toBe(false);
  });

  it("passes same-origin credentials and signal, without a body/content-type for GET", async () => {
    const ctl = new AbortController();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(json({ ok: true }));
    expect(
      await fetchJson("/fixture", { method: "GET", fetchFn, signal: ctl.signal }),
    ).toMatchObject({
      status: 200,
      ok: true,
      raw: { ok: true },
      parseFailed: false,
      redirected: false,
    });
    expect(fetchFn.mock.calls[0]).toEqual([
      "/fixture",
      {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: ctl.signal,
      },
    ]);
  });

  it("serializes an explicit JSON body and returns non-2xx without throwing", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(json({ error: "bad" }, 409));
    expect(
      await fetchJson("/fixture", { method: "POST", body: { value: 1 }, fetchFn }),
    ).toMatchObject({
      status: 409,
      ok: false,
      raw: { error: "bad" },
      parseFailed: false,
    });
    const init = fetchFn.mock.calls[0]?.[1];
    expect(init?.headers).toEqual({
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    expect(init?.body).toBe('{"value":1}');
  });

  it("distinguishes valid JSON null, malformed JSON and an empty response", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(null))
      .mockResolvedValueOnce(new Response("{invalid", { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await fetchJson("/fixture", { fetchFn })).toMatchObject({
      status: 200,
      raw: null,
      parseFailed: false,
    });
    const malformed = await fetchJson("/fixture", { fetchFn });
    expect(malformed).toMatchObject({ status: 200, raw: null, parseFailed: true });
    expect(malformed.parseError).toBeInstanceOf(SyntaxError);
    expect(await fetchJson("/fixture", { fetchFn })).toMatchObject({
      status: 204,
      raw: null,
      parseFailed: true,
    });
  });

  it("propagates fetch, body stream and abort errors rather than parseFailed", async () => {
    const network = new TypeError("fixture fetch failed");
    const aborted = new DOMException("fixture cancellation", "AbortError");
    const streamError = new TypeError("fixture body failed");
    const bodyAbort = json({});
    const bodyFailure = json({});
    vi.spyOn(bodyAbort, "json").mockRejectedValue(aborted);
    vi.spyOn(bodyFailure, "json").mockRejectedValue(streamError);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(network)
      .mockResolvedValueOnce(bodyFailure)
      .mockResolvedValueOnce(bodyAbort);
    await expect(fetchJson("/fixture", { fetchFn })).rejects.toBe(network);
    await expect(fetchJson("/fixture", { fetchFn })).rejects.toBe(streamError);
    await expect(fetchJson("/fixture", { fetchFn })).rejects.toBe(aborted);
  });
});

describe("in-flight GET (synthetic fetch, no real requests)", () => {
  it("(a) detaches A before the shared transport completes, B remains live", async () => {
    const dedup = createInFlightDedup();
    const pending = deferred<Response>();
    const fetchFn = vi.fn<typeof fetch>().mockReturnValue(pending.promise);
    const aCtl = new AbortController();
    const bCtl = new AbortController();
    const a = dedup.fetchJsonDedupedGET("/fixture", {
      fetchFn,
      dedupScope: PROVIDERS_LIST_SCOPE,
      signal: aCtl.signal,
    });
    const b = dedup.fetchJsonDedupedGET("/fixture", {
      fetchFn,
      dedupScope: PROVIDERS_LIST_SCOPE,
      signal: bCtl.signal,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const aRejected = expect(a).rejects.toMatchObject({ name: "AbortError" });
    aCtl.abort();
    await aRejected;
    // The original transport is still unresolved at this assertion.
    expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    pending.resolve(json({ value: "B" }));
    await expect(b).resolves.toMatchObject({ raw: { value: "B" } });
  });

  it("(b) all readers abort, C is independent, late old cleanup doesn't evict C", async () => {
    const dedup = createInFlightDedup();
    const old = deferred<Response>();
    const fresh = deferred<Response>();
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(fresh.promise);
    const aCtl = new AbortController();
    const bCtl = new AbortController();
    const options = { fetchFn, dedupScope: PROVIDERS_LIST_SCOPE } as const;
    const a = dedup.fetchJsonDedupedGET("/fixture", { ...options, signal: aCtl.signal });
    const b = dedup.fetchJsonDedupedGET("/fixture", { ...options, signal: bCtl.signal });
    const aRejected = expect(a).rejects.toMatchObject({ name: "AbortError" });
    const bRejected = expect(b).rejects.toMatchObject({ name: "AbortError" });
    aCtl.abort();
    bCtl.abort();
    await Promise.all([aRejected, bRejected]);
    expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

    const c = dedup.fetchJsonDedupedGET("/fixture", options);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    old.reject(new DOMException("late old cancellation", "AbortError"));
    // Drain the already queued microtasks for the old rejection and cleanup.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const d = dedup.fetchJsonDedupedGET("/fixture", options);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
    fresh.resolve(json({ value: "fresh" }));
    expect(await Promise.all([c, d])).toEqual([
      expect.objectContaining({ raw: { value: "fresh" } }),
      expect.objectContaining({ raw: { value: "fresh" } }),
    ]);
  });

  it("(c) already-aborted reader starts no fetch", async () => {
    const dedup = createInFlightDedup();
    const ctl = new AbortController();
    ctl.abort();
    const fetchFn = vi.fn<typeof fetch>();
    await expect(
      dedup.fetchJsonDedupedGET("/fixture", {
        signal: ctl.signal,
        fetchFn,
        dedupScope: PROVIDERS_LIST_SCOPE,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("(d) shares only in flight, not after completion or across queries", async () => {
    const dedup = createInFlightDedup();
    const first = deferred<Response>();
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async () => json({ value: "later" }));
    const options = { fetchFn, dedupScope: PROVIDERS_LIST_SCOPE } as const;
    const a = dedup.fetchJsonDedupedGET("/fixture?a=1", options);
    const b = dedup.fetchJsonDedupedGET("/fixture?a=1", options);
    const other = dedup.fetchJsonDedupedGET("/fixture?a=2", options);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    first.resolve(json({ value: "first" }));
    await Promise.all([a, b, other]);
    await dedup.fetchJsonDedupedGET("/fixture?a=1", options);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("(d) different fetch references each fetch, generic POST never joins a GET", async () => {
    const dedup = createInFlightDedup();
    const one = deferred<Response>();
    const two = deferred<Response>();
    const fetchA = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(one.promise)
      .mockImplementationOnce(async () => json("post"));
    const fetchB = vi.fn<typeof fetch>().mockReturnValue(two.promise);
    const a = dedup.fetchJsonDedupedGET("/fixture", {
      fetchFn: fetchA,
      dedupScope: PROVIDERS_LIST_SCOPE,
    });
    const b = dedup.fetchJsonDedupedGET("/fixture", {
      fetchFn: fetchB,
      dedupScope: PROVIDERS_LIST_SCOPE,
    });
    expect(fetchA).toHaveBeenCalledTimes(1);
    expect(fetchB).toHaveBeenCalledTimes(1);
    expect(
      await fetchJson("/fixture", { method: "POST", body: {}, fetchFn: fetchA }),
    ).toMatchObject({
      raw: "post",
    });
    expect(fetchA).toHaveBeenCalledTimes(2);
    one.resolve(json("A"));
    two.resolve(json("B"));
    expect(await a).toMatchObject({ raw: "A" });
    expect(await b).toMatchObject({ raw: "B" });
  });

  it("(e) different scopes return independent responses", async () => {
    const dedup = createInFlightDedup();
    const one = deferred<Response>();
    const two = deferred<Response>();
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(one.promise)
      .mockReturnValueOnce(two.promise);
    const a = dedup.fetchJsonDedupedGET("/fixture", {
      fetchFn,
      dedupScope: PROVIDERS_LIST_SCOPE,
    });
    const b = dedup.fetchJsonDedupedGET("/fixture", {
      fetchFn,
      dedupScope: MEMBERS_ARCHIVED_LIST_SCOPE,
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    one.resolve(json("scope A"));
    two.resolve(json("scope B"));
    expect(await a).toMatchObject({ raw: "scope A" });
    expect(await b).toMatchObject({ raw: "scope B" });
  });

  it("(f) old readers receive the old generation, later readers get a new fetch", async () => {
    const dedup = createInFlightDedup();
    const old = deferred<Response>();
    const fresh = deferred<Response>();
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(fresh.promise);
    const options = { fetchFn, dedupScope: PROVIDERS_LIST_SCOPE } as const;
    const a = dedup.fetchJsonDedupedGET("/fixture", options);
    const b = dedup.fetchJsonDedupedGET("/fixture", options);
    dedup.bumpDedupGeneration(PROVIDERS_LIST_SCOPE);
    const c = dedup.fetchJsonDedupedGET("/fixture", options);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    old.resolve(json("old"));
    expect(await a).toMatchObject({ raw: "old" });
    expect(await b).toMatchObject({ raw: "old" });
    fresh.resolve(json("new"));
    expect(await c).toMatchObject({ raw: "new" });
  });

  it("a mismatched application scope/URL is not admitted into the singleton", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => json(null));
    await Promise.all([
      fetchJsonDedupedGET("/api/v1/members", {
        fetchFn,
        dedupScope: MEMBERS_ARCHIVED_LIST_SCOPE,
      }),
      fetchJsonDedupedGET("/api/v1/members", {
        fetchFn,
        dedupScope: MEMBERS_ARCHIVED_LIST_SCOPE,
      }),
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe("ordinary UI adapter boundaries, injected fetch only", () => {
  it("members: conversation and outbox with archived query fetch independently (dedup retreated)", async () => {
    const row = { id: "fixture", name: "Fixture", is_archived: 0, role_title: "" };
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => json({ members: [row] }));
    const a = fetchMembers(true, undefined, fetchFn);
    const b = fetchMembersList(new AbortController().signal, fetchFn);
    // W-5 retreat: the members group no longer shares an in-flight fetch.
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[0]?.[0]).toBe("/api/v1/members?include_archived=1");
    expect(fetchFn.mock.calls[1]?.[0]).toBe("/api/v1/members?include_archived=1");
    expect(await a).toEqual([expect.objectContaining({ id: row.id, is_archived: false })]);
    expect(await b).toEqual({
      ok: true,
      members: [{ id: row.id, name: row.name, is_archived: false }],
    });
  });

  it("providers: non-sharing settings transport keeps two requests", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => json({ providers: [] }));
    const a = fetchProvidersList(new AbortController().signal, fetchFn);
    const b = fetchProvidersList(new AbortController().signal, fetchFn);
    await Promise.all([a, b]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("preserves settings HTTP status and malformed-body results", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("{invalid", { status: 200 }))
      .mockResolvedValueOnce(json({ providers: [{ id: "incomplete" }] }));
    const signal = new AbortController().signal;
    expect(await fetchProvidersList(signal, fetchFn)).toEqual({
      ok: false,
      providers: [],
      status: 503,
    });
    expect(await fetchProvidersList(signal, fetchFn)).toEqual({ ok: false, providers: [] });
    expect(await fetchProvidersList(signal, fetchFn)).toEqual({
      ok: false,
      providers: [],
      status: 200,
    });
  });

  it("409 stays Refusal in tasks and non-explicit in conversation", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => json({ error: "fixture_conflict", current: null }, 409));
    vi.stubGlobal("fetch", fetchFn);
    const ctl = new AbortController();
    await expect(request("fixture", ctl.signal)).rejects.toBeInstanceOf(Refusal);
    const init = fetchFn.mock.calls[0]?.[1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal).not.toBe(ctl.signal);
    expect(init?.cache).toBe("no-store");

    const error = await fetchConversations(undefined, undefined, fetchFn).catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(ConversationApiError);
    expect(error).toMatchObject({ status: 409, code: "fixture_conflict" });
    expect(isExplicitJobRefusal(error)).toBe(false);
  });

  it("tasks preserves the redirected-response rejection", async () => {
    const redirected = json({});
    Object.defineProperty(redirected, "redirected", { value: true });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(redirected);
    vi.stubGlobal("fetch", fetchFn);
    await expect(request("fixture")).rejects.toThrow("応答の形式を確認できません");
  });
});

describe("members GET: independent body decisions after dedup retreat, injected fetch only", () => {
  it("non-200 ends outbox before the conversation error body is complete", async () => {
    const body = deferred<unknown>();
    const response = new Response(null, { status: 503 });
    const read = vi.spyOn(response, "json").mockReturnValue(body.promise);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
    const outboxCtl = new AbortController();
    const outbox = fetchMembersList(outboxCtl.signal, fetchFn);
    let conversationSettled = false;
    const conversation = fetchMembers(true, new AbortController().signal, fetchFn).then(
      (value) => {
        conversationSettled = true;
        return { value, error: undefined };
      },
      (error: unknown) => {
        conversationSettled = true;
        return { value: undefined, error };
      },
    );
    // W-5 retreat: each module issues its own fetch (no sharing).
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // The body promise remains unresolved until after this public result.
    await expect(outbox).resolves.toEqual({ ok: false, members: [] });
    expect(conversationSettled).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    // The outbox fetch carries the caller's own signal directly.
    expect(fetchFn.mock.calls[0]?.[1]?.signal).toBe(outboxCtl.signal);

    body.resolve({ error: "fixture_unavailable", message: "Fixture message" });
    const result = await conversation;
    expect(result.error).toBeInstanceOf(ConversationApiError);
    expect(result.error).toMatchObject({
      status: 503,
      code: "fixture_unavailable",
      message: "Fixture message",
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("outbox alone on non-200 settles without any JSON body read", async () => {
    const body = deferred<unknown>();
    const response = new Response(null, { status: 503 });
    const read = vi.spyOn(response, "json").mockReturnValue(body.promise);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
    await expect(fetchMembersList(new AbortController().signal, fetchFn)).resolves.toEqual({
      ok: false,
      members: [],
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  it("a late outbox reader sees headers while the conversation body is pending", async () => {
    const body = deferred<unknown>();
    const bodyStarted = deferred<void>();
    const response = new Response(null, { status: 503 });
    const read = vi.spyOn(response, "json").mockImplementation(() => {
      bodyStarted.resolve(undefined);
      return body.promise;
    });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
    const conversation = fetchMembers(true, undefined, fetchFn).then(
      () => ({ error: undefined }),
      (error: unknown) => ({ error }),
    );
    await bodyStarted.promise;
    const outbox = fetchMembersList(new AbortController().signal, fetchFn);

    await expect(outbox).resolves.toEqual({ ok: false, members: [] });
    // W-5 retreat: the outbox issues its own fetch instead of joining.
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(1);

    body.resolve({ error: "fixture_unavailable", message: "Late fixture message" });
    const result = await conversation;
    expect(result.error).toBeInstanceOf(ConversationApiError);
    expect(result.error).toMatchObject({
      status: 503,
      code: "fixture_unavailable",
      message: "Late fixture message",
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("all header-only readers skip the body and a later read is independent", async () => {
    const dedup = createInFlightDedup();
    const first = new Response(null, { status: 503 });
    const second = new Response(null, { status: 503 });
    const firstRead = vi.spyOn(first, "json");
    const secondRead = vi.spyOn(second, "json");
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const options = {
      fetchFn,
      dedupScope: MEMBERS_ARCHIVED_LIST_SCOPE,
      readBody: () => false,
    } as const;
    const firstPair = await Promise.all([
      dedup.fetchJsonDedupedGET("/fixture", options),
      dedup.fetchJsonDedupedGET("/fixture", options),
    ]);
    expect(firstPair).toEqual([
      expect.objectContaining({ status: 503, raw: null, parseFailed: false }),
      expect.objectContaining({ status: 503, raw: null, parseFailed: false }),
    ]);
    expect(firstRead).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await expect(dedup.fetchJsonDedupedGET("/fixture", options)).resolves.toMatchObject({
      status: 503,
      raw: null,
      parseFailed: false,
    });
    expect(secondRead).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("cancels one body reader without ending another after headers arrive", async () => {
    const dedup = createInFlightDedup();
    const body = deferred<unknown>();
    const bodyStarted = deferred<void>();
    const response = json({});
    const read = vi.spyOn(response, "json").mockImplementation(() => {
      bodyStarted.resolve(undefined);
      return body.promise;
    });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
    const options = { fetchFn, dedupScope: MEMBERS_ARCHIVED_LIST_SCOPE } as const;
    const ctl = new AbortController();
    const a = dedup.fetchJsonDedupedGET("/fixture", { ...options, signal: ctl.signal });
    const aRejected = expect(a).rejects.toMatchObject({ name: "AbortError" });
    const b = dedup.fetchJsonDedupedGET("/fixture", options);
    await bodyStarted.promise;
    ctl.abort();
    await aRejected;
    expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    body.resolve({ fixture: true });
    await expect(b).resolves.toMatchObject({ raw: { fixture: true }, parseFailed: false });
  });

  it("all body readers cancel, then late body rejection cannot evict a new entry", async () => {
    const dedup = createInFlightDedup();
    const oldBody = deferred<unknown>();
    const oldBodyStarted = deferred<void>();
    const oldResponse = json({});
    vi.spyOn(oldResponse, "json").mockImplementation(() => {
      oldBodyStarted.resolve(undefined);
      return oldBody.promise;
    });
    const freshHeaders = deferred<Response>();
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(oldResponse)
      .mockReturnValueOnce(freshHeaders.promise);
    const options = { fetchFn, dedupScope: MEMBERS_ARCHIVED_LIST_SCOPE } as const;
    const aCtl = new AbortController();
    const bCtl = new AbortController();
    const a = dedup.fetchJsonDedupedGET("/fixture", { ...options, signal: aCtl.signal });
    const b = dedup.fetchJsonDedupedGET("/fixture", { ...options, signal: bCtl.signal });
    const aRejected = expect(a).rejects.toMatchObject({ name: "AbortError" });
    const bRejected = expect(b).rejects.toMatchObject({ name: "AbortError" });
    await oldBodyStarted.promise;
    aCtl.abort();
    bCtl.abort();
    await Promise.all([aRejected, bRejected]);
    expect(fetchFn.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

    const c = dedup.fetchJsonDedupedGET("/fixture", options);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    oldBody.reject(new DOMException("late fixture body abort", "AbortError"));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const d = dedup.fetchJsonDedupedGET("/fixture", options);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
    freshHeaders.resolve(json("new"));
    expect(await Promise.all([c, d])).toEqual([
      expect.objectContaining({ raw: "new" }),
      expect.objectContaining({ raw: "new" }),
    ]);
  });
});
