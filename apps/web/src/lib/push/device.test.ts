import { createHash, webcrypto } from "node:crypto";
import type {
  PushFenceBegin,
  PushFenceGuard,
  PushFingerprintLookupResponse,
  PushSubscriptionInput,
  PushSubscriptionResponse,
} from "@ai-chat-app/shared";
import { afterEach, expect, it, vi } from "vitest";
import {
  beginDeviceFence,
  finishDeviceFence,
  lookupDevice,
  preferences,
  registerDevice,
  removeDevice,
  resumeDeviceFence,
  subscriptions,
} from "../../settings/notifications-api";
import {
  canEnablePush,
  currentDevice,
  disablePush,
  discardClosedReceipt,
  enablePush,
  reconcileAndDisablePush,
  reconcilePush,
  resumeClosingPush,
} from "./device";

vi.mock("../../settings/notifications-api", () => ({
  registerDevice: vi.fn(),
  removeDevice: vi.fn(),
  subscriptions: vi.fn(),
  lookupDevice: vi.fn(),
  preferences: vi.fn(),
  beginDeviceFence: vi.fn(),
  resumeDeviceFence: vi.fn(),
  finishDeviceFence: vi.fn(),
}));

const row: PushSubscriptionResponse = {
  id: "this-id",
  channel: "web_push",
  device_label: "ブラウザ",
  created_at: "2027-01-01T00:00:00Z",
  last_used_at: null,
};
const other = { ...row, id: "other-id" };
const newer = { ...row, id: "new-id" };
const fpOf = (endpoint: string) => createHash("sha256").update(endpoint, "utf8").digest("hex");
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
  const rows = new Map<string, PushSubscriptionResponse>([
    ["https://example.invalid/push/other", other],
  ]);
  const fences = new Map<
    string,
    { generation: number; phase: "ready" | "closing"; token: string }
  >();
  const epoch = (fp: string) =>
    fences.get(fp) ?? { generation: 0, phase: "ready" as const, token: "" };
  const match = (fp: string): PushFingerprintLookupResponse => {
    const { generation, phase } = epoch(fp);
    const matches = [...rows].filter(([endpoint]) => fpOf(endpoint) === fp);
    const [first] = matches;
    return matches.length > 1
      ? { status: "ambiguous", generation, phase }
      : first
        ? { status: "matched", id: first[1].id, generation, phase }
        : { status: "missing", generation, phase };
  };
  const guardValid = (guard: PushFenceGuard) => {
    const current = epoch(guard.fingerprint);
    return current.generation === guard.generation && current.token === guard.token;
  };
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
  const applyPost = (input: PushSubscriptionInput) => {
    const fence = epoch(fpOf(input.endpoint));
    if (
      input.channel !== "web_push" ||
      fence.phase !== "ready" ||
      (input.fence_generation ?? 0) !== fence.generation
    )
      throw new Error("stale generation");
    const next = rows.get(input.endpoint) ?? (input.endpoint === sub.endpoint ? row : newer);
    rows.set(input.endpoint, next);
    return next;
  };
  const applyDelete = (id: string, guard: PushFenceGuard) => {
    if (!guardValid(guard) || epoch(guard.fingerprint).phase !== "closing")
      throw new Error("stale guard");
    const m = match(guard.fingerprint);
    if (m.status !== "matched" || m.id !== id) throw new Error("wrong identity");
    for (const [ep, candidate] of rows)
      if (candidate.id === id && fpOf(ep) === guard.fingerprint) rows.delete(ep);
  };
  vi.mocked(subscriptions).mockImplementation(async () => [...rows.values()]);
  vi.mocked(preferences).mockResolvedValue({
    user_id: "user",
    updated_at: row.created_at,
    timezone: "Asia/Tokyo",
    quiet_hours_enabled: false,
    quiet_start_hhmm: "23:00",
    quiet_end_hhmm: "07:00",
    notify_approval_waiting: true,
    notify_critical_error: true,
  });
  vi.mocked(lookupDevice).mockImplementation(async (fp) => match(fp));
  vi.mocked(beginDeviceFence).mockImplementation(async (input: PushFenceBegin) => {
    const old = epoch(input.fingerprint);
    const generation = input.expected_generation + 1;
    if (old.generation === generation && old.token === input.token)
      return { generation, phase: old.phase };
    if (
      old.phase !== "ready" ||
      old.generation !== input.expected_generation ||
      match(input.fingerprint).status === "ambiguous"
    )
      throw new Error("stale fence");
    fences.set(input.fingerprint, { generation, phase: "closing", token: input.token });
    return { generation, phase: "closing" };
  });
  vi.mocked(finishDeviceFence).mockImplementation(async (guard) => {
    const old = epoch(guard.fingerprint);
    if (
      !guardValid(guard) ||
      (old.phase === "closing" && match(guard.fingerprint).status !== "missing")
    )
      throw new Error("incomplete fence");
    fences.set(guard.fingerprint, { ...old, phase: "ready" });
    return { generation: guard.generation, phase: "ready" };
  });
  vi.mocked(resumeDeviceFence).mockImplementation(async (input) => {
    const current = epoch(input.fingerprint);
    const matched = match(input.fingerprint);
    if (
      current.phase !== "closing" ||
      current.generation !== input.generation ||
      matched.status !== "matched" ||
      matched.id !== input.id
    )
      throw new Error("wrong identity");
    return { fingerprint: input.fingerprint, generation: input.generation, token: current.token };
  });
  vi.mocked(registerDevice).mockImplementation(async (input) => applyPost(input));
  vi.mocked(removeDevice).mockImplementation(async (id, guard) => {
    applyDelete(id, guard);
  });
  return {
    sub,
    newSub,
    manager,
    applyPost,
    applyDelete,
    epoch,
    match,
    newSubscription: () => {
      current = newSub;
      rows.set(newSub.endpoint, newer);
    },
    vanish: () => {
      current = null;
    },
    externalDelete: () => {
      const fp = fpOf(sub.endpoint);
      rows.delete(sub.endpoint);
      fences.set(fp, {
        generation: epoch(fp).generation + 1,
        phase: "ready",
        token: crypto.randomUUID(),
      });
    },
    observe: async () => currentDevice("user", await subscriptions()),
  };
}

