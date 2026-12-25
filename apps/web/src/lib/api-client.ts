export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type HttpKind =
  | "ok"
  | "auth_required"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "client_error"
  | "server_error"
  | "unknown";

export function classifyHttpStatus(status: number): HttpKind {
  if (!Number.isInteger(status)) return "unknown";
  if (status >= 200 && status <= 299) return "ok";
  switch (status) {
    case 401:
      return "auth_required";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 429:
      return "rate_limited";
  }
  if (status >= 400 && status <= 499) return "client_error";
  if (status >= 500 && status <= 599) return "server_error";
  return "unknown";
}

// Internal HTTP classification. Existing public adapters retain their own error contracts.
export class ApiHttpError extends Error {
  readonly kind: HttpKind;

  constructor(
    readonly status: number,
    readonly raw?: unknown,
  ) {
    super(`HTTP ${status}`);
    this.name = "ApiHttpError";
    this.kind = classifyHttpStatus(status);
  }
}

interface ResponseInfo {
  readonly status: number;
  readonly ok: boolean;
  readonly redirected: boolean;
}

export interface FetchJsonResult extends ResponseInfo {
  readonly raw: unknown;
  readonly parseFailed: boolean;
  // Preserve native parse exceptions for legacy callers that rethrow them.
  readonly parseError?: unknown;
}

interface FetchJsonOptions {
  readonly method?: string;
  readonly cache?: RequestCache;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
  readonly body?: unknown;
  // The old tasks transport explicitly supplied null for a bodyless request.
  readonly emptyBody?: null;
  // Non-sharing adapters can retain the old status-before-body behavior.
  readonly readBody?: (response: ResponseInfo) => boolean;
  readonly captureBodyFailure?: boolean;
}

// A body stream failure is not a JSON syntax failure. The optional context
// lets legacy adapters preserve their HTTP-error mapping and unwrap the cause.
export class ApiBodyReadError extends Error {
  constructor(
    readonly response: ResponseInfo,
    readonly original: unknown,
  ) {
    super("HTTP response body read failed");
    this.name = original instanceof Error ? original.name : "ApiBodyReadError";
  }
}

export async function fetchJson(
  url: string,
  options: FetchJsonOptions = {},
): Promise<FetchJsonResult> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const hasBody = options.body !== undefined;
  const response = await fetchFn(url, {
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
    },
    ...(options.method !== undefined ? { method: options.method } : {}),
    ...(options.cache !== undefined ? { cache: options.cache } : {}),
    ...(hasBody
      ? { body: JSON.stringify(options.body) }
      : options.emptyBody === null
        ? { body: null }
        : {}),
    signal: options.signal,
  });

  const info: ResponseInfo = {
    status: response.status,
    ok: response.ok,
    redirected: response.redirected,
  };
  if (options.readBody && !options.readBody(info)) {
    // The adapter has already decided by status, so no parse was attempted.
    return { ...info, raw: null, parseFailed: false };
  }
  try {
    const raw: unknown = await response.json();
    return { ...info, raw, parseFailed: false };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { ...info, raw: null, parseFailed: true, parseError: error };
    }
    if (options.captureBodyFailure) throw new ApiBodyReadError(info, error);
    throw error;
  }
}

export const PROVIDERS_LIST_SCOPE = "providers:list";
export const MEMBERS_ARCHIVED_LIST_SCOPE = "members:archived-list";
type DedupScope = typeof PROVIDERS_LIST_SCOPE | typeof MEMBERS_ARCHIVED_LIST_SCOPE;

interface DedupOptions {
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
  readonly dedupScope: DedupScope;
  readonly readBody?: (response: ResponseInfo) => boolean;
}

interface SharedHeaders {
  readonly response: Response;
  readonly info: ResponseInfo;
}

interface Entry {
  readonly controller: AbortController;
  headers: Promise<SharedHeaders>;
  body?: Promise<FetchJsonResult>;
  readers: number;
  settled: boolean;
}

