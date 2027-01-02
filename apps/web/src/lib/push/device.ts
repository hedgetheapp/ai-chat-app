import type { PushSubscriptionResponse } from "@ai-chat-app/shared";
import { registerDevice, removeDevice } from "../../settings/notifications-api";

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

// Persist only the opaque server receipt, never the endpoint or its keys. Device labels
// are for display, not identity. POST is idempotent for this user's exact endpoint.
const storageKey = (user: string) => `push:receipt:${encodeURIComponent(user)}`;
function receipt(user: string): { id: string; fingerprint: string } | null {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(user)) ?? "null");
    return value && typeof value.id === "string" && typeof value.fingerprint === "string"
      ? value
      : null;
  } catch {
    return null;
  }
}
async function fingerprint(endpoint: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}
export function ownDevice(user: string, rows: PushSubscriptionResponse[]) {
  try {
    const id = receipt(user)?.id;
    return rows.find((r) => r.channel === "web_push" && r.id === id) ?? null;
  } catch {
    return null;
  }
}

export async function currentDevice(user: string, rows: PushSubscriptionResponse[]) {
  const row = ownDevice(user, rows);
  if (!row || typeof Notification === "undefined" || Notification.permission !== "granted")
    return null;
  const saved = receipt(user);
  if (!saved || saved.id !== row.id) return null;
  const reg = await navigator.serviceWorker?.getRegistration("/push/");
  if (reg?.active?.scriptURL !== new URL("/sw-push.js", location.origin).href) return null;
  const sub = await reg.pushManager.getSubscription();
  return sub && (await fingerprint(sub.endpoint)) === saved.fingerprint ? row : null;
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

export async function enablePush(user: string) {
  const key = keyBytes();
  if (!canEnablePush() || !key) throw new Error("Push unavailable");
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Permission denied");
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
  const subscription =
    (await manager.getSubscription()) ??
    (await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) throw new Error("Incomplete subscription");
  const hash = await fingerprint(endpoint);
  const row = await registerDevice({
    channel: "web_push",
    endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    device_label: label(),
  });
  if (row.channel !== "web_push") throw new Error("Invalid receipt");
  localStorage.setItem(storageKey(user), JSON.stringify({ id: row.id, fingerprint: hash }));
  return row;
}

export async function disablePush(user: string, row: PushSubscriptionResponse) {
  const saved = receipt(user);
  if (row.channel !== "web_push" || !saved || saved.id !== row.id)
    throw new Error("Device changed");
  // Never cancel a newer/unrelated browser subscription. Keep the receipt until
  // DELETE succeeds so that a failed remote cleanup can be retried by ID.
  const registration = await navigator.serviceWorker?.getRegistration("/push/");
  if (registration?.active?.scriptURL === new URL("/sw-push.js", location.origin).href) {
    const current = await registration.pushManager.getSubscription();
    if (
      current &&
      (await fingerprint(current.endpoint)) === saved.fingerprint &&
      !(await current.unsubscribe())
    ) {
      throw new Error("Browser unsubscribe failed");
    }
  }
  await removeDevice(row.id);
  if (receipt(user)?.id === row.id) localStorage.removeItem(storageKey(user));
}
