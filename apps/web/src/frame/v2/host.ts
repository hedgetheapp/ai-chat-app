import { OutboxEngine } from "../../lib/outbox";
import type { createWebLockManager } from "../../lib/outbox/locks";
import type { PreviewHost, Sources } from "./preview-boundary";

export const PREVIEW_DB = "ai-chat-app:ui-v2-c1:fixture-outbox:v1";
export const target = "/__ui-v2-preview";
export const currentPath = "/__ui-v2-authority/current";
export const eventsPath = "/__ui-v2-authority/events";
export const feedBase = "/__ui-v2-fixture/";
const tag = "c1-fixture-v1";
type Verdict = { allowed: true; target: string; revision: string; validUntil: number };
function verdict(value: unknown, now: number): value is Verdict {
  if (typeof value !== "object" || !value) return false;
  const row = value as Partial<Verdict>;
  return (
    row.allowed === true &&
    row.target === target &&
    typeof row.revision === "string" &&
    row.revision.length > 0 &&
    typeof row.validUntil === "number" &&
    Number.isSafeInteger(row.validUntil) &&
    row.validUntil > now &&
    row.validUntil - now <= 16000
  );
}
const resolved = (origin: string, path: string) => new URL(path, origin).href;
async function checkedJSON(origin: string, path: string, get: typeof fetch, fixture: boolean) {
  const href = resolved(origin, path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const r = await get(href, {
      method: "GET",
      credentials: fixture ? "omit" : "same-origin",
      mode: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (
      r.status !== 200 ||
      r.redirected ||
      r.url !== href ||
      r.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json" ||
      (fixture && r.headers.get("x-ui-v2-feed") !== tag)
    )
      return null;
    return (await r.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
// The stream is a revocable lease, not a sign-in or a client-generated permission.
// An independent current decision must match the stream's actual revision.
export function createGuard(
  origin: string,
  get: typeof fetch,
  watch: (receive: (v: unknown) => void, lost: () => void) => () => void,
  now = Date.now,
) {
  const listeners = new Set<() => void>();
  let needsCheck = true;
  let live: Verdict | null = null,
    off: (() => void) | null = null;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const notify = () => {
    for (const fn of [...listeners]) fn();
  };
  const lose = () => {
    clearTimeout(expiry);
    const old = live;
    live = null;
    needsCheck = true;
    if (old) notify();
  };
  const receive = (v: unknown) => {
    if (!verdict(v, now())) {
      lose();
      return;
    }
    const changed = !live || v.revision !== live.revision;
    clearTimeout(expiry);
    live = v;
    expiry = setTimeout(lose, Math.max(0, v.validUntil - now()));
    if (changed || needsCheck) notify();
  };
  return {
    async authorize() {
      const previous = live;
      if (!previous || !verdict(previous, now())) return false;
      const value = await checkedJSON(origin, currentPath, get, false);
      const ok =
        verdict(value, now()) &&
        live !== null &&
        live.validUntil > now() &&
        value.revision === previous.revision &&
        value.revision === live.revision;
      needsCheck = !ok;
      return ok;
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      if (!off) {
        try {
          off = watch(receive, lose);
        } catch {
          lose();
        }
      }
      fn(); // register first; then re-read, never rely on a prior check
      return () => {
        listeners.delete(fn);
        if (!listeners.size) {
          off?.();
          off = null;
          lose();
        }
      };
    },
    localLoss: lose,
    wantRecheck: () => {
      needsCheck = true;
    },
  };
}
export function createProjection() {
  let good: {
    runnerLabel: string;
    vmOffline: boolean;
    vmMinutes: number | null;
    lastGood: string | null;
  } | null = null;
  const hhmm = (s: string | null) => {
    if (!s) return null;
    const date = new Date(s);
    if (!Number.isFinite(date.valueOf())) return null;
    return (
      String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0")
    );
  };
  return (status: Sources["runner"]["status"], paused: boolean) => {
    const k = status.kind;
    if (k === "online" || k === "offline" || k === "no_report") {
      good = {
        runnerLabel: status.label,
        vmOffline: k === "offline",
        vmMinutes: status.elapsedSeconds === null ? null : Math.floor(status.elapsedSeconds / 60),
        lastGood: hhmm(status.lastFetchedAt),
      };
      return { ...good, cold: false, failed: false, paused, runnerLabel: status.label };
    }
    const failed = k === "fetch_failed";
    return {
      vmOffline: good?.vmOffline ?? false,
      vmMinutes: good?.vmMinutes ?? null,
      lastGood: good?.lastGood ?? null,
      cold: !good,
      failed,
      paused,
      runnerLabel: k === "unavailable" ? status.label : (good?.runnerLabel ?? status.label),
    };
  };
}
export function makeHost(origin = window.location.origin): PreviewHost & { dispose: () => void } {
  const u = new URL(origin);
  if (
    origin !== window.location.origin ||
    !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
  )
    throw new Error("専用のループバック・オリジンが必要です");
  const fetchLocal = window.fetch.bind(window);
  const guard = createGuard(origin, fetchLocal, (receive, lost) => {
    let es: EventSource | null = null;
    const start = () => {
      es?.close();
      es = null;
      lost();
      if (document.visibilityState === "hidden" || !navigator.onLine) return;
      const channel = new EventSource(resolved(origin, eventsPath));
      es = channel;
      channel.onmessage = (e) => {
        if (channel !== es) return;
        if (e.origin !== origin) {
          lost();
          return;
        }
        try {
          receive(JSON.parse(e.data));
        } catch {
          lost();
        }
      };
      channel.onerror = () => {
        if (es === channel) lost();
      };
    };
    const invalidate = () => {
      const old = es;
      es = null;
      old?.close();
      lost();
    };
    // A hidden/suspended page may miss an invalidation. Close before bfcache.
    const pagehide = () => invalidate();
    window.addEventListener("pagehide", pagehide);
    document.addEventListener("visibilitychange", start);
    window.addEventListener("online", start);
    window.addEventListener("offline", invalidate);
    start();
    return () => {
      invalidate();
      window.removeEventListener("pagehide", pagehide);
      document.removeEventListener("visibilitychange", start);
      window.removeEventListener("online", start);
      window.removeEventListener("offline", invalidate);
    };
  });
  let project = createProjection();
  const allowedPaths: Record<string, string> = {
    "/api/v1/runner/status": "runner",
    "/api/v1/providers": "providers",
  };
  const fetchFixture: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : null;
    const url = new URL(req?.url ?? String(input), origin),
      method = init?.method ?? req?.method ?? "GET";
    const name = Object.hasOwn(allowedPaths, url.pathname) ? allowedPaths[url.pathname] : null;
    if (!name || url.origin !== origin || url.search || url.hash || method.toUpperCase() !== "GET")
      throw new Error("合成フィードの対象外");
    const path = resolved(origin, feedBase + name);
    const r = await fetchLocal(path, {
      method: "GET",
      mode: "same-origin",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: init?.signal ?? req?.signal ?? null,
      headers: { Accept: "application/json" },
    });
    if (r.url !== path || r.redirected || r.headers.get("x-ui-v2-feed") !== tag)
      throw new Error("合成フィードを確認できません");
    return r;
  };
  const engine = new OutboxEngine(fixtureEngineOptions());
  return {
    authorize: guard.authorize,
    subscribe: (fn) =>
      guard.subscribe(() => {
        project = createProjection();
        fn();
      }),
    fixtureEngine: engine,
    fetchFixture,
    async assertFixtureBackend() {
      const m = await checkedJSON(origin, feedBase + "manifest", fetchLocal, true);
      const ok = !!m && typeof m === "object" && (m as { id?: unknown }).id === tag;
      if (!ok) guard.wantRecheck();
      return ok;
    },
    project: (s) => project(s.runner.status, s.outbox.meta?.auth_paused === true),
    retry: (s) => {
      void Promise.allSettled([s.runner.refetch(), s.providers.refetch()]);
    },
    dispose: () => {
      guard.localLoss();
      engine.stop();
    },
  };
}

export function fixtureEngineOptions(): ConstructorParameters<typeof OutboxEngine>[0] {
  // The engine documents unavailable locks as read-only. Neither acquisition nor network delivery is allowed.
  const readOnlyLocks = new Proxy(Object.create(null) as ReturnType<typeof createWebLockManager>, {
    get(_target, key) {
      if (key === "isAvailable") return false;
      return () => {
        throw new Error("fixture: no send lock");
      };
    },
  });
  return {
    dbName: PREVIEW_DB,
    lockName: PREVIEW_DB + ":lock",
    lockManager: readOnlyLocks,
    channelName: PREVIEW_DB + ":channel",
    broadcastChannel: null,
    requestPersistentStorage: async () => false,
    transport: {
      sendMessage: async () => {
        throw new Error("fixture: never send");
      },
    },
  };
}