it("enables only on consent and disables exactly this browser's registered row", async () => {
  const f = install();
  expect(await f.observe()).toEqual({ kind: "off" });
  await enablePush("user");
  expect(registerDevice).toHaveBeenCalledWith(
    expect.objectContaining({ channel: "web_push", endpoint: f.sub.endpoint, fence_generation: 0 }),
  );
  expect(await f.observe()).toEqual({ kind: "registered", row });
  await expect(disablePush("user", other.id)).rejects.toThrow();
  expect(removeDevice).not.toHaveBeenCalled();
  await disablePush("user", row.id);
  expect(f.sub.unsubscribe).toHaveBeenCalledOnce();
  expect(removeDevice).toHaveBeenCalledWith(
    row.id,
    expect.objectContaining({ fingerprint: fpOf(f.sub.endpoint), generation: 1 }),
  );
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
  expect(await f.observe()).toMatchObject({
    kind: "unknown",
    recoverable: true,
    cleanup: true,
    lookup: "matched",
  });
  storage.mockRestore();
  await reconcilePush("user");
  expect(registerDevice).toHaveBeenCalledTimes(2);
  expect(registerDevice).toHaveBeenLastCalledWith(
    expect.objectContaining({ endpoint: f.sub.endpoint, fence_generation: 0 }),
  );
  expect(await f.observe()).toEqual({ kind: "registered", row });
  await disablePush("user", row.id);
  expect(await subscriptions()).toEqual([other]);
});

