import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
let now = Date.now();
let timer: number | undefined;

function tick() {
  now = Date.now();
  for (const notify of listeners) notify();
}

function stop() {
  if (timer === undefined) return;
  window.clearInterval(timer);
  timer = undefined;
}

function syncVisibility() {
  if (document.visibilityState === "hidden") {
    stop();
  } else if (timer === undefined && listeners.size > 0) {
    timer = window.setInterval(tick, 1000);
    tick(); // Catch up immediately on first subscription or foregrounding.
  }
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    document.addEventListener("visibilitychange", syncVisibility);
    syncVisibility();
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) {
      stop();
      document.removeEventListener("visibilitychange", syncVisibility);
    }
  };
}

const idle = () => () => undefined;
const snapshot = () => now;
const serverSnapshot = () => 0;

export function useSharedClock(enabled = true) {
  return useSyncExternalStore(enabled ? subscribe : idle, snapshot, serverSnapshot);
}
