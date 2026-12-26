// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutboxProvider, UnsavedChangesProvider } from "../frame";
import {
  type ConfirmedMessage,
  type ConversationDisplayRow,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OutboxEngine,
} from "../lib/outbox";
import { WindowsProvider } from "../windows";
import { cancelJobApi, confirmHandoffJobApi } from "./api";
import { ConversationStopBar } from "./conversation-stop";
import { MessageRow } from "./message-row";
import { useConversationSyncSession } from "./sync-session";
import type { ConversationMember, SyncJobSnapshot } from "./types";

vi.mock("./api", async (importActual) => {
  const actual = await importActual<typeof import("./api")>();
  return {
    ...actual,
    cancelJobApi: vi.fn(async () => ({ status: "running" as const, cancel_requested: true })),
    confirmHandoffJobApi: vi.fn(() => new Promise<never>(() => {})),
  };
});

const engines: OutboxEngine[] = [];
afterEach(() => {
  cleanup();
  for (const engine of engines.splice(0)) engine.stop();
  vi.clearAllMocks();
});

const MEMBERS: readonly ConversationMember[] = [
  {
    id: "mem-ai-1",
    name: "アリス",
    role_title: "設計担当",
    icon_preset_id: "preset-01",
    is_archived: false,
  },
  {
    id: "mem-ai-2",
    name: "ボブ",
    role_title: "実装担当",
    icon_preset_id: "preset-02",
    is_archived: false,
  },
];
const MEMBERS_BY_ID = new Map(MEMBERS.map((m) => [m.id, m]));
const PROJECTS = [
  {
    id: "proj-alpha",
    name: "Alpha プロジェクト",
    status: "active" as const,
    sort_order: 1,
    icon_preset_id: null,
    icon_image_data: null,
  },
];

function createTestEngine(suffix: string): OutboxEngine {
  const bus = new InMemoryBroadcastBus();
  const engine = new OutboxEngine({
    dbName: `t_conv_stop_${suffix}_${Math.random().toString(36).slice(2)}`,
    lockManager: new InMemoryLockManager(),
    broadcastChannel: bus.createChannel(),
    transport: { sendMessage: async () => ({ status: 503, body: { error: "unavailable" } }) },
    pollIntervalMs: 600_000,
  });
  engines.push(engine);
  return engine;
}

function makeMessage(overrides: Partial<ConfirmedMessage> = {}): ConfirmedMessage {
  return {
    id: "msg-1",
    conversation_id: "conv-main",
    project_id: null,
    server_seq: 1,
    turn_seq: 1,
    sender_type: "user",
    sender_member_id: null,
    content_md: "ユーザー発言",
    delivery_status: "accepted",
    job_id: null,
    structured_actions_json: JSON.stringify({ recipients: [{ member_id: "mem-ai-1" }] }),
    created_at: "2026-12-15T01:02:03.000Z",
    updated_at: "2026-12-15T01:02:03.000Z",
    ...overrides,
  };
}

function makeJob(overrides: Partial<SyncJobSnapshot> = {}): SyncJobSnapshot {
  return {
    job_id: "job-1",
    message_id: "msg-1",
    turn_seq: 1,
    status: "running",
    cancel_requested: false,
    baton_source_type: "user_instruction",
    baton_source_member_id: null,
    baton_source_job_id: null,
    result_message_id: null,
    error_code: null,
    error_message: null,
    started_at: "2026-12-15T01:02:00.000Z",
    ended_at: null,
    updated_at: "2026-12-15T01:02:10.000Z",
    target_member_id: "mem-ai-1",
    ...overrides,
  };
}

function confirmedRow(message: ConfirmedMessage): ConversationDisplayRow {
  return {
    kind: "confirmed",
    message_id: message.id,
    server_seq: message.server_seq,
    message,
    display_category: "normal",
    has_body: true,
    local_outbox: null,
  };
}

function wrap(engine: OutboxEngine, node: React.ReactNode) {
  return (
    <OutboxProvider engine={engine}>
      <UnsavedChangesProvider>
        <WindowsProvider>{node}</WindowsProvider>
      </UnsavedChangesProvider>
    </OutboxProvider>
  );
}

/** 実セッションの最新スナップショットをそのまま共通停止へ渡すハーネス（実画面の配線と同じ）。 */
function LiveStopBar() {
  const session = useConversationSyncSession("conv-main");
  return (
    <ConversationStopBar
      conversationId="conv-main"
      jobs={session.jobSnapshots}
      hasCaughtUpToBoundary={session.hasCaughtUpToBoundary}
      hasSyncError={session.syncError !== null}
      onSyncNow={session.syncNow}
    />
  );
}