it("recovers a POST applied before the response was lost without creating a second row", async () => {
  const f = install();
  vi.mocked(registerDevice).mockImplementationOnce(async (input) => {
    f.applyPost(input);
    throw new Error("response lost");
  });
  await expect(enablePush("user")).rejects.toThrow("response lost");
  expect(await subscriptions()).toEqual([other, row]);
  expect(await f.observe()).toMatchObject({
    kind: "unknown",
    recoverable: true,
    cleanup: true,
    lookup: "matched",
  });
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
    vi.mocked(removeDevice).mockImplementationOnce(async (id, guard) => {
      if (applied) f.applyDelete(id, guard);
      throw new Error("response lost");
    });
    await expect(disablePush("user", row.id)).rejects.toThrow("response lost");
    expect(f.sub.unsubscribe).toHaveBeenCalledOnce();
    expect(await f.observe()).toEqual({ kind: "cleanup", id: row.id });
    f.newSubscription();
    expect(await f.observe()).toEqual({ kind: "cleanup", id: row.id });
    await expect(enablePush("user")).rejects.toThrow("reconciliation");
    await disablePush("user", row.id);
    expect(f.newSub.unsubscribe).not.toHaveBeenCalled();
    expect(vi.mocked(removeDevice).mock.calls.every(([id]) => id === row.id)).toBe(true);
    expect(await subscriptions()).toEqual([other, newer]);
    expect(await f.observe()).toMatchObject({ kind: "unknown", recoverable: true });
  },
);

it("cleans the uncertain endpoint even while saving the full ID continues to fail", async () => {
  const f = install();
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (JSON.parse(value).id) throw new DOMException("full", "QuotaExceededError");
    write.call(this, key, value);
  });
  await expect(enablePush("user")).rejects.toThrow("full");
  vi.mocked(removeDevice).mockRejectedValueOnce(new Error("DELETE not applied"));
  await expect(reconcileAndDisablePush("user")).rejects.toThrow("DELETE not applied");
  expect(f.sub.unsubscribe).toHaveBeenCalledOnce();
  expect(await f.observe()).toMatchObject({ kind: "cleanup" });
  await reconcileAndDisablePush("user");
  expect(await subscriptions()).toEqual([other]);
  expect(await f.observe()).toEqual({ kind: "off" });
});

it.each(["replacement", "vanished"] as const)(
  "A-a: locates and removes the old endpoint after response loss and %s",
  async (mode) => {
    const f = install();
    vi.mocked(registerDevice).mockImplementationOnce(async (input) => {
      f.applyPost(input);
      throw new Error("response lost");
    });
    await expect(enablePush("user")).rejects.toThrow("response lost");
    if (mode === "replacement") f.newSubscription();
    else f.vanish();
    expect(await f.observe()).toMatchObject({
      kind: "unknown",
      recoverable: false,
      cleanup: true,
      lookup: "matched",
    });
    await reconcileAndDisablePush("user");
    expect(removeDevice).toHaveBeenCalledWith(
      row.id,
      expect.objectContaining({ fingerprint: fpOf(f.sub.endpoint), generation: 1 }),
    );
    expect(f.newSub.unsubscribe).not.toHaveBeenCalled();
    expect(registerDevice).toHaveBeenCalledTimes(1);
    if (mode === "replacement") {
      expect(await subscriptions()).toEqual([other, newer]);
      expect(await f.observe()).toMatchObject({ kind: "unknown", recoverable: true });
      await reconcilePush("user");
      expect(await f.observe()).toEqual({ kind: "registered", row: newer });
      await disablePush("user", newer.id);
    } else {
      expect(await subscriptions()).toEqual([other]);
      expect(await f.observe()).toEqual({ kind: "off" });
      await enablePush("user");
      expect(registerDevice).toHaveBeenLastCalledWith(
        expect.objectContaining({ fence_generation: 1 }),
      );
      await disablePush("user", row.id);
    }
    expect(await subscriptions()).toEqual([other]);
    expect(await f.observe()).toEqual({ kind: "off" });
  },
);

