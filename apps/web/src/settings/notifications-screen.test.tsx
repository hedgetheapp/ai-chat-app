import { createHash, webcrypto } from "node:crypto";
import type { PushSubscriptionResponse } from "@ai-chat-app/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import * as push from "../lib/push/device";
import { NotificationsScreen } from "./notifications-screen";

vi.mock("./settings-shell", () => ({
  SettingsShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const initial = {
  user_id: "user",
  updated_at: "2027-01-01T00:00:00Z",
  timezone: "Asia/Tokyo",
  quiet_hours_enabled: false,
  quiet_start_hhmm: "23:00",
  quiet_end_hhmm: "07:00",
  notify_approval_waiting: true,
  notify_critical_error: true,
};
function api(rows: unknown[], listStatus = 200) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === "/api/v1/notifications/preferences") {
      return Response.json({ ...initial, ...(init?.body ? JSON.parse(String(init.body)) : {}) });
    }
    if (path === "/api/v1/notifications/subscriptions")
      return Response.json(rows, { status: listStatus });
    if (path === "/api/v1/notifications/test") return Response.json({ status: "sent", sent: 1 });
    throw new Error("Unexpected request");
  });
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
});

it("loads real device labels and sends only preferences, including the unchanged timezone", async () => {
  const fetch = api([
    {
      id: "one",
      channel: "web_push",
      device_label: "端末A",
      created_at: initial.updated_at,
      last_used_at: null,
    },
  ]);
  render(<NotificationsScreen />);
  expect(await screen.findByText("端末A")).toBeVisible();
  await waitFor(() => expect(screen.getByRole("button", { name: "保存" })).toBeEnabled());
  fireEvent.click(screen.getByRole("switch", { name: "有効" }));
  fireEvent.change(screen.getByLabelText("開始"), { target: { value: "22:30" } });
  fireEvent.change(screen.getByLabelText("終了"), { target: { value: "06:45" } });
  fireEvent.click(screen.getByRole("switch", { name: "承認待ち" }));
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(await screen.findByText("保存しました")).toBeVisible();
  const put = fetch.mock.calls.find(
    ([url, args]) => String(url).endsWith("/preferences") && args?.method === "PUT",
  );
  expect(JSON.parse(String(put?.[1]?.body))).toEqual({
    timezone: "Asia/Tokyo",
    quiet_hours_enabled: true,
    quiet_start_hhmm: "22:30",
    quiet_end_hhmm: "06:45",
    notify_approval_waiting: false,
    notify_critical_error: true,
  });
  fireEvent.click(screen.getByRole("button", { name: "テスト通知" }));
  expect(await screen.findByText("送信しました")).toBeVisible();
  expect(
    fetch.mock.calls.filter(
      ([url, args]) => String(url).endsWith("/test") && args?.method === "POST",
    ),
  ).toHaveLength(1);
});

it("distinguishes an empty device list from a failed read", async () => {
  const fetch = api([]);
  const first = render(<NotificationsScreen />);
  expect(await screen.findByText("なし")).toBeVisible();
  first.unmount();
  fetch.mockRestore();
  api([], 503);
  render(<NotificationsScreen />);
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByText("なし")).toBeNull();
  expect(screen.getByRole("switch", { name: "この端末" })).toBeDisabled();
});

