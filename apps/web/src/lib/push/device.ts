import type { PushSubscriptionResponse } from "@ai-chat-app/shared";
import { registerDevice, removeDevice, subscriptions } from "../../settings/notifications-api";

function keyBytes() {
  const value = import.meta.env.VITE_VAPID_PUBLIC_KEY;
  if (typeof value !== "string" || !value) return null;
  try {
    const bytes = Uint8Array.from(atob(value.trim().replace(/-/g, "+").replace(/_/g, "/")), (c) =>
      c.charCodeAt(0),
    );
    return bytes.length === 65 && bytes[0] === 4 ? bytes : null;
  } catch {
    return null;
  }
}

export function canEnablePush() {
  return Boolean(
    keyBytes() &&
      window.isSecureContext &&
      "Notification" in window &&
      "PushManager" in window &&
      "serviceWorker" in navigator,
  );
}

// A pending registration is durable before any POST. An old registration's
// ID remains durable until both sides of its removal have been confirmed.
type Receipt = {
  phase: "registering" | "registered" | "removing";
  fingerprint: string;
  id?: string;
};
export type DeviceState =
  | { kind: "off" }
  | { kind: "registered"; row: PushSubscriptionResponse }
  | { kind: "unknown"; recoverable: boolean }
  | { kind: "cleanup"; id: string };

const storageKey = (user: string) => `push:receipt:${encodeURIComponent(user)}`;
function receipt(user: string): Receipt | null {
  const raw = localStorage.getItem(storageKey(user));
  if (raw === null) return null;
  const value: unknown = JSON.parse(raw);
  if (
    !value ||
    typeof value !== "object" ||
    !("fingerprint" in value) ||
    typeof value.fingerprint !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.fingerprint)
  )
    throw new Error("Invalid receipt");
  const id = "id" in value && typeof value.id === "string" && value.id ? value.id : undefined;
  // Migrate the previous shape {id,fingerprint} without changing its identity.
  const phase = "phase" in value ? value.phase : "registered";
  if (phase === "registering" && id === undefined) return { phase, fingerprint: value.fingerprint };
  if ((phase === "registered" || phase === "removing") && id)
    return { phase, id, fingerprint: value.fingerprint };
  throw new Error("Invalid receipt");
}
function save(user: string, value: Receipt) {
  localStorage.setItem(storageKey(user), JSON.stringify(value));
  const written = receipt(user);
  if (
    written?.phase !== value.phase ||
    written.id !== value.id ||
    written.fingerprint !== value.fingerprint
  )
    throw new Error("Receipt save uncertain");
}
async function fingerprint(endpoint: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}
async function browserSubscription() {
  const reg = await navigator.serviceWorker?.getRegistration("/push/");
  if (!reg) return null;
  if (reg.active?.scriptURL !== new URL("/sw-push.js", location.origin).href)
    throw new Error("Push registration unavailable");
  return reg.pushManager.getSubscription();
}

export async function currentDevice(
  user: string,
  rows: PushSubscriptionResponse[],
): Promise<DeviceState> {
  try {
    const saved = receipt(user);
    const sub = await browserSubscription();
    const hash = sub ? await fingerprint(sub.endpoint) : null;
    const row = saved?.id
      ? rows.find((r) => r.channel === "web_push" && r.id === saved.id)
      : undefined;
    if (saved?.phase === "removing" && saved.id) return { kind: "cleanup", id: saved.id };
    if (saved?.phase === "registering")
      return { kind: "unknown", recoverable: hash === saved.fingerprint };
    if (saved?.id) {
      if (
        row &&
        hash === saved.fingerprint &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      )
        return { kind: "registered", row };
      // Even with no current subscription, an identified old row remains
      // cleanable. Never choose a different row by label or list position.
      if (row || hash === saved.fingerprint) return { kind: "cleanup", id: saved.id };
    }
    if (sub) return { kind: "unknown", recoverable: true };
    return { kind: "off" };
  } catch {
    // An unreadable receipt/worker is not proof of the OFF state.
    return { kind: "unknown", recoverable: false };
  }
}

function label() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\/|CriOS\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "ブラウザ";
  const os = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad/.test(ua)
      ? "iOS"
      : /Windows/.test(ua)
        ? "Windows"
        : /Macintosh/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return [os, browser].filter(Boolean).join(" ");
}

async function postPending(user: string, subscription: PushSubscription) {
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || endpoint !== subscription.endpoint || !keys?.p256dh || !keys.auth)
    throw new Error("Incomplete subscription");
  const hash = await fingerprint(endpoint);
  // If this write fails, do NOT create a server row. If the POST is applied
  // but its reply or the final receipt is lost, the pending identity survives.
  const saved = receipt(user);
  if (saved?.phase === "removing" || (saved?.phase === "registering" && saved.fingerprint !== hash))
    throw new Error("Previous operation needs reconciliation");
  if (saved?.phase === "registered" && saved.id && saved.fingerprint !== hash) {
    if ((await subscriptions()).some((item) => item.id === saved.id))
      throw new Error("Previous device needs cleanup");
    const latest = receipt(user);
    if (
      latest?.phase !== saved.phase ||
      latest.id !== saved.id ||
      latest.fingerprint !== saved.fingerprint
    )
      throw new Error("Device changed");
  }
  if (saved?.phase !== "registering" || saved.fingerprint !== hash)
    save(user, { phase: "registering", fingerprint: hash });
  const row = await registerDevice({
    channel: "web_push",
    endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    device_label: label(),
  });
  if (row.channel !== "web_push") throw new Error("Invalid receipt");
  return { row, hash };
}
async function postSubscription(user: string, subscription: PushSubscription) {
  const { row, hash } = await postPending(user, subscription);
  save(user, { phase: "registered", fingerprint: hash, id: row.id });
  return row;
}

