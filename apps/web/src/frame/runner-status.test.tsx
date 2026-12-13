import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateRunnerStatus,
  pickLatestRunner,
  type RunnerFetchState,
  useRunnerStatus,
} from "./runner-status";
import { RunnerStatusIndicator } from "./runner-status-indicator";

function RunnerHookHarness({ fetchFn }: { readonly fetchFn: typeof fetch }) {
  const { status, refetch } = useRunnerStatus({ fetchFn });
  return <RunnerStatusIndicator status={status} onRetry={() => void refetch()} />;
}

describe("runner-status classification and boundary re-evaluation", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  it("picks the runner with the latest last_heartbeat_at", () => {
    const picked = pickLatestRunner([
      {
        runner_id: "r-old",
        host_label: "old-host",
        last_heartbeat_at: "2026-12-13T10:00:00.000Z",
        age_sec: 120,
        status: "online",
      },
      {
        runner_id: "r-new",
        host_label: "new-host",
        last_heartbeat_at: "2026-12-13T10:01:30.000Z",
        age_sec: 30,
        status: "online",
      },
    ]);
    expect(picked?.runner_id).toBe("r-new");
  });

  it("classifies 150s boundary: <150s is online, >=150s is offline", () => {
    const heartbeat = "2026-12-13T10:00:00.000Z";
    const baseMs = Date.parse(heartbeat);
    const state: RunnerFetchState = {
      phase: "ok",
      onlineWindowSec: 150,
      representativeRunner: {
        runner_id: "r-1",
        host_label: "vm-1",
        last_heartbeat_at: heartbeat,
        age_sec: 149,
        status: "online",
      },
      lastFetchedAt: "2026-12-13T10:02:29.000Z",
      lastConfirmedHeartbeatAt: heartbeat,
      lastConfirmedHostLabel: "vm-1",
    };

    const online = evaluateRunnerStatus(state, baseMs + 149_999);
    expect(online.kind).toBe("online");
    expect(online.label).toBe("オンライン");
    expect(online.presenceStatus).toBe("connected");
    expect(online.nextBoundaryMs).toBe(baseMs + 150_000);

    const offlineAtBoundary = evaluateRunnerStatus(state, baseMs + 150_000);
    expect(offlineAtBoundary.kind).toBe("offline");
    expect(offlineAtBoundary.label).toBe("オフライン");
    expect(offlineAtBoundary.presenceStatus).toBe("stale");
    expect(offlineAtBoundary.nextBoundaryMs).toBeNull();
  });

  it("classifies no_report, unavailable, and fetch_failed with preserved history", () => {
    const nowMs = Date.parse("2026-12-13T10:05:00.000Z");

    const noReport = evaluateRunnerStatus(
      {
        phase: "ok",
        onlineWindowSec: 150,
        representativeRunner: null,
        lastFetchedAt: "2026-12-13T10:05:00.000Z",
        lastConfirmedHeartbeatAt: null,
        lastConfirmedHostLabel: null,
      },
      nowMs,
    );
    expect(noReport.kind).toBe("no_report");
    expect(noReport.label).toBe("報告未受信");
    expect(noReport.presenceStatus).toBe("stale");

    const unavailable = evaluateRunnerStatus(
      {
        phase: "unavailable",
        onlineWindowSec: 150,
        representativeRunner: null,
        lastFetchedAt: null,
        lastConfirmedHeartbeatAt: null,
        lastConfirmedHostLabel: null,
      },
      nowMs,
    );
    expect(unavailable.kind).toBe("unavailable");
    expect(unavailable.label).toBe("取得不可");
    expect(unavailable.presenceStatus).toBe("unavailable");

    const fetchFailed = evaluateRunnerStatus(
      {
        phase: "fetch_failed",
        onlineWindowSec: 150,
        representativeRunner: null,
        lastFetchedAt: "2026-12-13T10:03:00.000Z",
        lastConfirmedHeartbeatAt: "2026-12-13T10:02:00.000Z",
        lastConfirmedHostLabel: "vm-1",
      },
      nowMs,
    );
    expect(fetchFailed.kind).toBe("fetch_failed");
    expect(fetchFailed.label).toBe("接続状態を取得できません");
    expect(fetchFailed.isError).toBe(true);
    expect(fetchFailed.lastFetchedAt).toBe("2026-12-13T10:03:00.000Z");
    expect(fetchFailed.lastHeartbeatAt).toBe("2026-12-13T10:02:00.000Z");
  });

  it("transitions from online to offline at the 150s boundary without waiting for the 30s poll", async () => {
    vi.useFakeTimers();
    const initialNow = Date.parse("2026-12-13T10:02:25.000Z");
    vi.setSystemTime(initialNow);

    // last_heartbeat_at is 145 seconds ago → boundary is in 5 seconds (before 30s poll)
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          judged_at: new Date(initialNow).toISOString(),
          online_window_sec: 150,
          runners: [
            {
              runner_id: "runner-1",
              host_label: "home-vm",
              last_heartbeat_at: "2026-12-13T10:00:00.000Z",
              age_sec: 145,
              status: "online",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    render(<RunnerHookHarness fetchFn={fetchMock} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("オンライン");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance 5 seconds to hit the 150s boundary (still well before the 30s poll)
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });

    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("オフライン");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops polling when tab is hidden and immediately refetches on visibility return", async () => {
    vi.useFakeTimers();
    const initialNow = Date.parse("2026-12-13T10:00:10.000Z");
    vi.setSystemTime(initialNow);

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            judged_at: new Date(Date.now()).toISOString(),
            online_window_sec: 150,
            runners: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    render(<RunnerHookHarness fetchFn={fetchMock} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Hide document: polling must pause
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    fireEvent(document, new Event("visibilitychange"));

    await act(async () => {
      vi.advanceTimersByTime(90_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Return to visible: immediately refetch
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("opens detail popover with absolute timestamps and closes on Escape", async () => {
    const status = evaluateRunnerStatus(
      {
        phase: "ok",
        onlineWindowSec: 150,
        representativeRunner: {
          runner_id: "runner-1",
          host_label: "home-vm",
          last_heartbeat_at: "2026-12-13T10:00:00.000Z",
          age_sec: 10,
          status: "online",
        },
        lastFetchedAt: "2026-12-13T10:00:10.000Z",
        lastConfirmedHeartbeatAt: "2026-12-13T10:00:00.000Z",
        lastConfirmedHostLabel: "home-vm",
      },
      Date.parse("2026-12-13T10:00:10.000Z"),
    );

    render(<RunnerStatusIndicator status={status} />);

    fireEvent.click(screen.getByTestId("runner-status-trigger"));
    const dialog = screen.getByTestId("runner-status-detail");
    expect(dialog).toHaveTextContent("稼働情報の詳細");
    expect(dialog).toHaveTextContent("home-vm");
    expect(dialog.querySelectorAll("time").length).toBe(2);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("runner-status-detail")).not.toBeInTheDocument();
  });
});
