import { webcrypto } from "node:crypto";
import type { PushSubscriptionResponse } from "@ai-chat-app/shared";
import { afterEach, expect, it, vi } from "vitest";
import { registerDevice, removeDevice, subscriptions } from "../../settings/notifications-api";
import {
  canEnablePush,
  currentDevice,
  disablePush,
  enablePush,
  reconcileAndDisablePush,
  reconcilePush,
} from "./device";

vi.mock("../../settings/notifications-api", () => ({
  registerDevice: vi.fn(),
  removeDevice: vi.fn(),
  subscriptions: vi.fn(),
}));

const row: PushSubscriptionResponse = {
  id: "this-id",
  channel: "web_push",
  device_label: "ブラウザ",
  created_at: "2027-01-01T00:00:00Z",
  last_used_at: null,
};
// The identical label is intentional: it is never an ownership proof.
const other = { ...row, id: "other-id" };
const newer = { ...row, id: "new-id" };
const before = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (before) Object.defineProperty(navigator, "serviceWorker", before);
  else Reflect.deleteProperty(navigator, "serviceWorker");
});

function install() {
  function fixture(endpoint: string) {
    return {
      endpoint,
      unsubscribe: vi.fn(async () => {
        current = null;
        return true;
      }),
      toJSON: () => ({ endpoint, keys: { p256dh: "dummy", auth: "dummy" } }),
    };
  }
  let current: ReturnType<typeof fixture> | null = null;
  const sub = fixture("https://example.invalid/push/sample");
  const newSub = fixture("https://example.invalid/push/new");
  let rows: PushSubscriptionResponse[] = [other];
  const manager = {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async () => {
      current = sub;
      return sub;
    }),
  };
  const registration = {
    active: { scriptURL: new URL("/sw-push.js", location.origin).href },
    pushManager: manager,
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
  const applyPost = () => {
    if (!rows.some((r) => r.id === row.id)) rows.push(row);
    return row;
  };
  const applyDelete = (id: string) => {
    rows = rows.filter((r) => r.id !== id);
  };
  vi.mocked(subscriptions).mockImplementation(async () => [...rows]);
  vi.mocked(registerDevice).mockImplementation(async () => applyPost());
  vi.mocked(removeDevice).mockImplementation(async (id) => {
    applyDelete(id);
  });
  return {
    sub,
    newSub,
    manager,
    applyPost,
    applyDelete,
    newSubscription: () => {
      current = newSub;
      rows.push(newer);
    },
    observe: async () => currentDevice("user", await subscriptions()),
  };
}

it("enables only on consent and disables exactly this browser's registered row", async () => {
  const f = install();
  expect(await f.observe()).toEqual({ kind: "off" });
  await enablePush("user");
  expect(registerDevice).toHaveBeenCalledWith(
    expect.objectContaining({ channel: "web_push", endpoint: f.sub.endpoint }),
  );
  expect(await f.observe()).toEqual({ kind: "registered", row });
  await expect(disablePush("user", other.id)).rejects.toThrow();
  expect(removeDevice).not.toHaveBeenCalled();
  await disablePush("user", row.id);
  expect(f.sub.unsubscribe).toHaveBeenCalledOnce();
  expect(removeDevice).toHaveBeenCalledWith(row.id);
  expect(await subscriptions()).toEqual([other]);
  expect(await f.observe()).toEqual({ kind: "off" });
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

it("recovers an applied POST with a failed receipt write by its same browser endpoint", async () => {
  const f = install();
  const write = Storage.prototype.setItem;
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (JSON.parse(value).phase === "registered")
      throw new DOMException("full", "QuotaExceededError");
    write.call(this, key, value);
  });
  await expect(enablePush("user")).rejects.toThrow("full");
  expect(await subscriptions()).toEqual([other, row]);
  // No in-memory receipt is needed after the storage failure / revisit.
  expect(await f.observe()).toEqual({ kind: "unknown", recoverable: true });
  storage.mockRestore();
  await reconcilePush("user");
  expect(registerDevice).toHaveBeenCalledTimes(2);
  expect(registerDevice).toHaveBeenLastCalledWith(
    expect.objectContaining({ endpoint: f.sub.endpoint }),
  );
  expect(await f.observe()).toEqual({ kind: "registered", row });
  await disablePush("user", row.id);
  expect(await subscriptions()).toEqual([other]);
});