export async function enablePush(user: string) {
  const key = keyBytes();
  if (!canEnablePush() || !key) throw new Error("Push unavailable");
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Permission denied");
  const rows = await subscriptions();
  if ((await currentDevice(user, rows)).kind !== "off")
    throw new Error("Device needs reconciliation");
  // Narrow registration scope; no fetch interception or page control is needed.
  const registration = await navigator.serviceWorker.register("/sw-push.js", { scope: "/push/" });
  const worker = registration.installing ?? registration.waiting;
  if (!registration.active && worker) {
    await new Promise<void>((resolve, reject) => {
      const changed = () => {
        if (worker.state !== "activated" && worker.state !== "redundant") return;
        worker.removeEventListener("statechange", changed);
        if (worker.state === "activated") resolve();
        else reject(new Error("Worker installation failed"));
      };
      worker.addEventListener("statechange", changed);
      changed();
    });
  }

  const manager = registration.pushManager;
  // A subscription that appeared after the initial read must be reconciled,
  // not overwritten under the assumption that the device is still OFF.
  if (await manager.getSubscription()) throw new Error("Device changed");
  return postSubscription(
    user,
    await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key }),
  );
}

// Explicit user action. W1-2's POST is idempotent for a same-user/channel
// endpoint, so this recovers the opaque row ID without exposing or guessing it.
async function reconcilableSubscription(user: string) {
  const rows = await subscriptions();
  const state = await currentDevice(user, rows);
  if (state.kind !== "unknown" || !state.recoverable) throw new Error("Device is not reconcilable");
  const saved = receipt(user);
  const sub = await browserSubscription();
  if (
    !sub ||
    saved?.phase === "removing" ||
    (saved?.phase === "registering" && (await fingerprint(sub.endpoint)) !== saved.fingerprint)
  )
    throw new Error("Device changed");
  return sub;
}

export async function reconcilePush(user: string) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted")
    throw new Error("Permission denied");
  return postSubscription(user, await reconcilableSubscription(user));
}

async function unsubscribeMatching(hash: string) {
  const current = await browserSubscription();
  if (current && (await fingerprint(current.endpoint)) === hash) {
    if (!(await current.unsubscribe())) {
      const remaining = await browserSubscription();
      if (remaining && (await fingerprint(remaining.endpoint)) === hash)
        throw new Error("Browser unsubscribe failed");
    }
  }
}

// Explicit OFF recovery when the browser identity survives but its receipt
// was lost. If the full receipt cannot be stored, keep the endpoint alive
// until DELETE succeeds, so another attempt can still re-identify the row.
export async function reconcileAndDisablePush(user: string) {
  const sub = await reconcilableSubscription(user);
  const { row, hash } = await postPending(user, sub);
  try {
    save(user, { phase: "removing", id: row.id, fingerprint: hash });
  } catch {
    const saved = receipt(user);
    if (saved?.phase === "removing" && saved.id === row.id && saved.fingerprint === hash) {
      await disablePush(user, row.id);
      return;
    }
    if (saved?.phase !== "registering" || saved.fingerprint !== hash)
      throw new Error("Removal identity changed");
    await removeDevice(row.id);
    const final = receipt(user);
    if (final?.phase !== "registering" || final.fingerprint !== hash)
      throw new Error("Removal identity changed");
    // If this fails, the matching browser endpoint remains available for retry.
    localStorage.removeItem(storageKey(user));
    await unsubscribeMatching(hash);
    return;
  }
  await disablePush(user, row.id);
}

export async function disablePush(user: string, id: string) {
  const saved = receipt(user);
  if (!saved || saved.id !== id || saved.phase === "registering") throw new Error("Device changed");
  const rows = await subscriptions();
  const row = rows.find((r) => r.id === id);
  if (row && row.channel !== "web_push") throw new Error("Device changed");
  // Persist the removal intent before unsubscribe. A failed DELETE can then
  // be retried after reload even if the browser subscription no longer exists.
  const latest = receipt(user);
  if (
    latest?.phase !== saved.phase ||
    latest.id !== saved.id ||
    latest.fingerprint !== saved.fingerprint
  )
    throw new Error("Device changed");
  if (saved.phase !== "removing") save(user, { ...saved, phase: "removing" });
  await unsubscribeMatching(saved.fingerprint);
  // DELETE only the previously verified receipt ID; never delete the current
  // newer subscription's row. 404 is success in the concrete API adapter.
  if (row) await removeDevice(id);
  const final = receipt(user);
  if (final?.phase !== "removing" || final.id !== id || final.fingerprint !== saved.fingerprint)
    throw new Error("Device changed");
  localStorage.removeItem(storageKey(user));
}
