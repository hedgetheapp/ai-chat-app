import type {
  PushFenceGuard,
  PushFenceResume,
  PushFingerprintLookupResponse,
  PushSubscriptionResponse,
} from "@ai-chat-app/shared";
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

// Every registration carries the server's epoch observed BEFORE its POST.
// The pending identity is durable before any request can create a row.
type Receipt = {
  phase: "registering" | "registered" | "removing";
  fingerprint: string;
  generation: number;
  id?: string;
  revokeToken?: string;
};
type LookupStatus = PushFingerprintLookupResponse["status"] | "unavailable";
type StaleProof = {
  phase: "registering" | "registered";
  fingerprint: string;
  generation: number;
  id?: string;
  readyGeneration: number;
};
export type DeviceState =
  | { kind: "off" }
  | { kind: "registered"; row: PushSubscriptionResponse }
  | { kind: "unknown"; recoverable: boolean; cleanup?: boolean; lookup?: LookupStatus }
  | { kind: "stale"; proof: StaleProof }
  | { kind: "closing"; proof: PushFenceResume }
  | { kind: "cleanup"; id?: string };

const storageKey = (user: string) => `push:receipt:${encodeURIComponent(user)}`;
// A local action nonce also covers the window BEFORE a POST has acquired its
// server generation. It contains no receipt ID or endpoint, and intentionally
// survives ticket removal so an old async action cannot adopt a newer epoch.
const actionKey = (user: string) => `push:action:${encodeURIComponent(user)}`;
function requireAction(user: string, action: string) {
  if (localStorage.getItem(actionKey(user)) !== action) throw new Error("Device changed");
}
function startAction(user: string) {
  const action = JSON.stringify({ nonce: crypto.randomUUID() });
  localStorage.setItem(actionKey(user), action);
  requireAction(user, action);
  return action;
}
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
  const phase = "phase" in value ? value.phase : "registered";
  // Previous clients did not send a generation; they belong to epoch zero.
  const generation = "generation" in value ? value.generation : 0;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)
    throw new Error("Invalid generation");
  const revokeToken = "revokeToken" in value ? value.revokeToken : undefined;
  if (revokeToken !== undefined && (typeof revokeToken !== "string" || phase !== "removing"))
    throw new Error("Invalid revocation receipt");
  if (
    (phase === "registering" && !id) ||
    (phase === "registered" && id) ||
    (phase === "removing" && (id || revokeToken))
  ) {
    return { phase, fingerprint: value.fingerprint, generation, id, revokeToken };
  }
  throw new Error("Invalid receipt");
}

