// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

// Exercise the shipped static worker's public event entry points with inert browser doubles.
it.each([
  [{ case_id: "a/b c" }, "/board?case=a%2Fb+c"],
  [{ target_path: "/cases/example" }, "/board?case=example"],
  [{ target_path: "/board?case=abc&unused=1" }, "/board?case=abc"],
  [{ target_path: "//elsewhere.invalid/board?case=other" }, "/board"],
  [{ target_path: "/" }, "/board"],
] as const)(
  "displays push and opens only its same-origin board target: %j",
  async (data, expected) => {
    const origin = "https://example.invalid";
    const listeners = new Map<string, (event: object) => void>();
    const showNotification = vi.fn().mockResolvedValue(undefined);
    const openWindow = vi.fn().mockResolvedValue(undefined);
    const source = readFileSync(new URL("../../../public/sw-push.js", import.meta.url), "utf8");
    runInNewContext(source, {
      URL,
      URLSearchParams,
      self: {
        location: { origin },
        addEventListener: (name: string, fn: (event: object) => void) => listeners.set(name, fn),
        registration: { showNotification },
        clients: { matchAll: async () => [], openWindow },
      },
    });
    const waitUntil = vi.fn();
    listeners.get("push")?.({ data: { json: () => ({ title: "通知", ...data }) }, waitUntil });
    await waitUntil.mock.calls[0]?.[0];
    expect(showNotification).toHaveBeenCalledOnce();
    const notification = { data: showNotification.mock.calls[0]?.[1]?.data, close: vi.fn() };
    listeners.get("notificationclick")?.({ notification, waitUntil });
    await waitUntil.mock.calls[1]?.[0];
    expect(notification.close).toHaveBeenCalledOnce();
    expect(openWindow).toHaveBeenCalledWith(origin + expected);
  },
);
