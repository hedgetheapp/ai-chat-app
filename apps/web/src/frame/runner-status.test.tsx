import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateRunnerStatus,
  parseRunnerStatusResponse,
  pickLatestRunner,
  type RunnerFetchState,
  useRunnerStatus,
} from "./runner-status";
import { RunnerStatusIndicator } from "./runner-status-indicator";

function RunnerHookHarness({ fetchFn }: { readonly fetchFn: typeof fetch }) {
  const { status, refetch } = useRunnerStatus({ fetchFn });
  return <RunnerStatusIndicator status={status} onRetry={() => void refetch()} />;
}

function onlinePopoverStatus() {
  return evaluateRunnerStatus(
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
      lastJudgedAt: "2026-12-13T10:00:10.000Z",
      lastFetchedAtMs: Date.parse("2026-12-13T10:00:10.000Z"),
      lastConfirmedHeartbeatAt: "2026-12-13T10:00:00.000Z",
      lastConfirmedHostLabel: "home-vm",
      reportDeadline: null,
    },
    Date.parse("2026-12-13T10:00:10.000Z"),
  );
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
      lastJudgedAt: "2026-12-13T10:02:29.000Z",
      lastFetchedAtMs: baseMs + 149_000,
      lastConfirmedHeartbeatAt: heartbeat,
      lastConfirmedHostLabel: "vm-1",
      reportDeadline: null,
    };

    const online = evaluateRunnerStatus(state, baseMs + 149_999);
    expect(online.kind).toBe("online");
    expect(online.label).toBe("オンライン");
    expect(online.presenceStatus).toBe("connected");
    expect(online.description).toContain("150 秒未満");
    expect(online.nextBoundaryMs).toBe(baseMs + 150_000);

    const offlineAtBoundary = evaluateRunnerStatus(state, baseMs + 150_000);
    expect(offlineAtBoundary.kind).toBe("offline");
    expect(offlineAtBoundary.label).toBe("オフライン");
    expect(offlineAtBoundary.presenceStatus).toBe("stale");
    expect(offlineAtBoundary.description).toContain("150 秒以上");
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
        lastJudgedAt: null,
        lastFetchedAtMs: null,
        lastConfirmedHeartbeatAt: null,
        lastConfirmedHostLabel: null,
        reportDeadline: null,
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
        lastJudgedAt: null,
        lastFetchedAtMs: null,
        lastConfirmedHeartbeatAt: null,
        lastConfirmedHostLabel: null,
        reportDeadline: null,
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
        lastJudgedAt: null,
        lastFetchedAtMs: null,
        lastConfirmedHeartbeatAt: "2026-12-13T10:02:00.000Z",
        lastConfirmedHostLabel: "vm-1",
        reportDeadline: null,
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

  it("opens detail popover with absolute timestamps and closes on trigger Escape", () => {
    render(<RunnerStatusIndicator status={onlinePopoverStatus()} />);

    const trigger = screen.getByTestId("runner-status-trigger");
    trigger.focus();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const dialog = screen.getByTestId("runner-status-detail");
    expect(dialog).toHaveTextContent("稼働情報の詳細");
    expect(dialog).toHaveTextContent("home-vm");
    expect(dialog.querySelectorAll("time").length).toBe(3);

    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByTestId("runner-status-detail")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    expect(screen.getByTestId("runner-status-detail")).toBeInTheDocument();
    fireEvent.click(trigger);
    expect(screen.queryByTestId("runner-status-detail")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("returns focus to the trigger on the close button and on Escape inside the detail", () => {
    const retry = vi.fn();
    render(<RunnerStatusIndicator status={onlinePopoverStatus()} onRetry={retry} />);

    const trigger = screen.getByTestId("runner-status-trigger");
    trigger.focus();
    fireEvent.click(trigger);
    const close = screen.getByRole("button", { name: "閉じる" });
    act(() => close.focus());
    expect(close).toHaveFocus();
    expect(screen.getByTestId("runner-status-detail")).toBeInTheDocument();
    fireEvent.click(close);
    expect(screen.queryByTestId("runner-status-detail")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    const retryButton = screen.getByRole("button", { name: "再取得" });
    act(() => retryButton.focus());
    fireEvent.click(retryButton);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("runner-status-detail")).toBeInTheDocument();
    const bubbledEscape = vi.fn();
    document.addEventListener("keydown", bubbledEscape);
    try {
      fireEvent.keyDown(retryButton, { key: "Escape" });
      expect(screen.queryByTestId("runner-status-detail")).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
      expect(bubbledEscape).not.toHaveBeenCalled();
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", bubbledEscape);
    }
  });

  it("closes on Tab and Shift+Tab leaving the detail without taking focus back", () => {
    render(
      <>
        <button type="button">前の操作</button>
        <RunnerStatusIndicator status={onlinePopoverStatus()} onRetry={() => undefined} />
        <button type="button">送信箱</button>
      </>,
    );

    const trigger = screen.getByTestId("runner-status-trigger");
    const before = screen.getByRole("button", { name: "前の操作" });
    const after = screen.getByRole("button", { name: "送信箱" });
    trigger.focus();
    fireEvent.click(trigger);
    const close = screen.getByRole("button", { name: "閉じる" });
    const retry = screen.getByRole("button", { name: "再取得" });

    // jsdom は Tab の既定移動をしないので、移動先の実DOMフォーカスを明示する。
    expect(fireEvent.keyDown(trigger, { key: "Tab" })).toBe(true);
    act(() => close.focus());
    expect(screen.getByTestId("runner-status-detail")).toBeInTheDocument();
    expect(fireEvent.keyDown(close, { key: "Tab" })).toBe(true);
    act(() => retry.focus());
    expect(screen.getByTestId("runner-status-detail")).toBeInTheDocument();
    expect(fireEvent.keyDown(retry, { key: "Tab" })).toBe(true);
    act(() => after.focus());
    expect(screen.queryByTestId("runner-status-detail")).not.toBeInTheDocument();
    expect(after).toHaveFocus();
    fireEvent.keyDown(after, { key: "Escape" });
    expect(after).toHaveFocus();

    act(() => trigger.focus());
    fireEvent.click(trigger);
    expect(fireEvent.keyDown(trigger, { key: "Tab", shiftKey: true })).toBe(true);
    act(() => before.focus());
    expect(screen.queryByTestId("runner-status-detail")).not.toBeInTheDocument();
    expect(before).toHaveFocus();
  });

  it("distinguishes a null focus destination after Tab from a blur with no known destination", () => {
    render(<RunnerStatusIndicator status={onlinePopoverStatus()} onRetry={() => undefined} />);

    const trigger = screen.getByTestId("runner-status-trigger");
    trigger.focus();
    fireEvent.click(trigger);
    const retry = screen.getByRole("button", { name: "再取得" });
    act(() => retry.focus());
    fireEvent.blur(retry, { relatedTarget: null });
    expect(screen.getByTestId("runner-status-detail")).toBeInTheDocument();

    expect(fireEvent.keyDown(retry, { key: "Tab" })).toBe(true);
    act(() => retry.blur());
    expect(screen.queryByTestId("runner-status-detail")).not.toBeInTheDocument();
    expect(trigger).not.toHaveFocus();
  });

  it("does not consume Escape from another dialog or restore focus behind it", () => {
    const frontEscape = vi.fn();
    render(
      <>
        <RunnerStatusIndicator status={onlinePopoverStatus()} />
        <div role="dialog" aria-modal="true" aria-label="前面ダイアログ">
          <button
            type="button"
            onKeyDown={(event) => {
              if (event.key === "Escape") frontEscape();
            }}
          >
            前面の閉じる
          </button>
        </div>
      </>,
    );

    const trigger = screen.getByTestId("runner-status-trigger");
    const front = screen.getByRole("button", { name: "前面の閉じる" });
    trigger.focus();
    fireEvent.click(trigger);

    // 外側が受けた Escape には、稼働詳細がまだ開いていても反応しない。
    fireEvent.keyDown(front, { key: "Escape" });
    expect(frontEscape).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("runner-status-detail")).toBeInTheDocument();

    // 実際に前面へ移動した場合は focusout で閉じる。Escape が閉じたわけではない。
    act(() => front.focus());
    expect(screen.queryByTestId("runner-status-detail")).not.toBeInTheDocument();
    fireEvent.keyDown(front, { key: "Escape" });
    expect(frontEscape).toHaveBeenCalledTimes(2);
    expect(front).toHaveFocus();
  });

  it("I-1: arms 150s boundary and relative tick timers after hidden-tab response resolves and tab returns visible", async () => {
    vi.useFakeTimers();
    const heartbeatMs = Date.parse("2026-12-13T10:00:00.000Z");
    const heartbeatIso = new Date(heartbeatMs).toISOString();
    vi.setSystemTime(heartbeatMs);

    let resolveFirstFetch!: (res: Response) => void;
    let callCount = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      const now = Date.now();
      return Promise.resolve(
        new Response(
          JSON.stringify({
            judged_at: new Date(now).toISOString(),
            online_window_sec: 150,
            runners: [
              {
                runner_id: "runner-1",
                host_label: "home-vm",
                last_heartbeat_at: heartbeatIso,
                age_sec: Math.floor((now - heartbeatMs) / 1000),
                status: "online",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });

    render(<RunnerHookHarness fetchFn={fetchMock} />);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Hide tab while initial fetch is still in flight
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    fireEvent(document, new Event("visibilitychange"));

    // Resolve initial response while hidden (heartbeat == response time, age 0)
    await act(async () => {
      resolveFirstFetch(
        new Response(
          JSON.stringify({
            judged_at: heartbeatIso,
            online_window_sec: 150,
            runners: [
              {
                runner_id: "runner-1",
                host_label: "home-vm",
                last_heartbeat_at: heartbeatIso,
                age_sec: 0,
                status: "online",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Advance to 145s after heartbeat, then return to visible
    await act(async () => {
      vi.advanceTimersByTime(145_000);
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("オンライン");

    // At 149,999ms from heartbeat: still online, no extra fetch
    await act(async () => {
      vi.advanceTimersByTime(4_999);
    });
    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("オンライン");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // At 150,000ms from heartbeat: switches to offline via timer without extra fetch
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("オフライン");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId("runner-status-trigger"));
    const detail = screen.getByTestId("runner-status-detail");
    const elapsedDatetime = () =>
      [...detail.querySelectorAll("time")]
        .map((t) => t.getAttribute("datetime"))
        .find((d) => d?.startsWith("PT"));
    const timeBeforeTick = elapsedDatetime();
    expect(timeBeforeTick).toBe("PT2M30S");

    // Relative elapsed timer continues ticking (15s later -> 165s, still before 30s poll)
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    const timeAfterTick = elapsedDatetime();
    expect(timeAfterTick).toBe("PT2M45S");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("Q-1: evaluates elapsed time without device-server clock offset", () => {
    const heartbeat = "2026-12-13T10:00:00.000Z";

    // Device clock is 10s slower than server: server age is 155s (offline),
    // but naive (deviceNow - heartbeat) would be 145s (wrongly online).
    const slowDeviceFetchMs = Date.parse("2026-12-13T10:02:25.000Z");
    const slowState = {
      phase: "ok" as const,
      onlineWindowSec: 150,
      representativeRunner: {
        runner_id: "r-1",
        host_label: "vm-1",
        last_heartbeat_at: heartbeat,
        age_sec: 155,
        status: "offline",
      },
      lastFetchedAt: new Date(slowDeviceFetchMs).toISOString(),
      lastJudgedAt: "2026-12-13T10:02:35.000Z",
      lastFetchedAtMs: slowDeviceFetchMs,
      lastConfirmedHeartbeatAt: heartbeat,
      lastConfirmedHostLabel: "vm-1",
    } as RunnerFetchState;

    const slowEvaluated = evaluateRunnerStatus(slowState, slowDeviceFetchMs);
    expect(slowEvaluated.kind).toBe("offline");
    expect(slowEvaluated.elapsedSeconds).toBe(155);

    // Device clock is 10s faster than server: server age is 145s (online),
    // but naive (deviceNow - heartbeat) would be 155s (wrongly offline).
    const fastDeviceFetchMs = Date.parse("2026-12-13T10:02:35.000Z");
    const fastState = {
      phase: "ok" as const,
      onlineWindowSec: 150,
      representativeRunner: {
        runner_id: "r-1",
        host_label: "vm-1",
        last_heartbeat_at: heartbeat,
        age_sec: 145,
        status: "online",
      },
      lastFetchedAt: new Date(fastDeviceFetchMs).toISOString(),
      lastJudgedAt: "2026-12-13T10:02:25.000Z",
      lastFetchedAtMs: fastDeviceFetchMs,
      lastConfirmedHeartbeatAt: heartbeat,
      lastConfirmedHostLabel: "vm-1",
    } as RunnerFetchState;

    const fastEvaluated = evaluateRunnerStatus(fastState, fastDeviceFetchMs);
    expect(fastEvaluated.kind).toBe("online");
    expect(fastEvaluated.elapsedSeconds).toBe(145);
    expect(fastEvaluated.nextBoundaryMs).toBe(fastDeviceFetchMs + 5_000);
  });

  it("I-2: treats body read TypeError as fetch_failed preserving history, and SyntaxError as unavailable", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-12-13T10:00:10.000Z");
    vi.setSystemTime(t0);

    let call = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({
            judged_at: "2026-12-13T10:00:10.000Z",
            online_window_sec: 150,
            runners: [
              {
                runner_id: "r-1",
                host_label: "home-vm",
                last_heartbeat_at: "2026-12-13T10:00:00.000Z",
                age_sec: 10,
                status: "online",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (call === 2) {
        return {
          ok: true,
          status: 200,
          json: () => Promise.reject(new TypeError("network stream interrupted")),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError("Unexpected token")),
      } as unknown as Response;
    });

    render(<RunnerHookHarness fetchFn={fetchMock} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("オンライン");

    // Trigger 2nd fetch (TypeError during body read) -> fetch_failed with preserved history
    fireEvent.click(screen.getByTestId("runner-status-trigger"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再取得" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const trigger = screen.getByTestId("runner-status-trigger");
    expect(trigger).toHaveTextContent("接続状態を取得できません");
    expect(trigger).not.toHaveTextContent("オンライン");
    expect(screen.getByTestId("runner-status-detail")).toHaveTextContent("最終取得");
    expect(screen.getByTestId("runner-status-detail")).toHaveTextContent("最終応答（履歴）");

    // Trigger 3rd fetch (SyntaxError) -> unavailable
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再取得" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("取得不可");
  });

  it("I-2: ignores stale fetch A json() resolution or AbortError after newer fetch B succeeds", async () => {
    vi.useFakeTimers();
    const nowMs = Date.parse("2026-12-13T10:05:00.000Z");
    vi.setSystemTime(nowMs);

    let resolveA!: (val: unknown) => void;
    let rejectA2!: (err: unknown) => void;
    let call = 0;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return {
          ok: true,
          status: 200,
          json: () =>
            new Promise((resolve) => {
              resolveA = resolve;
            }),
        } as unknown as Response;
      }
      if (call === 2 || call === 4) {
        return new Response(
          JSON.stringify({
            judged_at: new Date(nowMs).toISOString(),
            online_window_sec: 150,
            runners: [
              {
                runner_id: "r-new",
                host_label: "home-vm",
                last_heartbeat_at: new Date(nowMs - 5_000).toISOString(),
                age_sec: 5,
                status: "online",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return {
        ok: true,
        status: 200,
        json: () =>
          new Promise((_, reject) => {
            rejectA2 = reject;
          }),
      } as unknown as Response;
    });

    render(<RunnerHookHarness fetchFn={fetchMock} />);
    await act(async () => {
      await Promise.resolve();
    });

    // Open detail popover and click retry to start fetch B (aborts A)
    fireEvent.click(screen.getByTestId("runner-status-trigger"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再取得" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("オンライン");

    // Late resolution of aborted fetch A with stale (offline) heartbeat must NOT overwrite B
    await act(async () => {
      resolveA({
        judged_at: new Date(nowMs).toISOString(),
        online_window_sec: 150,
        runners: [
          {
            runner_id: "r-old",
            host_label: "old-vm",
            last_heartbeat_at: new Date(nowMs - 300_000).toISOString(),
            age_sec: 300,
            status: "offline",
          },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("オンライン");

    // Start fetch A2 (call 3, deferred reject), then fetch B2 (call 4, succeeds online)
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再取得" }));
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再取得" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("オンライン");

    // Late AbortError rejection of A2 must NOT change display
    await act(async () => {
      rejectA2(new DOMException("Aborted", "AbortError"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("オンライン");
  });

  it("I-3c: rejects invalid judged_at, age_sec, or non-150 online_window_sec", async () => {
    const validRunner = {
      runner_id: "r-1",
      host_label: "home-vm",
      last_heartbeat_at: "2026-12-13T10:00:00.000Z",
      age_sec: 10,
      status: "online",
    };

    // judged_at missing
    expect(
      parseRunnerStatusResponse({
        online_window_sec: 150,
        runners: [validRunner],
      }),
    ).toBeNull();

    // age_sec missing
    expect(
      parseRunnerStatusResponse({
        judged_at: "2026-12-13T10:00:10.000Z",
        online_window_sec: 150,
        runners: [
          {
            runner_id: "r-1",
            host_label: "home-vm",
            last_heartbeat_at: "2026-12-13T10:00:00.000Z",
            status: "online",
          },
        ],
      }),
    ).toBeNull();

    // age_sec negative
    expect(
      parseRunnerStatusResponse({
        judged_at: "2026-12-13T10:00:10.000Z",
        online_window_sec: 150,
        runners: [{ ...validRunner, age_sec: -1 }],
      }),
    ).toBeNull();

    // online_window_sec != 150
    expect(
      parseRunnerStatusResponse({
        judged_at: "2026-12-13T10:00:10.000Z",
        online_window_sec: 300,
        runners: [validRunner],
      }),
    ).toBeNull();

    // Valid response preserves exact judged_at
    const parsed = parseRunnerStatusResponse({
      judged_at: "2026-12-13T10:00:10.000Z",
      online_window_sec: 150,
      runners: [validRunner],
    });
    expect(parsed?.judged_at).toBe("2026-12-13T10:00:10.000Z");

    // Hook path: window 300 -> unavailable ("取得不可")
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          judged_at: "2026-12-13T10:00:10.000Z",
          online_window_sec: 300,
          runners: [validRunner],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    render(<RunnerHookHarness fetchFn={fetchMock} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("runner-status-trigger")).toHaveTextContent("取得不可");
  });

  it("R2-I-1: delayed response for same heartbeat does not extend deadline or revert offline to online", async () => {
    vi.useFakeTimers();
    const heartbeatH = "2026-12-13T10:00:00.000Z";
    const baseMs = Date.parse(heartbeatH);
    // Initial fetch at H+119s (relative t=0s) -> online, deadline at H+150s (relative t=31s)
    vi.setSystemTime(baseMs + 119_000);

    let callCount = 0;
    let resolveDelayedFetch!: (res: Response) => void;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              judged_at: new Date(baseMs + 119_000).toISOString(),
              online_window_sec: 150,
              runners: [
                {
                  runner_id: "runner-1",
                  host_label: "home-vm",
                  last_heartbeat_at: heartbeatH,
                  age_sec: 119,
                  status: "online",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (callCount === 2) {
        return new Promise<Response>((resolve) => {
          resolveDelayedFetch = resolve;
        });
      }
      const nowIso = new Date(Date.now()).toISOString();
      return Promise.resolve(
        new Response(
          JSON.stringify({
            judged_at: nowIso,
            online_window_sec: 150,
            runners: [
              {
                runner_id: "runner-1",
                host_label: "home-vm",
                last_heartbeat_at: nowIso,
                age_sec: 0,
                status: "online",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });

    render(<RunnerHookHarness fetchFn={fetchMock} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const trigger = screen.getByTestId("runner-status-trigger");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveTextContent("オンライン");

    // Relative t=30s (H+149s): 30s poll starts 2nd fetch (kept pending)
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(trigger).toHaveTextContent("オンライン");

    // Relative t=31s (H+150s): boundary timer switches to offline while 2nd fetch is still pending
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(trigger).toHaveTextContent("オフライン");

    // Relative t=32s (H+151s): delayed 2nd response (judged at H+149s, age 149s, same heartbeat H) arrives
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      resolveDelayedFetch(
        new Response(
          JSON.stringify({
            judged_at: new Date(baseMs + 149_000).toISOString(),
            online_window_sec: 150,
            runners: [
              {
                runner_id: "runner-1",
                host_label: "home-vm",
                last_heartbeat_at: heartbeatH,
                age_sec: 149,
                status: "online",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(trigger).toHaveTextContent("オフライン");

    // Relative t=33s (H+152s): remains offline
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(trigger).toHaveTextContent("オフライン");

    // Retry returns a fresh heartbeat H2 -> returns to online
    fireEvent.click(trigger);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再取得" }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(trigger).toHaveTextContent("オンライン");
  });

  it("R2-I-1: evaluateRunnerStatus prioritizes matching reportDeadline over anchor calculation", () => {
    const heartbeat = "2026-12-13T10:00:00.000Z";
    const baseMs = Date.parse(heartbeat);

    // 1. Anchor would be online (serverAge 149s, sinceFetch 0s), but matching past reportDeadline forces offline
    const nowPastMs = baseMs + 151_000;
    const pastDeadlineMs = baseMs + 146_000;
    const pastDeadlineState = {
      phase: "ok" as const,
      onlineWindowSec: 150,
      representativeRunner: {
        runner_id: "r-1",
        host_label: "vm-1",
        last_heartbeat_at: heartbeat,
        age_sec: 149,
        status: "online",
      },
      lastFetchedAt: new Date(nowPastMs).toISOString(),
      lastJudgedAt: new Date(baseMs + 149_000).toISOString(),
      lastFetchedAtMs: nowPastMs,
      lastConfirmedHeartbeatAt: heartbeat,
      lastConfirmedHostLabel: "vm-1",
      reportDeadline: {
        runnerId: "r-1",
        heartbeatAt: heartbeat,
        deadlineMs: pastDeadlineMs,
      },
    } as RunnerFetchState;

    const pastEvaluated = evaluateRunnerStatus(pastDeadlineState, nowPastMs);
    expect(pastEvaluated.kind).toBe("offline");
    expect(pastEvaluated.nextBoundaryMs).toBeNull();
    // elapsedSeconds based on deadline: (now - deadline) + 150s = 5s + 150s = 155s
    expect(pastEvaluated.elapsedSeconds).toBe(155);

    // 2. Anchor would be offline (serverAge 155s, sinceFetch 0s), but matching future reportDeadline keeps online
    const nowFutureMs = baseMs + 160_000;
    const futureDeadlineMs = baseMs + 165_000;
    const futureDeadlineState = {
      phase: "ok" as const,
      onlineWindowSec: 150,
      representativeRunner: {
        runner_id: "r-1",
        host_label: "vm-1",
        last_heartbeat_at: heartbeat,
        age_sec: 155,
        status: "offline",
      },
      lastFetchedAt: new Date(nowFutureMs).toISOString(),
      lastJudgedAt: new Date(baseMs + 155_000).toISOString(),
      lastFetchedAtMs: nowFutureMs,
      lastConfirmedHeartbeatAt: heartbeat,
      lastConfirmedHostLabel: "vm-1",
      reportDeadline: {
        runnerId: "r-1",
        heartbeatAt: heartbeat,
        deadlineMs: futureDeadlineMs,
      },
    } as RunnerFetchState;

    const futureEvaluated = evaluateRunnerStatus(futureDeadlineState, nowFutureMs);
    expect(futureEvaluated.kind).toBe("online");
    expect(futureEvaluated.nextBoundaryMs).toBe(futureDeadlineMs);
    expect(futureEvaluated.elapsedSeconds).toBe(145);

    // 3. Mismatched runnerId / heartbeatAt falls back to anchor calculation (online, 149s)
    const mismatchedRunnerState = {
      ...pastDeadlineState,
      reportDeadline: {
        runnerId: "r-other",
        heartbeatAt: heartbeat,
        deadlineMs: pastDeadlineMs,
      },
    } as RunnerFetchState;
    const mismatchedRunnerEvaluated = evaluateRunnerStatus(mismatchedRunnerState, nowPastMs);
    expect(mismatchedRunnerEvaluated.kind).toBe("online");
    expect(mismatchedRunnerEvaluated.elapsedSeconds).toBe(149);
    expect(mismatchedRunnerEvaluated.nextBoundaryMs).toBe(nowPastMs + 1_000);

    const mismatchedHeartbeatState = {
      ...pastDeadlineState,
      reportDeadline: {
        runnerId: "r-1",
        heartbeatAt: "2026-12-13T09:59:00.000Z",
        deadlineMs: pastDeadlineMs,
      },
    } as RunnerFetchState;
    const mismatchedHeartbeatEvaluated = evaluateRunnerStatus(mismatchedHeartbeatState, nowPastMs);
    expect(mismatchedHeartbeatEvaluated.kind).toBe("online");
    expect(mismatchedHeartbeatEvaluated.elapsedSeconds).toBe(149);
    expect(mismatchedHeartbeatEvaluated.nextBoundaryMs).toBe(nowPastMs + 1_000);
  });
});