function same(a: Receipt | null, b: Receipt | null) {
  return a === null || b === null
    ? a === b
    : a.phase === b.phase &&
        a.fingerprint === b.fingerprint &&
        a.generation === b.generation &&
        a.id === b.id &&
        a.revokeToken === b.revokeToken;
}
function requireSame(user: string, expected: Receipt | null) {
  if (!same(receipt(user), expected)) throw new Error("Device changed");
}
function save(user: string, value: Receipt) {
  localStorage.setItem(storageKey(user), JSON.stringify(value));
  requireSame(user, value);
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

function closedReceipt(
  saved: Receipt,
  observed: PushFingerprintLookupResponse,
  rows: PushSubscriptionResponse[],
): StaleProof | null {
  if (
    saved.phase === "removing" ||
    observed.status !== "missing" ||
    observed.phase !== "ready" ||
    observed.generation <= saved.generation ||
    (saved.id && rows.some((row) => row.id === saved.id))
  )
    return null;
  return {
    phase: saved.phase,
    fingerprint: saved.fingerprint,
    generation: saved.generation,
    id: saved.id,
    readyGeneration: observed.generation,
  };
}

async function uncertain(
  user: string,
  saved: Receipt | null,
  hash: string,
  rows: PushSubscriptionResponse[],
): Promise<DeviceState> {
  const observed = await lookupDevice(saved?.fingerprint ?? hash);
  requireSame(user, saved);
  if (saved) {
    const proof = closedReceipt(saved, observed, rows);
    if (proof) return { kind: "stale", proof };
  } else if (
    hash &&
    observed.status === "matched" &&
    observed.phase === "closing" &&
    observed.generation > 0 &&
    rows.some((row) => row.channel === "web_push" && row.id === observed.id)
  ) {
    return {
      kind: "closing",
      proof: { fingerprint: hash, generation: observed.generation, id: observed.id },
    };
  }
  const usable =
    observed.status !== "ambiguous" &&
    observed.phase === "ready" &&
    (!saved || saved.generation === observed.generation);
  return {
    kind: "unknown",
    recoverable:
      usable &&
      (!saved || saved.fingerprint === hash) &&
      Boolean(hash) &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted",
    cleanup: usable,
    lookup: observed.status,
  };
}

export async function currentDevice(
  user: string,
  rows: PushSubscriptionResponse[],
): Promise<DeviceState> {
  try {
    const saved = receipt(user);
    // An unfinished removal is not OFF, even if its row or browser key is gone.
    if (saved?.phase === "removing") return { kind: "cleanup", id: saved.id };
    const sub = await browserSubscription();
    const hash = sub ? await fingerprint(sub.endpoint) : "";
    if (saved?.phase === "registering") return await uncertain(user, saved, hash, rows);
    if (saved?.id) {
      const row = rows.find((r) => r.channel === "web_push" && r.id === saved.id);
      if (
        row &&
        hash === saved.fingerprint &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      )
        return { kind: "registered", row };
      if (!row) {
        const observed = await lookupDevice(saved.fingerprint);
        requireSame(user, saved);
        const proof = closedReceipt(saved, observed, rows);
        if (proof) return { kind: "stale", proof };
        if (
          observed.generation !== saved.generation ||
          observed.phase !== "ready" ||
          observed.status === "ambiguous"
        )
          return { kind: "unknown", recoverable: false, cleanup: false, lookup: observed.status };
      }
      // A known generation is closed explicitly even if both copies appear absent.
      return { kind: "cleanup", id: saved.id };
    }
    if (sub) return await uncertain(user, null, hash, rows);
    return { kind: "off" };
  } catch {
    return { kind: "unknown", recoverable: false, cleanup: false, lookup: "unavailable" };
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

async function postSubscription(user: string, subscription: PushSubscription, action: string) {
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || endpoint !== subscription.endpoint || !keys?.p256dh || !keys.auth)
    throw new Error("Incomplete subscription");
  const hash = await fingerprint(endpoint);
  requireAction(user, action);
  const previous = receipt(user);
  if (previous && (previous.phase !== "registering" || previous.fingerprint !== hash))
    throw new Error("Previous operation needs reconciliation");
  const observed = await lookupDevice(hash);
  requireAction(user, action);
  requireSame(user, previous);
  if (
    observed.phase !== "ready" ||
    observed.status === "ambiguous" ||
    (previous && observed.generation !== previous.generation)
  )
    throw new Error("Registration generation changed");
  const pending: Receipt = previous ?? {
    phase: "registering",
    fingerprint: hash,
    generation: observed.generation,
  };
  if (!previous) save(user, pending);
  const row = await registerDevice({
    channel: "web_push",
    endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    device_label: label(),
    fence_generation: pending.generation,
  });
  if (row.channel !== "web_push") throw new Error("Invalid receipt");
  // A delayed response must not recreate an old local receipt after removal or
  // after a newer browser registration has started.
  requireAction(user, action);
  requireSame(user, pending);
  save(user, { ...pending, phase: "registered", id: row.id });
  return row;
}

export async function enablePush(user: string) {
  const key = keyBytes();
  if (!canEnablePush() || !key) throw new Error("Push unavailable");
  const action = startAction(user);
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Permission denied");
  const rows = await subscriptions();
  if ((await currentDevice(user, rows)).kind !== "off")
    throw new Error("Device needs reconciliation");
  requireAction(user, action);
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
  requireAction(user, action);
  return postSubscription(
    user,
    await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key }),
    action,
  );
}

export async function reconcilePush(user: string) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted")
    throw new Error("Permission denied");
  const action = startAction(user);
  const state = await currentDevice(user, await subscriptions());
  if (state.kind !== "unknown" || !state.recoverable) throw new Error("Device is not reconcilable");
  const sub = await browserSubscription();
  if (!sub) throw new Error("Device changed");
  return postSubscription(user, sub, action);
}

// The stale proof only authorizes discarding ONE local ticket, not a browser
// subscription or server row. Check the owner and the exact displayed ticket
// again, then re-read the old fingerprint and (if known) the old ID.
export async function discardClosedReceipt(user: string, proof: StaleProof) {
  const action = startAction(user);
  const expected: Receipt = {
    phase: proof.phase,
    fingerprint: proof.fingerprint,
    generation: proof.generation,
    id: proof.id,
  };
  requireSame(user, expected);
  if ((await preferences()).user_id !== user) throw new Error("User changed");
  const rows = await subscriptions();
  const observed = await lookupDevice(proof.fingerprint);
  requireAction(user, action);
  requireSame(user, expected);
  const confirmed = closedReceipt(expected, observed, rows);
  if (!confirmed || confirmed.readyGeneration !== proof.readyGeneration)
    throw new Error("Closed-device proof changed");
  localStorage.removeItem(storageKey(user));
}