it("recovers a POST applied before the response was lost without creating a second row", async () => {
  const f = install();
  vi.mocked(registerDevice).mockImplementationOnce(async () => {
    f.applyPost();
    throw new Error("response lost");
  });
  await expect(enablePush("user")).rejects.toThrow("response lost");
  expect(await subscriptions()).toEqual([other, row]);
  expect(await f.observe()).toEqual({ kind: "unknown", recoverable: true });
  await reconcilePush("user");
  expect(f.manager.subscribe).toHaveBeenCalledOnce();
  expect(await f.observe()).toEqual({ kind: "registered", row });
  expect(await subscriptions()).toEqual([other, row]);
});

it.each([false, true])(
  "resumes removal after browser unsubscribe and DELETE response failure (applied=%s)",
  async (applied) => {
    const f = install();
    await enablePush("user");
    vi.mocked(removeDevice).mockImplementationOnce(async (id) => {
      if (applied) f.applyDelete(id);
      throw new Error("response lost");
    });
    await expect(disablePush("user", row.id)).rejects.toThrow("response lost");
    expect(f.sub.unsubscribe).toHaveBeenCalledOnce();
    expect(await f.observe()).toEqual({ kind: "cleanup", id: row.id });
    // Another browser subscription appears; its exact identity is not the old receipt.
    f.newSubscription();
    expect(await f.observe()).toEqual({ kind: "cleanup", id: row.id });
    await expect(enablePush("user")).rejects.toThrow("reconciliation");
    await disablePush("user", row.id);
    expect(f.newSub.unsubscribe).not.toHaveBeenCalled();
    expect(vi.mocked(removeDevice).mock.calls.every(([id]) => id === row.id)).toBe(true);
    expect(await subscriptions()).toEqual([other, newer]);
    expect(await f.observe()).toEqual({ kind: "unknown", recoverable: true });
    expect(f.manager.subscribe).toHaveBeenCalledOnce();
  },
);

it("can clean the uncertain endpoint even while saving the full ID continues to fail", async () => {
  const f = install();
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (JSON.parse(value).id) throw new DOMException("full", "QuotaExceededError");
    write.call(this, key, value);
  });
  await expect(enablePush("user")).rejects.toThrow("full");
  vi.mocked(removeDevice).mockRejectedValueOnce(new Error("DELETE not applied"));
  await expect(reconcileAndDisablePush("user")).rejects.toThrow("DELETE not applied");
  expect(f.sub.unsubscribe).not.toHaveBeenCalled();
  expect(await f.observe()).toEqual({ kind: "unknown", recoverable: true });
  await reconcileAndDisablePush("user");
  expect(f.sub.unsubscribe).toHaveBeenCalledOnce();
  expect(await subscriptions()).toEqual([other]);
  expect(await f.observe()).toEqual({ kind: "off" });
});

it("does not guess an old server row when the uncertain endpoint itself has disappeared", async () => {
  const f = install();
  vi.mocked(registerDevice).mockImplementationOnce(async () => {
    f.applyPost();
    throw new Error("response lost");
  });
  await expect(enablePush("user")).rejects.toThrow("response lost");
  f.newSubscription();
  expect(await f.observe()).toEqual({ kind: "unknown", recoverable: false });
  await expect(reconcileAndDisablePush("user")).rejects.toThrow("not reconcilable");
  expect(removeDevice).not.toHaveBeenCalled();
  expect(registerDevice).toHaveBeenCalledOnce();
  expect(f.newSub.unsubscribe).not.toHaveBeenCalled();
  expect(await subscriptions()).toEqual([other, row, newer]);
});
