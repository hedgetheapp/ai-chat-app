// @vitest-environment jsdom
// Review round 14 regression test, item 9-C: the post-settle guidance
// in the approve tap handler judged the settle by the mere PRESENCE
// of an unconfirmed record. When the settled operation's record was
// removed successfully and a DIFFERENT operation's record was saved
// by another screen before the judgement ran, the screen announced
// "the confirmed record could not be deleted" for an operation whose
// deletion had in fact succeeded. The judgement must compare the
// stored record's operation_id with the re-settled operation's.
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

function seedSettledRefusal() {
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
      project_id: "p",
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
      project_id: "p",
    }),
  );
}

function stored(): { operation_id: string } | null {
  const raw = window.localStorage.getItem(key);
  return raw ? (JSON.parse(raw) as { operation_id: string }) : null;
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

describe("round 14, item 9-C: post-settle guidance compares operation IDs", { timeout: 30000 }, () => {
  it("after the settled record is removed, a different operation's record saved in the judgement window is adopted — no deletion-failure notice, no fresh approval", async () => {
    seedSettledRefusal();
    // A newer operation adopted after the swap is same-ID-recovered
    // by this screen; keep that recovery IN FLIGHT (its response has
    // not arrived, as in the reviewed scenario) so nothing can clear
    // or overwrite the guidance under test afterwards.
    mocks.approve.mockImplementation((_jobId: string, opts: { operationId: string }) =>
      opts.operationId === "op-next"
        ? new Promise(() => undefined)
        : Promise.resolve(success),
    );
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    // The mount's own settle removed the seeded record. Re-seed it
    // silently (no notification) so the tap below re-settles it.
    expect(stored()).toBeNull();
    seedSettledRefusal();

    // While the tap's settle removes the seeded record, another
    // screen saves a NEW operation's record (its response has not
    // arrived yet). The removal itself succeeds.
    const originalRemove = Storage.prototype.removeItem;
    let swapped = false;
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (
      this: Storage,
      k: string,
    ) {
      const out = originalRemove.call(this, k);
      if (k === key && !swapped) {
        swapped = true;
        window.localStorage.setItem(
          key,
          JSON.stringify({
            job_id: "job-test",
            operation_id: "op-next",
            approval_source: "job_detail",
            document_id: "rev-1",
            revision: 3,
            project_id: "p",
            saved_at: Date.now(),
          }),
        );
      }
      return out;
    });

    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    // Give the settle + judgement a chance to run.
    await vi.waitFor(() => expect(swapped).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 800));
    // The newer record may be adopted and same-ID-recovered by this
    // screen (the §5 auto-recovery), which is legitimate — what must
    // not happen is the deletion-failure guidance for the settled
    // operation, or a FRESH operation_id being started.
    for (const call of mocks.approve.mock.calls) {
      expect((call[1] as { operationId: string }).operationId).toBe("op-next");
    }
    expect(within(bar).queryByText(/確定済みの承認記録を削除できなかったため/)).toBeNull();
    expect(within(bar).queryByText(/確定済みの承認結果を保存できなかったため/)).toBeNull();
    expect(within(bar).queryByText(/承認結果を再確認できなかったため/)).toBeNull();
  });
});
