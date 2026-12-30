// @vitest-environment jsdom
// Review round 13 regression tests, item 9: the re-settle path of a
// confirmed refusal whose entry was restored but whose slot completion
// failed. The settle must complete the publication (both copies
// carrying the complement) BEFORE any removal: while the publication
// is incomplete, neither the record nor the staging rows are deleted,
// the failure notice names the publication-save stage (item 9-C), and
// a later re-tap — once capacity has recovered — completes the
// publication, removes the staging rows, and only then starts the
// fresh approval.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import type { WindowContentProps } from "../windows/types";
import { JobDetail } from "./job-detail";
import { parseDetail } from "./types";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  title: vi.fn<(_project: string | null, _job: string) => string | undefined>(),
  go: vi.fn(),
  open: vi.fn(),
  close: vi.fn((_key: string, done: () => void) => done()),
  cancel: vi.fn(),
  events: vi.fn(() => () => {}),
  idle: vi.fn(() => undefined),
  approve: vi.fn(),
  targetState: vi.fn(),
}));

vi.mock("./api", () => ({
  fetchJobDetail: mocks.read,
  fetchApprovalTargetState: mocks.targetState,
}));
vi.mock("../windows", () => ({
  useWindows: () => ({ requestClose: mocks.close, open: mocks.open }),
}));
vi.mock("../frame", () => ({ useOutboxEngine: () => ({}) }));
vi.mock("./landing", () => ({ useGoToConversation: () => mocks.go }));
vi.mock("../conversation/api", () => ({
  fetchConversationDetail: vi.fn(),
  fetchMembers: vi.fn(),
  approveJobApi: mocks.approve,
}));
vi.mock("./store", () => {
  const operations = {
    recordRead: mocks.idle,
    recheck: mocks.idle,
    observeResults: mocks.events,
    operationFor: mocks.idle,
    subscribeOperation: mocks.events,
    permits: () => true,
    cancel: mocks.cancel,
    verifyOperation: mocks.idle,
  };
  return {
    beginRead: () => 1,
    findTitle: async () => {},
    titleFor: mocks.title,
    isMoving: (s: string) => ["running", "handoff", "queued"].includes(s),
    POLL_MS: 60000,
    subscribeTitles: mocks.events,
    operationsFor: () => operations,
    standalone: operations,
    elapsed: () => 0,
  };
});
vi.mock("./parts", async (original) => ({
  ...(await original<typeof import("./parts")>()),
  Records: () => null,
}));

const time = "2026-01-10T00:00:00Z";
const mark = { kind: "document_revision", document_id: "rev-1", revision: 3 };
const key = "ai-chat-app:u28:unconfirmed-approval:job-test";
const slotKey = "ai-chat-app:u28:approval-resolution:job-test";
const entryKey = "ai-chat-app:u28:approval-resolution-entry:job-test:op-seeded";
const success = { status: "completed", successor_job_id: "job-next" };

function fixture(status: string) {
  return parseDetail({
    job: {
      id: "job-test",
      job_type: "test",
      status,
      status_label: status === "waiting_approval" ? "承認待ち" : status,
      created_at: time,
      updated_at: time,
      project_id: "p",
      conversation_id: "conv",
      message_id: "origin",
      result_message_id: "request-msg",
      verified_approval_target: mark,
      timing: {},
      cancel_requested: false,
    },
    conversation: { id: "conv", scope_type: "project", project_id: "p", title: "会話" },
    execution_session: null,
    related_tasks: [],
    related_notes: [],
    arrival_history: [],
    successor_jobs: [],
  });
}

function mountWaiting() {
  mocks.read.mockResolvedValue(fixture("waiting_approval"));
  const content: WindowContentProps = {
    target: { kind: "job", id: "job-test" },
    dirtyId: "s13-test",
    windowKey: "job:job-test",
    form: "drawer",
    requestClose: vi.fn(),
    registerSaveHandler: () => () => {},
  };
  return render(<JobDetail content={content} title="試験ジョブ" />);
}

function stored(): { operation_id: string } | null {
  const raw = window.localStorage.getItem(key);
  return raw ? (JSON.parse(raw) as { operation_id: string }) : null;
}

function stagingKeysFor(operationId: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const k = window.localStorage.key(i);
    if (k?.includes(`:${operationId}:pending:`)) keys.push(k);
  }
  return keys;
}

function readRow(k: string): Record<string, unknown> {
  return JSON.parse(window.localStorage.getItem(k) as string) as Record<string, unknown>;
}

beforeEach(() => {
  installSerialLocks();
});

afterEach(() => {
  cleanup();
  mocks.title.mockReset();
  window.localStorage.clear();
  Reflect.deleteProperty(window.navigator, "locks");
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("round 13, item 9: re-settle completes the publication before any removal", { timeout: 30000 }, () => {
  it("continuous re-taps: incomplete publication keeps record + staging and names the save stage; after recovery the publication completes, staging is removed, and the fresh approval starts", async () => {
    // The seeded record's refusal is confirmed: the per-operation
    // entry was restored, but the slot completion (the project the
    // record carries) failed on quota and still fails.
    window.localStorage.setItem(
      key,
      JSON.stringify({
        job_id: "job-test",
        operation_id: "op-seeded",
        approval_source: "job_detail",
        document_id: "rev-1",
        revision: 3,
        project_id: "p",
        saved_at: Date.now(),
      }),
    );
    window.localStorage.setItem(
      entryKey,
      JSON.stringify({
        job_id: "job-test",
        operation_id: "op-seeded",
        resolution: "refusal",
        at: Date.now(),
        seq: 5,
        record_seq: 0,
      }),
    );
    window.localStorage.setItem(
      slotKey,
      JSON.stringify({
        job_id: "job-test",
        operation_id: "op-seeded",
        resolution: "refusal",
        at: Date.now(),
        seq: 6,
        entry_seq: 5,
        record_seq: 0,
      }),
    );
    const originalSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === slotKey) throw new Error("quota");
      return originalSet.call(this, k, value);
    });
    mocks.approve.mockResolvedValue(success);
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    // The mount's own settle never called the API (the outcome is
    // already confirmed) and never removed the record.
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(stored()?.operation_id).toBe("op-seeded");

    // First re-tap: the slot still cannot be written, so the
    // publication stays incomplete. The notice names the SAVE stage
    // (item 9-C) — the removal was never executed — and both the
    // record and the staging row are kept for the next retry.
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(
      await within(bar).findByText(/確定済みの承認結果を保存できなかったため/),
    ).toBeTruthy();
    expect(within(bar).queryByText(/確定済みの承認記録を削除できなかったため/)).toBeNull();
    expect(within(bar).getByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(stored()?.operation_id).toBe("op-seeded");
    expect(stagingKeysFor("op-seeded").length).toBeGreaterThan(0);
    expect(readRow(slotKey).project_id).toBeUndefined();

    // Capacity recovered: the second re-tap completes the
    // publication first (both copies carry the project, the staging
    // rows are removed), removes the record, and only then starts
    // the fresh approval with a new operation_id.
    vi.restoreAllMocks();
    mocks.approve.mockResolvedValue(success);
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    const freshId = (mocks.approve.mock.calls[0]?.[1] as { operationId: string }).operationId;
    expect(freshId).not.toBe("op-seeded");
    expect(stored()).toBeNull();
    expect(stagingKeysFor("op-seeded").length).toBe(0);
    expect(readRow(entryKey).project_id).toBe("p");
    expect(readRow(slotKey).project_id).toBe("p");
  });
});