it.each([false, true])(
  "A-b: re-entry completes removal while POST is outstanding (applied=%s)",
  async (applied) => {
    const f = install();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => {
      enter = r;
    });
    const delayed = new Promise<void>((r) => {
      release = r;
    });
    vi.mocked(registerDevice).mockImplementationOnce(async (input) => {
      const early = applied ? f.applyPost(input) : null;
      enter();
      await delayed;
      return early ?? f.applyPost(input);
    });
    const original = enablePush("user");
    await entered;
    try {
      expect(await f.observe()).toMatchObject({
        kind: "unknown",
        cleanup: true,
        lookup: applied ? "matched" : "missing",
      });
      await reconcileAndDisablePush("user");
      expect(await f.observe()).toEqual({ kind: "off" });
      expect(await subscriptions()).toEqual([other]);
      expect(f.epoch(fpOf(f.sub.endpoint))).toMatchObject({ generation: 1, phase: "ready" });
      if (!applied) expect(removeDevice).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await expect(original).rejects.toThrow(applied ? "Device changed" : "stale generation");
    expect(await subscriptions()).toEqual([other]);
    expect(await f.observe()).toEqual({ kind: "off" });
    expect(localStorage.getItem("push:receipt:user")).toBeNull();
  },
);

it("ambiguous lookup does not fence, delete, post, or unsubscribe", async () => {
  const f = install();
  vi.mocked(registerDevice).mockRejectedValueOnce(new Error("response lost"));
  await expect(enablePush("user")).rejects.toThrow("response lost");
  f.newSubscription();
  vi.mocked(lookupDevice).mockResolvedValue({ status: "ambiguous", generation: 0, phase: "ready" });
  expect(await f.observe()).toMatchObject({
    kind: "unknown",
    recoverable: false,
    cleanup: false,
    lookup: "ambiguous",
  });
  await expect(reconcileAndDisablePush("user")).rejects.toThrow("Ambiguous");
  expect(beginDeviceFence).not.toHaveBeenCalled();
  expect(removeDevice).not.toHaveBeenCalled();
  expect(f.newSub.unsubscribe).not.toHaveBeenCalled();
  expect(registerDevice).toHaveBeenCalledOnce();
});

it("does not guess any server row if the receipt and browser endpoint are both missing", async () => {
  const f = install();
  await enablePush("user");
  localStorage.clear();
  f.vanish();
  await expect(reconcileAndDisablePush("user")).rejects.toThrow("identity missing");
  expect(beginDeviceFence).not.toHaveBeenCalled();
  expect(removeDevice).not.toHaveBeenCalled();
  expect(await subscriptions()).toEqual([other, row]);
});

it("does not let an old action still awaiting its initial lookup adopt the new post-removal epoch", async () => {
  const f = install();
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const delayed = new Promise<void>((r) => {
    release = r;
  });
  vi.mocked(lookupDevice).mockImplementationOnce(async (fp) => {
    enter();
    await delayed;
    return f.match(fp);
  });
  const original = enablePush("user");
  await entered;
  try {
    await reconcileAndDisablePush("user");
    expect(await f.observe()).toEqual({ kind: "off" });
  } finally {
    release();
  }
  await expect(original).rejects.toThrow("Device changed");
  expect(registerDevice).not.toHaveBeenCalled();
  expect(await subscriptions()).toEqual([other]);
  expect(localStorage.getItem("push:receipt:user")).toBeNull();
});

it.each([
  { status: "missing", generation: 0, phase: "ready" },
  { status: "missing", generation: 1, phase: "closing" },
  { status: "ambiguous", generation: 1, phase: "ready" },
  { status: "matched", id: "new-generation", generation: 1, phase: "ready" },
  "unavailable",
] satisfies (PushFingerprintLookupResponse | string)[])(
  "G2 rejects discard after the displayed proof becomes insufficient (%j)",
  async (observed) => {
    const f = install();
    vi.mocked(registerDevice).mockImplementationOnce(async (input) => {
      f.applyPost(input);
      throw new Error("lost");
    });
    await expect(enablePush("user")).rejects.toThrow("lost");
    f.externalDelete();
    f.newSubscription();
    const state = await f.observe();
    if (state.kind !== "stale") throw new Error("Expected closed old receipt");
    const saved = localStorage.getItem("push:receipt:user");
    if (typeof observed === "string")
      vi.mocked(lookupDevice).mockRejectedValueOnce(new Error("unavailable"));
    else vi.mocked(lookupDevice).mockResolvedValueOnce(observed);
    await expect(discardClosedReceipt("user", state.proof)).rejects.toThrow();
    expect(localStorage.getItem("push:receipt:user")).toBe(saved);
    expect(f.newSub.unsubscribe).not.toHaveBeenCalled();
    expect(removeDevice).not.toHaveBeenCalled();
    expect(beginDeviceFence).not.toHaveBeenCalled();
    expect(await subscriptions()).toEqual([other, newer]);
  },
);

