import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSyncClient } from "../conversation/web-sync-client";
import { OutboxProvider } from "../frame/outbox-context";
import type { OutboxEngine, OutboxSnapshot, PendingCountState } from "../lib/outbox";

const navigateMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateMock,
}));

import { LogoutSection } from "./logout-dialog";

function createFakeEngine(notifyLogout: () => Promise<boolean>, pendingCount = 0): OutboxEngine {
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
  const pending: PendingCountState = { available: true, count: pendingCount };

  return {
    getSnapshot: () => snapshot,
    getPendingCount: () => pending,
    subscribeSnapshot: () => () => {},
    subscribePendingCount: () => () => {},
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    notifyLogout,
  } as unknown as OutboxEngine;
}

function createFakeClient() {
  const disconnect = vi.fn();
  const client = {
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    onChanged: vi.fn(() => () => {}),
    onHealth: vi.fn(() => () => {}),
    disconnect,
  } as unknown as WebSyncClient;
  return { client, disconnect };
}

describe("LogoutSection web sync disconnect", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    navigateMock.mockClear();
  });

  it("disconnects the web sync client immediately on logout confirmation", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    // 通知の完了を待たずに切断されることを確かめるため、解決しない Promise を使う。
    const notifyLogout = vi.fn(() => new Promise<boolean>(() => {}));
    const { client, disconnect } = createFakeClient();

    render(
      <OutboxProvider engine={createFakeEngine(notifyLogout, 2)} webSyncClient={client}>
        <LogoutSection />
      </OutboxProvider>,
    );

    fireEvent.click(screen.getByTestId("logout-trigger-button"));
    expect(screen.getByTestId("logout-pending-warning")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("logout-confirm-button"));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(notifyLogout).toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("logout-pending-warning")).not.toBeInTheDocument();
  });

  it("never shows stale pending count again when trigger is pressed after sign-out while mounted", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    // 遷移が完了せずコンポーネントが残存し、供給側も旧未達件数を保持し続ける条件。
    const notifyLogout = vi.fn(() => new Promise<boolean>(() => {}));
    const { client, disconnect } = createFakeClient();

    render(
      <OutboxProvider engine={createFakeEngine(notifyLogout, 2)} webSyncClient={client}>
        <LogoutSection />
      </OutboxProvider>,
    );

    fireEvent.click(screen.getByTestId("logout-trigger-button"));
    expect(screen.getByTestId("logout-pending-warning")).toHaveTextContent(
      "未達のメッセージが 2 件あります",
    );

    fireEvent.click(screen.getByTestId("logout-confirm-button"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("logout-pending-warning")).not.toBeInTheDocument();

    // サインアウト確定後にトリガーを再押下しても、旧件数も確認ダイアログも再表示されないこと。
    fireEvent.click(screen.getByTestId("logout-trigger-button"));
    expect(screen.queryByTestId("logout-pending-warning")).not.toBeInTheDocument();
    expect(screen.queryByTestId("logout-confirm-dialog")).not.toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not disconnect when sign-out fails", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "boom" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const notifyLogout = vi.fn(async () => true);
    const { client, disconnect } = createFakeClient();

    render(
      <OutboxProvider engine={createFakeEngine(notifyLogout)} webSyncClient={client}>
        <LogoutSection />
      </OutboxProvider>,
    );

    fireEvent.click(screen.getByTestId("logout-trigger-button"));
    fireEvent.click(screen.getByTestId("logout-confirm-button"));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId("logout-error")).toBeInTheDocument();
    expect(disconnect).not.toHaveBeenCalled();
  });
});
