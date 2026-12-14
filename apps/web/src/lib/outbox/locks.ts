export interface LockReleaseHandle {
  release(): void;
}

export interface OutboxLockManager {
  readonly isAvailable: boolean;
  /**
   * 排他ロックを要求する。ロックを取得したら onAcquired を呼び出し、
   * onAcquired が返す Promise が解決するまでロックを保持する。
   * signal が abort された場合、待機中の要求はキャンセルされる。
   */
  requestExclusive(
    lockName: string,
    onAcquired: (releaseSignal: AbortSignal) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void>;
}

interface BrowserLockManagerLike {
  request(
    name: string,
    options: { mode?: "exclusive" | "shared"; signal?: AbortSignal },
    callback: () => Promise<void>,
  ): Promise<void>;
}

function getBrowserLocks(nav?: Navigator): BrowserLockManagerLike | null {
  const target = nav ?? (typeof navigator !== "undefined" ? navigator : undefined);
  if (!target) return null;
  const locks = (target as Navigator & { locks?: BrowserLockManagerLike }).locks;
  if (!locks || typeof locks.request !== "function") {
    return null;
  }
  return locks;
}

/**
 * 本番用 Web Locks 実装。
 * Web Locks API が利用できない環境では isAvailable = false を返す。
 */
export function createWebLockManager(nav?: Navigator): OutboxLockManager {
  const locks = getBrowserLocks(nav);
  if (!locks) {
    return {
      isAvailable: false,
      async requestExclusive() {
        throw new Error("Web Locks API is unavailable");
      },
    };
  }

  return {
    isAvailable: true,
    async requestExclusive(lockName, onAcquired, signal) {
      if (signal?.aborted) return;
      const internalController = new AbortController();
      const onExternalAbort = () => {
        internalController.abort();
      };
      signal?.addEventListener("abort", onExternalAbort, { once: true });
      try {
        await locks.request(
          lockName,
          signal ? { mode: "exclusive", signal } : { mode: "exclusive" },
          async () => {
            if (signal?.aborted) return;
            await onAcquired(internalController.signal);
          },
        );
      } catch (err) {
        if (signal?.aborted && isAbortError(err)) {
          return;
        }
        throw err;
      } finally {
        signal?.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

/**
 * 利用不可環境を模擬するロックマネージャ（テスト用）。
 */
export function createUnavailableLockManager(): OutboxLockManager {
  return {
    isAvailable: false,
    async requestExclusive() {
      throw new Error("Web Locks API is unavailable");
    },
  };
}

interface MemoryWaiter {
  readonly id: number;
  readonly onAcquired: (releaseSignal: AbortSignal) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
  cancelled: boolean;
}

/**
 * テスト用の共有メモリ排他ロック実装。
 * 複数の OutboxEngine インスタンスに同じインスタンスを渡すことで複数タブの Web Locks 排他を模擬する。
 */
export class InMemoryLockManager implements OutboxLockManager {
  readonly isAvailable = true;
  private readonly queues = new Map<string, MemoryWaiter[]>();
  private readonly holders = new Map<string, number>();
  private nextId = 1;

  getHolderCount(lockName: string): number {
    return this.holders.has(lockName) ? 1 : 0;
  }

  requestExclusive(
    lockName: string,
    onAcquired: (releaseSignal: AbortSignal) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const id = this.nextId++;
      const waiter: MemoryWaiter = {
        id,
        onAcquired,
        signal,
        resolve,
        reject,
        cancelled: false,
      };

      const onAbort = () => {
        if (this.holders.get(lockName) === id) {
          return;
        }
        waiter.cancelled = true;
        const queue = this.queues.get(lockName);
        if (queue) {
          const idx = queue.indexOf(waiter);
          if (idx >= 0) queue.splice(idx, 1);
        }
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      let queue = this.queues.get(lockName);
      if (!queue) {
        queue = [];
        this.queues.set(lockName, queue);
      }
      queue.push(waiter);
      this.pump(lockName);
    });
  }

  private pump(lockName: string): void {
    if (this.holders.has(lockName)) return;
    const queue = this.queues.get(lockName);
    if (!queue || queue.length === 0) return;

    while (queue.length > 0) {
      const next = queue.shift();
      if (!next || next.cancelled || next.signal?.aborted) {
        continue;
      }
      this.holders.set(lockName, next.id);
      const releaseController = new AbortController();
      const onExternalAbort = () => releaseController.abort();
      next.signal?.addEventListener("abort", onExternalAbort, { once: true });

      Promise.resolve()
        .then(() => next.onAcquired(releaseController.signal))
        .then(
          () => {
            next.signal?.removeEventListener("abort", onExternalAbort);
            this.holders.delete(lockName);
            next.resolve();
            this.pump(lockName);
          },
          (err) => {
            next.signal?.removeEventListener("abort", onExternalAbort);
            this.holders.delete(lockName);
            next.reject(err);
            this.pump(lockName);
          },
        );
      return;
    }
  }
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}