it("retries only the failed device list and keeps the edited time", async () => {
  let listReads = 0;
  let preferenceReads = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/api/v1/notifications/preferences") {
      preferenceReads += 1;
      return Response.json(initial);
    }
    if (path === "/api/v1/notifications/subscriptions") {
      listReads += 1;
      return Response.json([], { status: listReads === 1 ? 503 : 200 });
    }
    throw new Error("Unexpected request");
  });
  render(<NotificationsScreen />);
  expect(await screen.findByRole("alert")).toBeVisible();
  await waitFor(() => expect(screen.getByLabelText("開始")).toBeEnabled());
  fireEvent.change(screen.getByLabelText("開始"), { target: { value: "21:30" } });
  fireEvent.click(screen.getByRole("button", { name: "再取得" }));
  expect(await screen.findByText("なし")).toBeVisible();
  expect(listReads).toBe(2);
  expect(preferenceReads).toBe(1);
  expect(screen.getByLabelText("開始")).toHaveValue("21:30");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("shows the pending OFF cleanup on re-entry and retries it instead of creating a subscription", async () => {
  const list = [
    {
      id: "old-device",
      channel: "web_push",
      device_label: "端末",
      created_at: initial.updated_at,
      last_used_at: null,
    },
  ];
  api(list);
  const read = vi
    .spyOn(push, "currentDevice")
    .mockResolvedValue({ kind: "cleanup", id: "old-device" });
  const remove = vi.spyOn(push, "disablePush").mockImplementation(async () => {
    read.mockResolvedValue({ kind: "off" });
  });
  const enable = vi.spyOn(push, "enablePush");
  render(<NotificationsScreen />);
  const button = await screen.findByRole("button", { name: "解除を再試行" });
  expect(screen.getByText("解除未完")).toBeVisible();
  expect(screen.getByRole("switch", { name: "この端末" })).toBeDisabled();
  fireEvent.click(button);
  await waitFor(() => expect(screen.queryByText("解除未完")).toBeNull());
  expect(remove).toHaveBeenCalledWith("user", "old-device");
  expect(enable).not.toHaveBeenCalled();
});

it("exposes explicit recovery choices instead of treating an unknown registration as OFF", async () => {
  api([]);
  vi.spyOn(push, "currentDevice").mockResolvedValue({
    kind: "unknown",
    recoverable: true,
    cleanup: true,
    lookup: "matched",
  });
  const recover = vi.spyOn(push, "reconcileAndDisablePush").mockResolvedValue(undefined);
  render(<NotificationsScreen />);
  expect(await screen.findByRole("button", { name: "照合・登録" })).toBeEnabled();
  expect(screen.getByRole("switch", { name: "この端末" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "照合・解除" }));
  await waitFor(() => expect(recover).toHaveBeenCalledWith("user"));
});

const swDescriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
function fencedHttp() {
  const endpoint = "https://example.invalid/old";
  const replacement = "https://example.invalid/new";
  const unrelated = "https://example.invalid/other";
  const fpOf = (ep: string) => createHash("sha256").update(ep).digest("hex");
  const responseRow = (id: string): PushSubscriptionResponse => ({
    id,
    channel: "web_push",
    device_label: "同じ端末名",
    created_at: initial.updated_at,
    last_used_at: null,
  });
  const rows = new Map([[unrelated, responseRow("other")]]);
  let current: ReturnType<typeof browser> | null = null;
  function browser(ep: string) {
    return {
      endpoint: ep,
      toJSON: () => ({ endpoint: ep, keys: { p256dh: "dummy", auth: "dummy" } }),
      unsubscribe: vi.fn(async () => {
        current = null;
        return true;
      }),
    };
  }
  const old = browser(endpoint);
  const newer = browser(replacement);
  const registration = {
    active: { scriptURL: new URL("/sw-push.js", location.origin).href },
    pushManager: {
      getSubscription: async () => current,
      subscribe: async () => {
        current = old;
        return old;
      },
    },
  };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      register: async () => registration,
      getRegistration: async () => registration,
    },
  });
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", {
    permission: "granted",
    requestPermission: async () => "granted",
  });
  vi.stubEnv("VITE_VAPID_PUBLIC_KEY", btoa(String.fromCharCode(4) + "x".repeat(64)));
  const fences = new Map<
    string,
    { generation: number; phase: "ready" | "closing"; token: string }
  >();
  const epoch = (fp: string) =>
    fences.get(fp) ?? { generation: 0, phase: "ready" as const, token: "" };
  const rowFor = (fp: string) => [...rows].find(([ep]) => fpOf(ep) === fp);
  const conflict = () => Response.json({ error: "subscription_fence_conflict" }, { status: 409 });
  let lose = false;
  let gate: Promise<void> | undefined;
  let entered: (() => void) | undefined;
  let lateRejected = false;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input);
    if (path === "/api/v1/notifications/preferences") return Response.json(initial);
    const base = "/api/v1/notifications/subscriptions";
    if (path === base && init?.method === "GET") return Response.json([...rows.values()]);
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      endpoint?: string;
      fingerprint?: string;
      fence_generation?: number;
      expected_generation?: number;
      generation?: number;
      token?: string;
      id?: string;
    };
    if (path === base && init?.method === "POST" && body.endpoint) {
      const target = body.endpoint;
      if (gate) {
        const pending = gate;
        gate = undefined;
        entered?.();
        await pending;
      }
      const f = epoch(fpOf(target));
      if (f.phase !== "ready" || body.fence_generation !== f.generation) {
        lateRejected = true;
        return conflict();
      }
      const receipt = rows.get(target) ?? responseRow(target === endpoint ? "old" : "new");
      rows.set(target, receipt);
      if (lose) {
        lose = false;
        throw new Error("applied, response lost");
      }
      return Response.json(receipt);
    }
    if (!body.fingerprint) return conflict();
    const fp = body.fingerprint;
    const f = epoch(fp);
    const record = rowFor(fp);
    if (path === `${base}/lookup`)
      return Response.json({
        ...(record ? { status: "matched", id: record[1].id } : { status: "missing" }),
        generation: f.generation,
        phase: f.phase,
      });
    if (path === `${base}/fence`) {
      if (body.token === f.token && body.expected_generation === f.generation - 1)
        return Response.json({ generation: f.generation, phase: f.phase });
      if (!body.token || body.expected_generation !== f.generation || f.phase !== "ready")
        return conflict();
      const next = { generation: f.generation + 1, phase: "closing" as const, token: body.token };
      fences.set(fp, next);
      return Response.json({ generation: next.generation, phase: next.phase });
    }
    if (path === `${base}/fence/resume`) {
      if (
        f.phase !== "closing" ||
        body.generation !== f.generation ||
        !record ||
        record[1].id !== body.id
      )
        return conflict();
      return Response.json({ fingerprint: fp, generation: f.generation, token: f.token });
    }
    if (f.phase !== "closing" || body.generation !== f.generation || body.token !== f.token)
      return conflict();
    if (path === `${base}/fence/complete`) {
      if (record) return conflict();
      fences.set(fp, { ...f, phase: "ready" });
      return Response.json({ generation: f.generation, phase: "ready" });
    }
    if (init?.method === "DELETE" && record && path === `${base}/${record[1].id}`) {
      rows.delete(record[0]);
      return new Response(null, { status: 204 });
    }
    return conflict();
  });
  return {
    old,
    newer,
    rows,
    endpoint,
    unrelated,
    replacement,
    fetch,
    loseNext: () => {
      lose = true;
    },
    replace: () => {
      current = newer;
      rows.set(replacement, responseRow("new"));
    },
    vanish: () => {
      current = null;
    },
    deletedByExactId: () => {
      const fp = fpOf(endpoint);
      rows.delete(endpoint);
      fences.set(fp, {
        generation: epoch(fp).generation + 1,
        phase: "ready",
        token: crypto.randomUUID(),
      });
    },
    closingByExactId: () => {
      const fp = fpOf(endpoint);
      fences.set(fp, {
        generation: epoch(fp).generation + 1,
        phase: "closing",
        token: crypto.randomUUID(),
      });
    },
    registerNewEpoch: () => rows.set(endpoint, responseRow("new-epoch")),
    oldEpoch: () => epoch(fpOf(endpoint)),
    delayNext: () => {
      let release!: () => void;
      gate = new Promise<void>((r) => {
        release = r;
      });
      const started = new Promise<void>((r) => {
        entered = r;
      });
      return { release, started };
    },
    rejected: () => lateRejected,
  };
}