// Recovery of a lost local removal ticket is explicit and is possible only
// while the browser endpoint and the owner's exact closing ID still agree.
// Obtain the existing guard (no mutation), persist it, then use the very
// same guarded removal path. If the response/write fails, the browser/row
// have not been touched and the proof can be fetched again.
export async function resumeClosingPush(user: string, proof: PushFenceResume) {
  const action = startAction(user);
  requireSame(user, null);
  if ((await preferences()).user_id !== user) throw new Error("User changed");
  const current = await browserSubscription();
  if (!current || (await fingerprint(current.endpoint)) !== proof.fingerprint)
    throw new Error("Device changed");
  const rows = await subscriptions();
  const observed = await lookupDevice(proof.fingerprint);
  requireAction(user, action);
  requireSame(user, null);
  if (
    observed.phase !== "closing" ||
    observed.generation !== proof.generation ||
    observed.generation < 1 ||
    observed.status !== "matched" ||
    observed.id !== proof.id ||
    !rows.some((row) => row.channel === "web_push" && row.id === proof.id)
  )
    throw new Error("Closing-device proof changed");
  const guard = await resumeDeviceFence(proof);
  requireAction(user, action);
  requireSame(user, null);
  if (guard.fingerprint !== proof.fingerprint || guard.generation !== proof.generation)
    throw new Error("Closing-device proof changed");
  const saved: Receipt = {
    phase: "removing",
    fingerprint: proof.fingerprint,
    generation: proof.generation - 1,
    id: proof.id,
    revokeToken: guard.token,
  };
  save(user, saved);
  return cleanup(user, saved);
}

async function unsubscribeMatching(hash: string, user: string, action: string) {
  const current = await browserSubscription();
  if (!current || (await fingerprint(current.endpoint)) !== hash) return;
  requireAction(user, action);
  if (!(await current.unsubscribe())) {
    const remaining = await browserSubscription();
    if (remaining && (await fingerprint(remaining.endpoint)) === hash)
      throw new Error("Browser unsubscribe failed");
  }
}

async function cleanup(user: string, original: Receipt | null, createFromBrowser = false) {
  const action = startAction(user);
  let saved = original;
  if (!saved) {
    if (!createFromBrowser) throw new Error("Device identity missing");
    const sub = await browserSubscription();
    if (!sub) throw new Error("Device identity missing");
    const hash = await fingerprint(sub.endpoint);
    const observed = await lookupDevice(hash);
    requireAction(user, action);
    requireSame(user, null);
    if (observed.status === "ambiguous" || observed.phase !== "ready")
      throw new Error("Ambiguous device");
    saved = { phase: "registering", fingerprint: hash, generation: observed.generation };
  }

  let removing = saved;
  if (saved.phase !== "removing" || !saved.revokeToken) {
    const observed = await lookupDevice(saved.fingerprint);
    requireAction(user, action);
    requireSame(user, original);
    if (
      observed.status === "ambiguous" ||
      observed.phase !== "ready" ||
      observed.generation !== saved.generation ||
      (saved.id && observed.status === "matched" && observed.id !== saved.id)
    )
      throw new Error("Ambiguous or changed device");
    // This record precedes the durable server fence, including for missing rows.
    // A failed local write prevents revocation and browser unsubscribe.
    removing = { ...saved, phase: "removing", revokeToken: crypto.randomUUID() };
    save(user, removing);
  } else {
    requireSame(user, removing);
  }
  if (!removing.revokeToken || removing.generation === Number.MAX_SAFE_INTEGER)
    throw new Error("Invalid revocation");
  const guard: PushFenceGuard = {
    fingerprint: removing.fingerprint,
    generation: removing.generation + 1,
    token: removing.revokeToken,
  };
  const begun = await beginDeviceFence({
    fingerprint: guard.fingerprint,
    expected_generation: removing.generation,
    token: guard.token,
  });
  requireAction(user, action);
  requireSame(user, removing);
  if (begun.generation !== guard.generation) throw new Error("Revocation generation changed");
  if (begun.phase === "closing") {
    // Re-read after closing admission. A formerly missing row might have
    // committed just before the fence; a later old POST cannot commit.
    const match = await lookupDevice(guard.fingerprint);
    requireAction(user, action);
    requireSame(user, removing);
    if (
      match.generation !== guard.generation ||
      match.phase !== "closing" ||
      match.status === "ambiguous" ||
      (removing.id && match.status === "matched" && match.id !== removing.id)
    )
      throw new Error("Ambiguous or changed device");
    // The same endpoint alone can be unsubscribed; preserve a replacement.
    await unsubscribeMatching(guard.fingerprint, user, action);
    requireAction(user, action);
    requireSame(user, removing);
    if (match.status === "matched") await removeDevice(match.id, guard);
    requireAction(user, action);
    requireSame(user, removing);
    const finished = await finishDeviceFence(guard);
    if (finished.generation !== guard.generation || finished.phase !== "ready")
      throw new Error("Revocation incomplete");
  }
  // A ready result for this exact token means a previous completion applied.
  // Do not touch a potentially new registration or browser key in that case.
  requireAction(user, action);
  requireSame(user, removing);
  localStorage.removeItem(storageKey(user));
}

export async function reconcileAndDisablePush(user: string) {
  const saved = receipt(user);
  if (saved?.phase === "registered") throw new Error("Use registered device removal");
  return cleanup(user, saved, true);
}

export async function disablePush(user: string, id: string) {
  const saved = receipt(user);
  if (!saved || saved.id !== id || saved.phase === "registering") throw new Error("Device changed");
  return cleanup(user, saved);
}
