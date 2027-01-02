import { webcrypto } from "node:crypto";
import type { PushSubscriptionResponse } from "@ai-chat-app/shared";
import { afterEach, expect, it, vi } from "vitest";
import { registerDevice, removeDevice } from "../../settings/notifications-api";
import { canEnablePush, currentDevice, disablePush, enablePush, ownDevice } from "./device";

vi.mock("../../settings/notifications-api", () => ({
  registerDevice: vi.fn(),
  removeDevice: vi.fn(),
}));

const row: PushSubscriptionResponse = {
  id: "this-id",
  channel: "web_push",
  device_label: "ブラウザ",
  created_at: "2027-01-01T00:00:00Z",
  last_used_at: null,
};
const other = { ...row, id: "other-id" };
const before = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
afterEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (before) Object.defineProperty(navigator, "serviceWorker", before);
  else Reflect.deleteProperty(navigator, "serviceWorker");
});

function install() {
  const endpoint = "https://example.invalid/push/sample";
  const sub = {
    endpoint,
    unsubscribe: vi.fn().mockResolvedValue(true),
    toJSON: () => ({ endpoint, keys: { p256dh: "dummy", auth: "dummy" } }),
  };
  const get = vi.fn().mockResolvedValue(null);
  const registration = {
    active: { scriptURL: new URL("/sw-push.js", location.origin).href },
    pushManager: { getSubscription: get, subscribe: vi.fn().mockResolvedValue(sub) },
  };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      register: vi.fn().mockResolvedValue(registration),
      getRegistration: vi.fn().mockResolvedValue(registration),
    },
  });
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("Notification", {
    permission: "granted",
    requestPermission: vi.fn().mockResolvedValue("granted"),
  });
  vi.stubGlobal("PushManager", class {});
  vi.stubEnv("VITE_VAPID_PUBLIC_KEY", btoa(String.fromCharCode(4) + "x".repeat(64)));
  vi.mocked(registerDevice).mockResolvedValue(row);
  return { get, sub };
}

it("enables only on consent and disables exactly this browser's registered row", async () => {
  const { get, sub } = install();
  expect(ownDevice("user", [other, row])).toBeNull();
  await enablePush("user");
  expect(registerDevice).toHaveBeenCalledWith(
    expect.objectContaining({ channel: "web_push", endpoint: sub.endpoint }),
  );
  expect(ownDevice("user", [other, row])?.id).toBe(row.id);
  expect(await currentDevice("user", [other, row])).toBeNull();
  get.mockResolvedValue(sub);
  expect((await currentDevice("user", [other, row]))?.id).toBe(row.id);
  await expect(disablePush("user", other)).rejects.toThrow();
  expect(removeDevice).not.toHaveBeenCalled();
  await disablePush("user", row);
  expect(sub.unsubscribe).toHaveBeenCalledOnce();
  expect(removeDevice).toHaveBeenCalledWith(row.id);
  expect(ownDevice("user", [other, row])).toBeNull();
});

it("does not register without a configured key or permission", async () => {
  install();
  vi.mocked(Notification.requestPermission).mockResolvedValue("denied");
  await expect(enablePush("user")).rejects.toThrow();
  vi.stubEnv("VITE_VAPID_PUBLIC_KEY", "");
  expect(canEnablePush()).toBe(false);
  await expect(enablePush("user")).rejects.toThrow();
  expect(registerDevice).not.toHaveBeenCalled();
});