it("G2 does not discard a ticket with an unverified owner or an ID still in the fresh list", async () => {
  const f = install();
  await enablePush("user");
  f.externalDelete();
  f.vanish();
  const state = await f.observe();
  if (state.kind !== "stale") throw new Error("Expected old registered receipt");
  const saved = localStorage.getItem("push:receipt:user");
  const prefs = await preferences();
  vi.mocked(preferences).mockResolvedValueOnce({ ...prefs, user_id: "different-owner" });
  await expect(discardClosedReceipt("user", state.proof)).rejects.toThrow("User changed");
  vi.mocked(subscriptions).mockResolvedValueOnce([other, row]);
  await expect(discardClosedReceipt("user", state.proof)).rejects.toThrow();
  expect(localStorage.getItem("push:receipt:user")).toBe(saved);
  expect(removeDevice).not.toHaveBeenCalled();
  expect(f.sub.unsubscribe).not.toHaveBeenCalled();
});

it("G2 resumes after a lost recovery response and preserves a browser replacement during recovery", async () => {
  const f = install();
  await enablePush("user");
  const fingerprint = fpOf(f.sub.endpoint);
  const token = crypto.randomUUID();
  await beginDeviceFence({ fingerprint, expected_generation: 0, token });
  localStorage.removeItem("push:receipt:user");
  const state = await f.observe();
  if (state.kind !== "closing") throw new Error("Expected closing identity");
  vi.mocked(resumeDeviceFence).mockRejectedValueOnce(new Error("response lost"));
  await expect(resumeClosingPush("user", state.proof)).rejects.toThrow("response lost");
  expect(localStorage.getItem("push:receipt:user")).toBeNull();
  expect(f.epoch(fingerprint)).toEqual({ generation: 1, phase: "closing", token });
  expect(await subscriptions()).toEqual([other, row]);
  expect(f.sub.unsubscribe).not.toHaveBeenCalled();
  expect(removeDevice).not.toHaveBeenCalled();
  vi.mocked(resumeDeviceFence).mockImplementationOnce(async () => {
    f.newSubscription();
    return { fingerprint, generation: 1, token };
  });
  await resumeClosingPush("user", state.proof);
  expect(f.sub.unsubscribe).not.toHaveBeenCalled();
  expect(f.newSub.unsubscribe).not.toHaveBeenCalled();
  expect(removeDevice).toHaveBeenCalledWith(row.id, { fingerprint, generation: 1, token });
  expect(await subscriptions()).toEqual([other, newer]);
  expect(f.epoch(fingerprint)).toEqual({ generation: 1, phase: "ready", token });
  expect(await f.observe()).toMatchObject({ kind: "unknown", recoverable: true });
  await reconcilePush("user");
  expect(await f.observe()).toEqual({ kind: "registered", row: newer });
});

it("G2 requires the same current browser fingerprint and closing ID again before recovery", async () => {
  const f = install();
  await enablePush("user");
  const fingerprint = fpOf(f.sub.endpoint);
  await beginDeviceFence({ fingerprint, expected_generation: 0, token: crypto.randomUUID() });
  localStorage.removeItem("push:receipt:user");
  const state = await f.observe();
  if (state.kind !== "closing") throw new Error("Expected closing identity");
  vi.mocked(lookupDevice).mockResolvedValueOnce({
    status: "ambiguous",
    generation: 1,
    phase: "closing",
  });
  await expect(resumeClosingPush("user", state.proof)).rejects.toThrow();
  f.newSubscription();
  await expect(resumeClosingPush("user", state.proof)).rejects.toThrow("Device changed");
  expect(resumeDeviceFence).not.toHaveBeenCalled();
  expect(removeDevice).not.toHaveBeenCalled();
  expect(f.sub.unsubscribe).not.toHaveBeenCalled();
  expect(f.newSub.unsubscribe).not.toHaveBeenCalled();
  expect(await subscriptions()).toEqual([other, row, newer]);
});
