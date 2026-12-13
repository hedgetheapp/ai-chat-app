import { act, cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxEngine, OutboxSnapshot, PendingCountState } from "../lib/outbox";

interface FakeEngineInstance {
  readonly id: number;
  startCalls: number;
  stopCalls: number;
  started: boolean;
  stopped: boolean;
  readonly isRunning: boolean;
  getSnapshot(): OutboxSnapshot;
  getPendingCount(): PendingCountState;
  subscribeSnapshot(listener: (snapshot: OutboxSnapshot) => void): () => void;
  subscribePendingCount(listener: (state: PendingCountState) => void): () => void;
  start(): Promise<void>;
  stop(): void;
}

const mockRegistry = vi.hoisted(() => {
  const instances: FakeEngineInstance[] = [];
  return {
    instances,
    reset() {
      instances.length = 0;
    },
  };
});

vi.mock("../lib/outbox", () => {
  class FakeOutboxEngine implements FakeEngineInstance {
    readonly id: number;
    startCalls = 0;
    stopCalls = 0;
    started = false;
    stopped = false;

    constructor() {
      this.id = mockRegistry.instances.length + 1;
      mockRegistry.instances.push(this);
    }

    get isRunning(): boolean {
      return this.started && !this.stopped;
    }

    getSnapshot(): OutboxSnapshot {
      return {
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
    }

    getPendingCount(): PendingCountState {
      return { available: true, count: 0 };
    }

    subscribeSnapshot(): () => void {
      return () => {};
    }

    subscribePendingCount(): () => void {
      return () => {};
    }

    async start(): Promise<void> {
      this.startCalls += 1;
      // 本物の OutboxEngine と同様に stop() 後の start() は no-op
      if (this.stopped) return;
      this.started = true;
    }

    stop(): void {
      this.stopCalls += 1;
      this.stopped = true;
    }
  }

  return {
    OutboxEngine: FakeOutboxEngine,
    createFetchOutboxTransport: vi.fn(() => ({ sendMessage: vi.fn() })),
    createFetchOutboxSyncClient: vi.fn(() => ({})),
    __fakeEngineRegistry: mockRegistry,
  };
});

import * as outboxModule from "../lib/outbox";
import { OutboxProvider } from "./outbox-context";

function getRegistry(): { instances: FakeEngineInstance[]; reset(): void } {
  return (
    outboxModule as unknown as {
      __fakeEngineRegistry: { instances: FakeEngineInstance[]; reset(): void };
    }
  ).__fakeEngineRegistry;
}

describe("OutboxProvider engine ownership under StrictMode (Q-2)", () => {
  beforeEach(() => {
    getRegistry().reset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps owned engine running under StrictMode and stops it after real unmount", async () => {
    const { unmount } = render(
      <StrictMode>
        <OutboxProvider>
          <div>child</div>
        </OutboxProvider>
      </StrictMode>,
    );

    await act(async () => {
      await Promise.resolve();
      vi.runAllTimers();
      await Promise.resolve();
    });

    const registry = getRegistry();
    expect(registry.instances).toHaveLength(1);
    expect(registry.instances[0]?.stopped).toBe(false);
    expect(registry.instances[0]?.isRunning).toBe(true);

    unmount();

    await act(async () => {
      vi.runAllTimers();
    });

    expect(registry.instances[0]?.stopCalls).toBe(1);
    expect(registry.instances.filter((e) => e.isRunning)).toHaveLength(0);
  });

  it("does not create default engine or stop injected engine on unmount", async () => {
    const injectedStop = vi.fn();
    const injectedStart = vi.fn(async () => {});
    const injected = {
      getSnapshot: () => ({
        snapshotSeq: 1,
        meta: { key: "state", schema_version: 1, auth_paused: false, next_order: 1 },
        entries: [],
      }),
      getPendingCount: () => ({ available: true as const, count: 0 }),
      subscribeSnapshot: () => () => {},
      subscribePendingCount: () => () => {},
      start: injectedStart,
      stop: injectedStop,
    } as unknown as OutboxEngine;

    const { unmount } = render(
      <StrictMode>
        <OutboxProvider engine={injected}>
          <div>child</div>
        </OutboxProvider>
      </StrictMode>,
    );

    await act(async () => {
      await Promise.resolve();
      vi.runAllTimers();
    });

    expect(getRegistry().instances).toHaveLength(0);
    expect(injectedStart).toHaveBeenCalled();

    unmount();

    await act(async () => {
      vi.runAllTimers();
    });

    expect(injectedStop).not.toHaveBeenCalled();
  });
});