// Keep the same GET transport as fetchJson, but separate header arrival from
// reading the body so each shared reader can make its own status decision.
async function fetchSharedHeaders(
  url: string,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<SharedHeaders> {
  const response = await fetchFn(url, {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal,
  });
  return {
    response,
    info: {
      status: response.status,
      ok: response.ok,
      redirected: response.redirected,
    },
  };
}

async function readSharedBody({ response, info }: SharedHeaders): Promise<FetchJsonResult> {
  try {
    const raw: unknown = await response.json();
    return { ...info, raw, parseFailed: false };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { ...info, raw: null, parseFailed: true, parseError: error };
    }
    throw new ApiBodyReadError(info, error);
  }
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

// The factory is separately testable. The application singleton below accepts
// only the exact approved GET endpoints; it never stores credentials or logs.
export function createInFlightDedup() {
  const entriesByFetch = new WeakMap<typeof fetch, Map<string, Entry>>();
  const generations: Record<DedupScope, number> = {
    [PROVIDERS_LIST_SCOPE]: 0,
    [MEMBERS_ARCHIVED_LIST_SCOPE]: 0,
  };

  function bumpDedupGeneration(scope: DedupScope): void {
    generations[scope] += 1;
  }

  function fetchJsonDedupedGET(url: string, options: DedupOptions): Promise<FetchJsonResult> {
    const { signal, dedupScope } = options;
    if (signal?.aborted) return Promise.reject(abortError());
    const fetchFn = options.fetchFn ?? globalThis.fetch;
    let entries = entriesByFetch.get(fetchFn);
    if (!entries) {
      entries = new Map<string, Entry>();
      entriesByFetch.set(fetchFn, entries);
    }
    const key = JSON.stringify([url, dedupScope, generations[dedupScope]]);
    let entry = entries.get(key);

    if (!entry) {
      const controller = new AbortController();
      const pending = fetchSharedHeaders(url, fetchFn, controller.signal);
      const created: Entry = {
        controller,
        headers: pending,
        readers: 0,
        settled: false,
      };
      const owner = entries;
      created.headers = pending.catch((error: unknown) => {
        created.settled = true;
        // A late failure must not remove a replacement entry.
        if (owner.get(key) === created) owner.delete(key);
        throw error;
      });
      owner.set(key, created);
      entry = created;
    }

    const joined = entry;
    const owner = entries;
    joined.readers += 1;
    return new Promise<FetchJsonResult>((resolve, reject) => {
      let done = false;
      const finish = (): boolean => {
        if (done) return false;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        joined.readers -= 1;
        if (!joined.settled && joined.readers === 0) {
          // No reader remains. This includes readers ending at headers
          // without needing the body. Do not admit a later reader to it.
          joined.settled = true;
          if (owner.get(key) === joined) owner.delete(key);
          joined.controller.abort();
        }
        return true;
      };
      const onAbort = () => {
        if (finish()) reject(abortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      // Every reader observes header failures even if it has already cancelled.
      void joined.headers.then(
        (headers) => {
          if (done) return;
          let needsBody: boolean;
          try {
            needsBody = options.readBody?.(headers.info) ?? true;
          } catch (error) {
            if (finish()) reject(error);
            return;
          }
          // A reader may have cancelled while deciding whether to read.
          if (done) return;
          if (!needsBody) {
            if (finish()) resolve({ ...headers.info, raw: null, parseFailed: false });
            return;
          }

          // Only a live reader that needs the body can start the shared read.
          // Other live body readers reuse it; header-only readers never wait.
          let body = joined.body;
          if (!body) {
            body = readSharedBody(headers).finally(() => {
              joined.settled = true;
              if (owner.get(key) === joined) owner.delete(key);
            });
            joined.body = body;
          }
          // Observe late body rejection even when this reader has cancelled.
          void body.then(
            (result) => {
              if (finish()) resolve(result);
            },
            (error: unknown) => {
              if (finish()) reject(error);
            },
          );
        },
        (error: unknown) => {
          if (finish()) reject(error);
        },
      );
      if (signal?.aborted) onAbort();
    });
  }

  return { fetchJsonDedupedGET, bumpDedupGeneration };
}

const shared = createInFlightDedup();

export function fetchJsonDedupedGET(url: string, options: DedupOptions): Promise<FetchJsonResult> {
  if (options.signal?.aborted) return Promise.reject(abortError());
  const allowed =
    (options.dedupScope === PROVIDERS_LIST_SCOPE && url === "/api/v1/providers") ||
    (options.dedupScope === MEMBERS_ARCHIVED_LIST_SCOPE &&
      url === "/api/v1/members?include_archived=1");
  if (!allowed) {
    // Unknown URL/query pairs are not allowed to enter the shared table.
    return fetchJson(url, {
      method: "GET",
      signal: options.signal,
      fetchFn: options.fetchFn,
      captureBodyFailure: true,
      readBody: options.readBody,
    });
  }
  return shared.fetchJsonDedupedGET(url, options);
}

export const bumpDedupGeneration = shared.bumpDedupGeneration;
