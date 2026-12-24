import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OUTBOX_DB_NAME } from "../../lib/outbox/types";
import {
  type EvaluatedRunnerStatus,
  evaluateRunnerStatus,
  INITIAL_RUNNER_FETCH_STATE,
} from "../runner-status";
import {
  createGuard,
  createProjection,
  currentPath,
  fixtureEngineOptions,
  PREVIEW_DB,
  target,
} from "./host";
import { PreviewBoundary, type PreviewHost } from "./preview-boundary";

vi.mock("./preview-frame", () => ({ PreviewFrame: () => <section>検証済みC1</section> }));
vi.mock("../outbox-context", () => ({
  OutboxProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useOutboxPendingCount: () => ({ status: "loading" }),
  useOutboxSnapshot: () => ({ meta: null }),
}));
vi.mock("../online-status", () => ({ useOnlineStatus: () => true }));
vi.mock("../providers-status", () => ({
  useProvidersStatus: () => ({ hasZeroEnabledProviders: false, refetch: async () => {} }),
}));
vi.mock("../runner-status", async (importOriginal) => {
  const original = await importOriginal<typeof import("../runner-status")>();
  return {
    ...original,
    useRunnerStatus: () => ({
      status: original.evaluateRunnerStatus(original.INITIAL_RUNNER_FETCH_STATE, 0),
      refetch: async () => {},
    }),
  };
});
afterEach(cleanup);
const origin = "http://127.0.0.1:5187",
  now = 100000;
const yes = { allowed: true, target, revision: "fixture-test-revision", validUntil: now + 14000 };
function response(value: unknown, code = 200) {
  const r = new Response(JSON.stringify(value), {
    status: code,
    headers: { "Content-Type": "application/json" },
  });
  Object.defineProperty(r, "url", { value: origin + currentPath });
  return r;
}
function guard(get: typeof fetch) {
  let feed: (v: unknown) => void = () => {
    throw new Error("not subscribed");
  };
  let down: () => void = () => {};
  const g = createGuard(
    origin,
    get,
    (fn, lost) => {
      feed = fn;
      down = lost;
      return () => {};
    },
    () => now,
  );
  return { g, data: (v: unknown) => feed(v), down: () => down() };
}
describe("C1 decision and freshness", () => {
  it("requires both a present watch revision and an independent matching current reply", async () => {
    const get = vi.fn<typeof fetch>().mockResolvedValueOnce(response(yes));
    const w = guard(get),
      cb = vi.fn(),
      off = w.g.subscribe(cb);
    try {
      expect(cb).toHaveBeenCalled();
      expect(await w.g.authorize()).toBe(false);
      expect(get).not.toHaveBeenCalled();
      w.data(yes);
      expect(await w.g.authorize()).toBe(true);
      get.mockResolvedValueOnce(response({ ...yes, target: "/other" }));
      expect(await w.g.authorize()).toBe(false);
      get.mockResolvedValueOnce(response({ ...yes, revision: "earlier" }));
      expect(await w.g.authorize()).toBe(false);
      get.mockResolvedValueOnce(response({}, 403));
      expect(await w.g.authorize()).toBe(false);
      get.mockRejectedValueOnce(new Error("unreachable"));
      expect(await w.g.authorize()).toBe(false);
      w.down();
      expect(await w.g.authorize()).toBe(false);
    } finally {
      off();
    }
  });
  it("closes the mounted boundary after a real guard invalidation in the synthetic harness", async () => {
    const w = guard(async () => response(yes));
    const host: PreviewHost = {
      authorize: w.g.authorize,
      subscribe: w.g.subscribe,
      fetchFixture: async () => response({}),
      assertFixtureBackend: async () => true,
      fixtureEngine: {} as PreviewHost["fixtureEngine"],
      project: () => ({
        vmOffline: false,
        vmMinutes: null,
        lastGood: null,
        failed: false,
        cold: true,
        paused: false,
      }),
      retry: () => {},
    };
    render(<PreviewBoundary host={host} />);
    expect(screen.queryByText("検証済みC1")).toBeNull();
    await act(async () => {
      w.data(yes);
    });
    await waitFor(() => expect(screen.getByText("検証済みC1")).toBeTruthy());
    await act(async () => {
      w.data({ allowed: false });
    });
    await waitFor(() => expect(screen.queryByText("検証済みC1")).toBeNull());
    expect(screen.getByText(/アクセス権と隔離環境を確認できません/)).toBeTruthy();
  });
});
describe("runner result mapping and isolated storage", () => {
  it("does not turn lack of a successful fetch into zero or into online", () => {
    const p = createProjection(),
      initial = evaluateRunnerStatus(INITIAL_RUNNER_FETCH_STATE, 0);
    const rejected: EvaluatedRunnerStatus = { ...initial, kind: "fetch_failed" };
    expect(p(rejected, false)).toMatchObject({ cold: true, failed: true, lastGood: null });
    const good: EvaluatedRunnerStatus = {
      ...initial,
      kind: "offline",
      label: "オフライン",
      elapsedSeconds: 184,
      lastFetchedAt: "2026-01-02T05:17:00Z",
    };
    const was = p(good, false);
    expect(was).toMatchObject({ vmOffline: true, vmMinutes: 3, cold: false, failed: false });
    expect(p(rejected, true)).toMatchObject({
      vmOffline: true,
      vmMinutes: 3,
      lastGood: was.lastGood,
      failed: true,
      cold: false,
      paused: true,
    });
    expect(p({ ...initial, kind: "no_report", label: "報告未受信" }, false)).toMatchObject({
      runnerLabel: "報告未受信",
      vmOffline: false,
    });
  });
  it("uses a dedicated database, no shared channel and no send lock", () => {
    const opt = fixtureEngineOptions();
    expect(opt.dbName).toBe(PREVIEW_DB);
    expect(opt.dbName).not.toBe(OUTBOX_DB_NAME);
    expect(opt.broadcastChannel).toBeNull();
    expect(opt.lockManager?.isAvailable).toBe(false);
  });
});