afterEach(() => {
  if (swDescriptor) Object.defineProperty(navigator, "serviceWorker", swDescriptor);
  else Reflect.deleteProperty(navigator, "serviceWorker");
});

it("A-a UI: after a lost applied POST and a browser replacement, finds/deletes only the old fingerprint then registers the current device", async () => {
  const f = fencedHttp();
  f.loseNext();
  const first = render(<NotificationsScreen />);
  const toggle = screen.getByRole("switch", { name: "この端末" });
  await waitFor(() => expect(toggle).toBeEnabled());
  fireEvent.click(toggle);
  expect(await screen.findByText("指紋に一致する登録あり")).toBeVisible();
  expect(f.rows.has(f.endpoint)).toBe(true);
  first.unmount();
  f.replace();
  render(<NotificationsScreen />);
  const recover = await screen.findByRole("button", { name: "照合・解除" });
  expect(screen.queryByRole("button", { name: "照合・登録" })).toBeNull();
  fireEvent.click(recover);
  const register = await screen.findByRole("button", { name: "照合・登録" });
  expect(f.rows.has(f.endpoint)).toBe(false);
  expect(f.rows.has(f.unrelated)).toBe(true);
  expect(f.rows.has(f.replacement)).toBe(true);
  expect(f.newer.unsubscribe).not.toHaveBeenCalled();
  fireEvent.click(register);
  await waitFor(() => expect(screen.getByRole("switch", { name: "この端末" })).toBeChecked());
  expect(
    f.fetch.mock.calls.some(
      ([path, init]) => String(path).endsWith("/subscriptions/old") && init?.method === "DELETE",
    ),
  ).toBe(true);
});

it("A-b UI: unmounts while POST is outstanding, completes missing-row cleanup on re-entry before allowing the old POST to arrive", async () => {
  const f = fencedHttp();
  const delayed = f.delayNext();
  const first = render(<NotificationsScreen />);
  const toggle = screen.getByRole("switch", { name: "この端末" });
  await waitFor(() => expect(toggle).toBeEnabled());
  fireEvent.click(toggle);
  await delayed.started;
  try {
    first.unmount();
    render(<NotificationsScreen />);
    expect(await screen.findByText("一致する登録なし（未完了確認）")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "照合・解除" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "この端末" })).toBeEnabled());
    expect(screen.getByRole("switch", { name: "この端末" })).not.toBeChecked();
    expect(localStorage.getItem("push:receipt:user")).toBeNull();
    expect(f.old.unsubscribe).toHaveBeenCalledOnce();
    expect(f.rows.has(f.endpoint)).toBe(false);
  } finally {
    delayed.release();
  }
  await waitFor(() => expect(f.rejected()).toBe(true));
  expect(f.rows.has(f.endpoint)).toBe(false);
  expect(f.rows.has(f.unrelated)).toBe(true);
  expect(localStorage.getItem("push:receipt:user")).toBeNull();
});

