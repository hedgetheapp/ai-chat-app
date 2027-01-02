import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSharedClock } from "./shared-clock";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function changeVisibility() {
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

it("shares one 1s timer, stops while hidden and publishes immediately on return", () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const start = vi.spyOn(window, "setInterval");
  const first = renderHook(() => useSharedClock());
  const second = renderHook(() => useSharedClock());
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith(expect.any(Function), 1000);
  expect(first.result.current).toBe(10_000);
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect([first.result.current, second.result.current]).toEqual([11_000, 11_000]);

  visibility.mockReturnValue("hidden");
  changeVisibility();
  expect(vi.getTimerCount()).toBe(0);
  act(() => {
    vi.advanceTimersByTime(12_345);
  });
  expect(second.result.current).toBe(11_000);
  visibility.mockReturnValue("visible");
  changeVisibility();
  expect([first.result.current, second.result.current]).toEqual([23_345, 23_345]);
  expect(start).toHaveBeenCalledTimes(2);

  first.unmount();
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(second.result.current).toBe(24_345);
  second.unmount();
  expect(vi.getTimerCount()).toBe(0);
  changeVisibility();
  expect(start).toHaveBeenCalledTimes(2);
});

it("does not start hidden or disabled and catches up after re-enabling", () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const clock = renderHook(({ enabled }) => useSharedClock(enabled), {
    initialProps: { enabled: true },
  });
  expect(vi.getTimerCount()).toBe(0);
  clock.rerender({ enabled: false });
  visibility.mockReturnValue("visible");
  changeVisibility();
  expect(vi.getTimerCount()).toBe(0);
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  clock.rerender({ enabled: true });
  expect(clock.result.current).toBe(13_000);
  expect(vi.getTimerCount()).toBe(1);
  clock.rerender({ enabled: false });
  expect(vi.getTimerCount()).toBe(0);
});