const ORIGIN1 = makeMessage({ id: "msg-1" });
const ORIGIN2 = makeMessage({
  id: "msg-2",
  server_seq: 2,
  turn_seq: 2,
  structured_actions_json: JSON.stringify({ recipients: [{ member_id: "mem-ai-2" }] }),
});

/** 実セッションの最新スナップショットを行と共通停止の両方へ渡すハーネス（実画面の配線と同じ）。 */
function LiveRowsAndStopBar({ engine }: { engine: OutboxEngine }) {
  const session = useConversationSyncSession("conv-main");
  return (
    <>
      {renderRow(
        engine,
        confirmedRow(ORIGIN1),
        session.jobSnapshots.filter((job) => job.message_id === "msg-1"),
      )}
      {renderRow(
        engine,
        confirmedRow(ORIGIN2),
        session.jobSnapshots.filter((job) => job.message_id === "msg-2"),
      )}
      <ConversationStopBar
        conversationId="conv-main"
        jobs={session.jobSnapshots}
        hasCaughtUpToBoundary={session.hasCaughtUpToBoundary}
        hasSyncError={session.syncError !== null}
        onSyncNow={session.syncNow}
      />
    </>
  );
}

function stopBar(engine: OutboxEngine, jobs: readonly SyncJobSnapshot[]) {
  return (
    <ConversationStopBar
      conversationId="conv-main"
      jobs={jobs}
      hasCaughtUpToBoundary={true}
      hasSyncError={false}
      onSyncNow={async () => true}
    />
  );
}

function renderRow(
  engine: OutboxEngine,
  row: ConversationDisplayRow,
  jobs: readonly SyncJobSnapshot[],
) {
  return (
    <MessageRow
      stageOne
      row={row}
      allRows={[row]}
      jobsForOrigin={jobs}
      membersById={MEMBERS_BY_ID}
      projects={PROJECTS}
      isMainConversation
      viewProjectId={null}
      isThread={false}
      isArchived={false}
      hasZeroEnabledProviders={false}
      hasCaughtUpToBoundary
      hasSyncError={false}
      frozenNowMs={null}
      onSyncNow={async () => true}
    />
  );
}