it.each([
  { lost: true, replaced: false },
  { lost: false, replaced: true },
])(
  "G2 UI: an exact external ID removal permits only explicit old-ticket cleanup ($lost/$replaced)",
  async ({ lost, replaced }) => {
    const f = fencedHttp();
    if (lost) f.loseNext();
    const first = render(<NotificationsScreen />);
    const toggle = screen.getByRole("switch", { name: "この端末" });
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    if (lost) expect(await screen.findByText("指紋に一致する登録あり")).toBeVisible();
    else await waitFor(() => expect(toggle).toBeChecked());
    first.unmount();
    f.deletedByExactId();
    if (replaced) f.replace();
    else f.vanish();
    render(<NotificationsScreen />);
    const discard = await screen.findByRole("button", { name: "旧記録を整理" });
    expect(screen.getByRole("switch", { name: "この端末" })).toBeDisabled();
    expect(localStorage.getItem("push:receipt:user")).not.toBeNull();
    const before = f.oldEpoch();
    fireEvent.click(discard);
    await waitFor(() => expect(localStorage.getItem("push:receipt:user")).toBeNull());
    expect(f.oldEpoch()).toEqual(before);
    expect(f.rows.has(f.unrelated)).toBe(true);
    expect(f.old.unsubscribe).not.toHaveBeenCalled();
    expect(f.newer.unsubscribe).not.toHaveBeenCalled();
    expect(f.fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    if (replaced) {
      expect(f.rows.has(f.replacement)).toBe(true);
      fireEvent.click(await screen.findByRole("button", { name: "照合・登録" }));
    } else {
      const current = screen.getByRole("switch", { name: "この端末" });
      await waitFor(() => expect(current).toBeEnabled());
      fireEvent.click(current);
    }
    await waitFor(() => expect(screen.getByRole("switch", { name: "この端末" })).toBeChecked());
    expect(f.rows.has(f.unrelated)).toBe(true);
  },
);

it("G2 UI: rechecks the old fingerprint before discarding and preserves a newly matched generation", async () => {
  const f = fencedHttp();
  f.loseNext();
  const first = render(<NotificationsScreen />);
  const toggle = screen.getByRole("switch", { name: "この端末" });
  await waitFor(() => expect(toggle).toBeEnabled());
  fireEvent.click(toggle);
  expect(await screen.findByText("指紋に一致する登録あり")).toBeVisible();
  first.unmount();
  f.deletedByExactId();
  f.vanish();
  render(<NotificationsScreen />);
  const stale = await screen.findByRole("button", { name: "旧記録を整理" });
  const saved = localStorage.getItem("push:receipt:user");
  f.registerNewEpoch();
  fireEvent.click(stale);
  expect(await screen.findByText("この端末の通知設定を変更できませんでした")).toBeVisible();
  expect(localStorage.getItem("push:receipt:user")).toBe(saved);
  expect(f.rows.get(f.endpoint)?.id).toBe("new-epoch");
  expect(f.rows.has(f.unrelated)).toBe(true);
  expect(f.fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
  expect(f.old.unsubscribe).not.toHaveBeenCalled();
  expect(await screen.findByRole("button", { name: "再取得" })).toBeEnabled();
});

it("G2 UI: after losing a local closing ticket, reacquires the same guard and completes removal", async () => {
  const f = fencedHttp();
  const first = render(<NotificationsScreen />);
  const toggle = screen.getByRole("switch", { name: "この端末" });
  await waitFor(() => expect(toggle).toBeEnabled());
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toBeChecked());
  first.unmount();
  f.closingByExactId();
  const closing = f.oldEpoch();
  localStorage.removeItem("push:receipt:user");
  render(<NotificationsScreen />);
  const resume = await screen.findByRole("button", { name: "解除を再開" });
  expect(screen.getByRole("switch", { name: "この端末" })).toBeDisabled();
  expect(f.rows.has(f.endpoint)).toBe(true);
  expect(f.old.unsubscribe).not.toHaveBeenCalled();
  fireEvent.click(resume);
  const current = screen.getByRole("switch", { name: "この端末" });
  await waitFor(() => expect(current).toBeEnabled());
  expect(current).not.toBeChecked();
  expect(localStorage.getItem("push:receipt:user")).toBeNull();
  expect(f.oldEpoch()).toEqual({ ...closing, phase: "ready" });
  expect(f.rows.has(f.endpoint)).toBe(false);
  expect(f.rows.has(f.unrelated)).toBe(true);
  expect(f.old.unsubscribe).toHaveBeenCalledOnce();
  expect(
    f.fetch.mock.calls.filter(
      ([path, init]) => String(path).endsWith("/fence/resume") && init?.method === "POST",
    ),
  ).toHaveLength(1);
  fireEvent.click(current);
  await waitFor(() => expect(current).toBeChecked());
  expect(f.rows.has(f.unrelated)).toBe(true);
});
