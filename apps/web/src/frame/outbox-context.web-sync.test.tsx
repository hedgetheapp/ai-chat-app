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
  return {
    instances,
    reset() {
      instances.length = 0;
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

  return { createWebSyncClient: vi.fn(() => new FakeWebSyncClientImpl()) };
});

import * as webSyncClientModule from "../conversation/web-sync-client";
import { OutboxProvider, useWebSyncClient } from "./outbox-context";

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
    function Session({ id }: { id: string }) {
      seen.push(useWebSyncClient());
      return <div data-testid={`session-${id}`}>{id}</div>;
    }

    const engine = createFakeEngine();
    const { unmount } = render(
      <StrictMode>
        <OutboxProvider engine={engine}>
          <Session id="a" />
          <Session id="b" />
        </OutboxProvider>
      </StrictMode>,
    );

    await act(async () => {
      await Promise.resolve();
      vi.runAllTimers();
    });

    const createClient = vi.mocked(webSyncClientModule.createWebSyncClient);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(getClientRegistry().instances).toHaveLength(1);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const client of seen) {
      expect(client).toBe(getClientRegistry().instances[0]);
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

    unmount();

    await act(async () => {
      vi.runAllTimers();
    });

    expect(injectedDisconnect).not.toHaveBeenCalled();
  });
});