describe("ConversationStopBar", () => {
  it("one button for the whole conversation: targets span origins and both bars", async () => {
    const engine = createTestEngine("whole");
    const origin1 = makeMessage({ id: "msg-1" });
    const origin2 = makeMessage({
      id: "msg-2",
      server_seq: 2,
      turn_seq: 2,
      structured_actions_json: JSON.stringify({ recipients: [{ member_id: "mem-ai-2" }] }),
    });
    // job-1 は考え中表示（running）、job-2 は従来欄に出る handoff。どちらも停止対象。
    const job1 = makeJob({ job_id: "job-1", message_id: "msg-1", target_member_id: "mem-ai-1" });
    const job2 = makeJob({
      job_id: "job-2",
      message_id: "msg-2",
      turn_seq: 2,
      status: "handoff",
      target_member_id: "mem-ai-2",
    });
    render(
      wrap(
        engine,
        <>
          {renderRow(engine, confirmedRow(origin1), [job1])}
          {renderRow(engine, confirmedRow(origin2), [job2])}
          {stopBar(engine, [job1, job2])}
        </>,
      ),
    );
    const buttons = screen.getAllByRole("button", { name: /停止（対象/ });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAttribute("aria-label", "停止（対象2件）");
    fireEvent.click(buttons[0] as HTMLElement);
    await waitFor(() => expect(cancelJobApi).toHaveBeenCalledTimes(2));
    expect(vi.mocked(cancelJobApi).mock.calls.map((call) => call[0])).toEqual(["job-1", "job-2"]);
    await screen.findByText("停止を受け付けました");
  });

  it("press-time fixing: a job that arrives after the press is not cancelled", async () => {
    const engine = createTestEngine("fixing");
    let release: ((value: { status: "running"; cancel_requested: boolean }) => void) | undefined;
    vi.mocked(cancelJobApi).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const job1 = makeJob({ job_id: "job-1" });
    const job2 = makeJob({ job_id: "job-2", message_id: "msg-2", turn_seq: 2 });
    const { rerender } = render(wrap(engine, stopBar(engine, [job1])));
    fireEvent.click(screen.getByTestId("conversation-stop-conv-main"));
    // 押下後に届いた job-2 は対象集合に入らない。
    rerender(wrap(engine, stopBar(engine, [job1, job2])));
    release?.({ status: "running", cancel_requested: true });
    await screen.findByText("停止を受け付けました");
    expect(vi.mocked(cancelJobApi).mock.calls.map((call) => call[0])).toEqual(["job-1"]);
  });

  it("partial failure: every target is requested once and the note says partial", async () => {
    const engine = createTestEngine("partial");
    vi.mocked(cancelJobApi).mockImplementation(async (jobId: string) => {
      if (jobId === "job-2") throw new Error("network lost");
      return { status: "running" as const, cancel_requested: true };
    });
    const job1 = makeJob({ job_id: "job-1" });
    const job2 = makeJob({ job_id: "job-2", message_id: "msg-2", turn_seq: 2 });
    render(wrap(engine, stopBar(engine, [job1, job2])));
    fireEvent.click(screen.getByTestId("conversation-stop-conv-main"));
    await screen.findByText("一部の停止結果を確認できませんでした。再同期して確認してください");
    expect(vi.mocked(cancelJobApi).mock.calls.map((call) => call[0])).toEqual(["job-1", "job-2"]);
  });

  it("handoff in the legacy bar adds no second stop operation in the main conversation", () => {
    const engine = createTestEngine("single-stop");
    const origin1 = makeMessage({ id: "msg-1" });
    const origin2 = makeMessage({
      id: "msg-2",
      server_seq: 2,
      turn_seq: 2,
      structured_actions_json: JSON.stringify({ recipients: [{ member_id: "mem-ai-2" }] }),
    });
    const job1 = makeJob({ job_id: "job-1", message_id: "msg-1", target_member_id: "mem-ai-1" });
    const job2 = makeJob({
      job_id: "job-2",
      message_id: "msg-2",
      turn_seq: 2,
      status: "handoff",
      target_member_id: "mem-ai-2",
    });
    render(
      wrap(
        engine,
        <>
          {renderRow(engine, confirmedRow(origin1), [job1])}
          {renderRow(engine, confirmedRow(origin2), [job2])}
          {stopBar(engine, [job1, job2])}
        </>,
      ),
    );
    // 停止操作は、アクセシブル名の違う個別停止も含めて会話全体で1個だけ。
    const stopButtons = screen
      .getAllByRole("button")
      .filter(
        (button) =>
          (button.textContent ?? "").includes("停止") ||
          (button.getAttribute("aria-label") ?? "").includes("停止"),
      );
    expect(stopButtons).toHaveLength(1);
    expect(stopButtons[0]).toHaveAttribute("aria-label", "停止（対象2件）");
    expect(screen.queryByTestId("job-cancel-job-2")).toBeNull();
    // 連携確認は専用操作として従来欄に残る。
    expect(screen.getByTestId("job-confirm-handoff-job-2")).toBeInTheDocument();
  });

  it("no cancellable jobs: renders no button", () => {
    const engine = createTestEngine("none");
    render(
      wrap(
        engine,
        stopBar(engine, [
          makeJob({ job_id: "job-1", cancel_requested: true }),
          makeJob({
            job_id: "job-2",
            status: "completed",
            ended_at: "2026-12-15T01:03:00.000Z",
          }),
        ]),
      ),
    );
    expect(screen.queryByRole("button", { name: /停止（対象/ })).toBeNull();
  });

  it.each([false, true])("exit is visual only (reduced=%s)", (reduced) => {
    const engine = createTestEngine("exit-" + String(reduced));
    const active = makeJob({ job_id: "job-d7", status: "running" });
    const pane = (jobs: (typeof active)[]) => wrap(engine, stopBar(engine, jobs));
    const original = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)" && reduced,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    vi.useFakeTimers();
    let dispose: (() => void) | undefined;
    try {
      const view = render(pane([active]));
      dispose = view.unmount;
      const exitButton = () =>
        view.container.querySelector<HTMLButtonElement>(
          '.cv-conversation-stop > button[data-exiting="true"]',
        );
      expect(screen.getByRole("button", { name: /停止（対象1件）/ })).toBeTruthy();
      view.rerender(pane([]));
      expect(screen.queryByRole("button", { name: /停止（対象/ })).toBeNull();
      if (reduced) {
        expect(view.container.querySelector(".cv-conversation-stop")).toBeNull();
        return;
      }
      expect(exitButton()?.disabled).toBe(true);
      act(() => {
        vi.advanceTimersByTime(90);
      });
      view.rerender(pane([active]));
      expect(exitButton()).toBeNull();
      const live = screen.getByRole("button", { name: /停止（対象1件）/ });
      expect((live as HTMLButtonElement).disabled).toBe(false);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.getByRole("button", { name: /停止（対象1件）/ })).toBe(live);
      view.rerender(pane([]));
      act(() => {
        vi.advanceTimersByTime(179);
      });
      expect(exitButton()?.disabled).toBe(true);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(view.container.querySelector(".cv-conversation-stop")).toBeNull();
    } finally {
      dispose?.();
      vi.useRealTimers();
      if (original) Object.defineProperty(window, "matchMedia", original);
      else Reflect.deleteProperty(window, "matchMedia");
    }
  });
  it("after the first stop, a sync that replaces snapshots still lets the second target be requested", async () => {
    const engine = createTestEngine("replace");
    const cancelled = new Set<string>();
    vi.mocked(cancelJobApi).mockImplementation(async (jobId: string) => {
      cancelled.add(jobId);
      return { status: "running" as const, cancel_requested: true };
    });
    // 実セッションを使う：同期のたびに job_snapshot は新しいオブジェクトで置き換わり、
    // 読み込み済みセッションの参照同一性の保護が実際に効く条件で確かめる。
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const body = {
        conversation_id: "conv-main",
        boundary_seq: 0,
        applied_last_seq: null,
        has_more: false,
        reset_required: false,
        b9_revision: 0,
        messages: [],
        job_snapshot: [
          makeJob({
            job_id: "job-1",
            message_id: "msg-1",
            cancel_requested: cancelled.has("job-1"),
          }),
          makeJob({
            job_id: "job-2",
            message_id: "msg-2",
            turn_seq: 2,
            cancel_requested: cancelled.has("job-2"),
          }),
        ],
        summary: { needs_attention: false, auto_progressing: true },
        thread_reply_counts: [],
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    try {
      render(wrap(engine, <LiveStopBar />));
      const button = await screen.findByRole(
        "button",
        { name: "停止（対象2件）" },
        { timeout: 10000 },
      );
      fireEvent.click(button);
      // 1件目の停止後の同期で一覧が置き換わっても、2件目も1回ずつ依頼される。
      await waitFor(() => expect(cancelJobApi).toHaveBeenCalledTimes(2), { timeout: 8000 });
      expect(vi.mocked(cancelJobApi).mock.calls.map((call) => call[0])).toEqual(["job-1", "job-2"]);
      await screen.findByText("停止を受け付けました");
    } finally {
      fetchSpy.mockRestore();
    }
  }, 30000);

  it("a target occupied by confirm-handoff during the press is unsent, not accepted", async () => {
    const engine = createTestEngine("occupied");
    let releaseFirst: (() => void) | undefined;
    vi.mocked(cancelJobApi).mockImplementation((jobId: string) => {
      if (jobId === "job-1") {
        return new Promise((resolve) => {
          releaseFirst = () => resolve({ status: "running" as const, cancel_requested: true });
        });
      }
      return Promise.resolve({ status: "running" as const, cancel_requested: true });
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const body = {
        conversation_id: "conv-main",
        boundary_seq: 0,
        applied_last_seq: null,
        has_more: false,
        reset_required: false,
        b9_revision: 0,
        messages: [],
        job_snapshot: [
          makeJob({ job_id: "job-1", message_id: "msg-1" }),
          makeJob({
            job_id: "job-2",
            message_id: "msg-2",
            turn_seq: 2,
            status: "handoff",
            target_member_id: "mem-ai-2",
          }),
        ],
        summary: { needs_attention: false, auto_progressing: true },
        thread_reply_counts: [],
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    try {
      render(wrap(engine, <LiveRowsAndStopBar engine={engine} />));
      const stop = await screen.findByRole(
        "button",
        { name: "停止（対象2件）" },
        { timeout: 10000 },
      );
      const confirmButton = await screen.findByTestId("job-confirm-handoff-job-2");
      fireEvent.click(stop);
      // 1件目の取消が送信中（応答待ち）の間に、利用者が job-2 の連携確認を押して占有する。
      await waitFor(() => expect(cancelJobApi).toHaveBeenCalledWith("job-1"));
      fireEvent.click(confirmButton);
      await waitFor(() => expect(confirmHandoffJobApi).toHaveBeenCalledWith("job-2"));
      releaseFirst?.();
      // job-2 は未送信なので、成功注記ではなく未送信の注記になる。job-2 へは送らない。
      await screen.findByText(
        "一部の実行には停止を送れませんでした。再同期して確認してください",
        undefined,
        { timeout: 10000 },
      );
      expect(screen.queryByText("停止を受け付けました")).toBeNull();
      expect(vi.mocked(cancelJobApi).mock.calls.map((call) => call[0])).toEqual(["job-1"]);
    } finally {
      fetchSpy.mockRestore();
    }
  }, 30000);
});
