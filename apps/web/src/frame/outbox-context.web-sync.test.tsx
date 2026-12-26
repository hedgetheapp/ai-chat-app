import { act, cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSyncClient } from "../conversation/web-sync-client";
import type { OutboxEngine, OutboxSnapshot, PendingCountState } from "../lib/outbox";

interface FakeWebSyncClient extends WebSyncClient {
  readonly id: number;
  readonly disconnectCalls: () => number;
}

const clientRegistry = vi.hoisted(() => {
  const instances: FakeWebSyncClient[] = [];
  const listeners = new Set<() => void>();
  let shared: FakeWebSyncClient | null = null;
  return {
    instances,
    getShared() {
      return shared;
    },
    setShared(client: FakeWebSyncClient | null) {
      shared = client;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify() {
      for (const listener of [...listeners]) {
        listener();
      }
    },
    reset() {
      instances.length = 0;
      listeners.clear();
      shared = null;
    },
  };
});

vi.mock("../conversation/web-sync-client", () => {
  class FakeWebSyncClientImpl implements FakeWebSyncClient {
    readonly id: number;
    private disconnectCount = 0;

    constructor() {
      this.id = clientRegistry.instances.length + 1;
      clientRegistry.instances.push(this);
    }

    subscribe(): void {}

    unsubscribe(): void {}

    onChanged(): () => void {
      return () => {};
    }

    onHealth(): () => void {
      return () => {};
    }

    disconnect(): void {
      this.disconnectCount += 1;
    }

    disconnectCalls(): number {
      return this.disconnectCount;
    }
  }

  const createWebSyncClient = vi.fn(() => new FakeWebSyncClientImpl());
  const subscribeSharedWebSyncClient = vi.fn((listener: () => void) =>
    clientRegistry.subscribe(listener),
  );
  const getSharedWebSyncClient = vi.fn(() => {
    const existing = clientRegistry.getShared();
    if (existing !== null) return existing;
    const client = createWebSyncClient();
    const origDisconnect = client.disconnect.bind(client);
    client.disconnect = () => {
      const released = clientRegistry.getShared() === client;
      if (released) {
        clientRegistry.setShared(null);
      }
      origDisconnect();
      if (released) {
        clientRegistry.notify();
      }
    };
    clientRegistry.setShared(client);
    clientRegistry.notify();
    return client;
  });

  return { createWebSyncClient, getSharedWebSyncClient, subscribeSharedWebSyncClient };
});

import * as webSyncClientModule from "../conversation/web-sync-client";
import { OutboxProvider, useWebSyncClient } from "./outbox-context";

function SeenSession({ id, seen }: { id: string; seen: WebSyncClient[] }) {
  seen.push(useWebSyncClient());
  return <div data-testid={`session-${id}`}>{id}</div>;
}

function ClientProbe({ tick, sink }: { tick: number; sink: { current: WebSyncClient | null } }) {
  sink.current = useWebSyncClient();
  return <div data-testid="tick">{tick}</div>;
}

function getClientRegistry(): { instances: FakeWebSyncClient[]; reset(): void } {
  return clientRegistry;
}

function createFakeEngine(): OutboxEngine {
  const snapshot: OutboxSnapshot = {
    snapshotSeq: 1,
    updatedAt: 0,
    storageStatus: "ready",
    lockStatus: "available",
    isLeader: true,
    readOnly: false,
    pendingAckCommitCount: 0,
    meta: {
      key: "state",
      next_enqueue_seq: 1,
      auth_paused: false,
      auth_generation: 0,
      logged_out: false,
      rate_limit_until: null,
      prolonged_failure_paused: false,
      prolonged_failure_paused_at: null,
      prolonged_failure_entry_id: null,
      schema_version: 1,
      initialized_at: 0,
    },
    entries: [],
  };
  const pending: PendingCountState = { available: true, count: 0 };

  return {
    getSnapshot: () => snapshot,
    getPendingCount: () => pending,
    subscribeSnapshot: () => () => {},
    subscribePendingCount: () => () => {},
    start: vi.fn(async () => {}),
    stop: vi.fn(),
  } as unknown as OutboxEngine;
}

describe("OutboxProvider WebSyncClient ownership", () => {
  beforeEach(() => {
    getClientRegistry().reset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("creates exactly one client and shares the same instance with every Session", async () => {
    const seen: WebSyncClient[] = [];

    const engine = createFakeEngine();
    const { unmount } = render(
      <StrictMode>
        <OutboxProvider engine={engine}>
          <SeenSession id="a" seen={seen} />
          <SeenSession id="b" seen={seen} />
        </OutboxProvider>
      </StrictMode>,
    );

    await act(async () => {
      await Promise.resolve();
      vi.runAllTimers();
    });

    const createClient = vi.mocked(webSyncClientModule.createWebSyncClient);
    const getSharedClient = vi.mocked(webSyncClientModule.getSharedWebSyncClient);
    expect(getSharedClient).toHaveBeenCalled();
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(getClientRegistry().instances).toHaveLength(1);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const client of seen) {
      expect(client).toBe(getClientRegistry().instances[0]);
      expect(client).toBe(webSyncClientModule.getSharedWebSyncClient());
    }

    unmount();
    await act(async () => {
      vi.runAllTimers();
    });
  });

  it("closes the owned client after real unmount (StrictMode remount keeps it open)", async () => {
    const { unmount } = render(
      <StrictMode>
        <OutboxProvider engine={createFakeEngine()}>
          <div>child</div>
        </OutboxProvider>
      </StrictMode>,
    );

    await act(async () => {
      await Promise.resolve();
      vi.runAllTimers();
    });

    const client = getClientRegistry().instances[0];
    expect(client).toBeDefined();
    expect(client?.disconnectCalls()).toBe(0);

    unmount();

    await act(async () => {
      vi.runAllTimers();
    });

    expect(client?.disconnectCalls()).toBe(1);
    expect(webSyncClientModule.getSharedWebSyncClient()).not.toBe(client);
  });

  it("does not disconnect an injected client on unmount", async () => {
    const injectedDisconnect = vi.fn();
    const injected = {
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
      onChanged: vi.fn(() => () => {}),
      onHealth: vi.fn(() => () => {}),
      disconnect: injectedDisconnect,
    } as unknown as WebSyncClient;

    const { unmount } = render(
      <StrictMode>
        <OutboxProvider engine={createFakeEngine()} webSyncClient={injected}>
          <div>child</div>
        </OutboxProvider>
      </StrictMode>,
    );

    await act(async () => {
      await Promise.resolve();
      vi.runAllTimers();
    });

    expect(getClientRegistry().instances).toHaveLength(0);
    expect(webSyncClientModule.getSharedWebSyncClient).not.toHaveBeenCalled();

    unmount();

    await act(async () => {
      vi.runAllTimers();
    });

    expect(injectedDisconnect).not.toHaveBeenCalled();
  });

  it("follows shared client generation changes while mounted and closes the current generation on unmount", async () => {
    const latestClientRef: { current: WebSyncClient | null } = { current: null };

    const engine = createFakeEngine();
    const { rerender, unmount } = render(
      <OutboxProvider engine={engine}>
        <ClientProbe tick={1} sink={latestClientRef} />
      </OutboxProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      vi.runAllTimers();
    });

    const first = getClientRegistry().instances[0] as FakeWebSyncClient;
    expect(first).toBeDefined();
    expect(latestClientRef.current).toBe(first);
    expect(latestClientRef.current).toBe(webSyncClientModule.getSharedWebSyncClient());

    // 同一世代の再レンダリングでは同一実体が返る。
    rerender(
      <OutboxProvider engine={engine}>
        <ClientProbe tick={2} sink={latestClientRef} />
      </OutboxProvider>,
    );
    expect(latestClientRef.current).toBe(first);
    expect(getClientRegistry().instances).toHaveLength(1);

    // マウントしたまま disconnect() で世代を交代させる。
    await act(async () => {
      first.disconnect();
    });

    const second = getClientRegistry().instances[1] as FakeWebSyncClient;
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(latestClientRef.current).toBe(second);
    expect(latestClientRef.current).toBe(webSyncClientModule.getSharedWebSyncClient());
    expect(first.disconnectCalls()).toBe(1);

    // 旧実体への再 disconnect は現世代を交代させない。
    await act(async () => {
      first.disconnect();
    });
    expect(latestClientRef.current).toBe(second);
    expect(webSyncClientModule.getSharedWebSyncClient()).toBe(second);
    expect(getClientRegistry().instances).toHaveLength(2);

    // アンマウント時は現世代（second）を閉じる。
    unmount();
    await act(async () => {
      vi.runAllTimers();
    });
    expect(second.disconnectCalls()).toBe(1);
    expect(first.disconnectCalls()).toBe(2);
  });
});
