// Test-environment Web Locks (review round 8, item 10-A): production
// code no longer falls back to a per-tab chain when Web Locks is
// unavailable — allocation of the shared causal counter FAILS instead,
// because monotonicity cannot be guaranteed. Tests that premise normal
// allocation/publication must therefore provide a shared lock manager
// explicitly. This helper installs a serial (FIFO, per name) lock
// manager on window.navigator, standing in for the browser's cross-tab
// Web Locks API within the test's single realm.

type LockCallback = () => unknown;

export function installSerialLocks(): void {
  const tails = new Map<string, Promise<unknown>>();
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request: (name: string, callback: LockCallback) => {
        const previous = tails.get(name) ?? Promise.resolve();
        const run = previous.then(callback, callback);
        tails.set(
          name,
          run.then(
            () => undefined,
            () => undefined,
          ),
        );
        return run;
      },
    },
  });
}

export function uninstallLocks(): void {
  Reflect.deleteProperty(window.navigator, "locks");
}

/** A lock manager that rejects EVERY request (round 8, item 10-A). */
export function installRejectingLocks(): void {
  const error = Object.assign(new Error("lock unavailable"), { name: "SecurityError" });
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: () => Promise.reject(error) },
  });
}
