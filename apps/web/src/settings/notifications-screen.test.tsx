import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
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
