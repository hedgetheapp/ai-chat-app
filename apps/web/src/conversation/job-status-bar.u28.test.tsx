// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmedMessage } from "../lib/outbox";
import { installSerialLocks } from "../test/fake-locks";
import { JobStatusBar } from "./job-status-bar";
import type { SyncJobSnapshot } from "./types";

const mocks = vi.hoisted(() => ({
  approve: vi.fn(),
  reject: vi.fn(),
  recheck: vi.fn(),
  sync: vi.fn(async () => true),
  targetState: vi.fn(),
  finishOperation: vi.fn(),
  // Review item C: the operation guard must be exercised for real — a
  // beginOperation that always fails would mask a deleted reject guard,
  // because the reject would stop here instead of at the guard.
  beginOperation: vi.fn(() => ({ finish: mocks.finishOperation })),
  channelSnapshot: {
    pendingOperations: new Map(),
    jobRefusals: new Map(),
    isSyncing: false,
  },
}));

vi.mock("../board", () => ({ useOpenJobDetail: () => () => {} }));
vi.mock("../board/pane", async () => {
  const React = await import("react");
  return { BoardProject: React.createContext<string | null>(null) };
});
vi.mock("../board/store", () => ({
  beginRead: () => 1,
  operationsFor: () => ({
    beginCancel: vi.fn(),
    finishCancel: vi.fn(),
    permits: () => true,
    subscribeOperation: () => () => {},
    verifyOperation: vi.fn(),
    recheck: mocks.recheck,
    confirmConversation: vi.fn(),
  }),
}));
vi.mock("../frame", () => ({ useOutboxEngine: () => ({}) }));
vi.mock("../board/api", () => ({ fetchApprovalTargetState: mocks.targetState }));
vi.mock("../components/time", () => ({
  ActualDuration: () => null,
  OngoingElapsed: () => null,
}));
vi.mock("./stage-one", () => ({
  SmallAvatar: () => null,
  StageFields: () => null,
  stageFieldsOf: () => ({}),
}));
vi.mock("./sync-session", () => ({
  conversationSession: () => ({
    subscribe: () => () => {},
    snapshot: () => mocks.channelSnapshot,
    beginOperation: mocks.beginOperation,
  }),
}));
vi.mock("./api", () => {
  class ConversationApiError extends Error {
    status: number;
    code: string;
    constructor(message: string, status: number, code: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }
  return {
    ConversationApiError,
    approveJobApi: mocks.approve,
    rejectJobApi: mocks.reject,
    cancelJobApi: vi.fn(),
    confirmHandoffJobApi: vi.fn(),
    fetchConversations: vi.fn(async () => []),
    isExplicitJobRefusal: () => false,
  };
});

const origin: ConfirmedMessage = {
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
  structured_actions_json: null,
  created_at: "2026-12-15T01:02:03.000Z",
  updated_at: "2026-12-15T01:02:03.000Z",
};

const waitingJob: SyncJobSnapshot = {
  job_id: "job-wait",
  message_id: "msg-1",
  turn_seq: 1,
  status: "waiting_approval",
  cancel_requested: false,
  baton_source_type: "user_instruction",
  baton_source_member_id: null,
  baton_source_job_id: null,
  result_message_id: null,
  error_code: null,
  error_message: null,
  started_at: null,
  ended_at: null,
  updated_at: "2026-12-15T01:02:10.000Z",
};

const KEY = "ai-chat-app:u28:unconfirmed-approval:job-wait";
const success = { status: "completed", successor_job_id: "job-next" };

function seedRecord(operationId = "op-seeded") {
  window.localStorage.setItem(
    KEY,
    JSON.stringify({
      job_id: "job-wait",
      operation_id: operationId,
      approval_source: "job_detail",
      document_id: "rev-1",
      revision: 3,
    }),
  );
}

function mountBar(status: SyncJobSnapshot["status"] = "waiting_approval") {
  return render(
    <JobStatusBar
      originMessage={origin}
      jobs={[{ ...waitingJob, status }]}
      confirmedRows={[]}
      membersById={new Map()}
      projects={[]}
      isMainConversation={false}
      isArchived={false}
      hasZeroEnabledProviders={false}
      hasCaughtUpToBoundary
      hasSyncError={false}
      frozenNowMs={null}
      onSyncNow={mocks.sync}
    />,
  );
}

// Round 8, item 10-A: normal allocation/publication premises a working
// shared lock manager; the environment provides one explicitly.
beforeEach(() => {
  installSerialLocks();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  Reflect.deleteProperty(window.navigator, "locks");
  vi.clearAllMocks();
});

describe("U-28 conversation side: unconfirmed approval recovery and reject suppression", {
  timeout: 30000,
}, () => {
  it("suppresses reject while unconfirmed, recovers on revisit with the same ID, then lifts suppression", async () => {
    seedRecord();
    mocks.approve.mockResolvedValue(success);
    mountBar();
    const reject = screen.getByTestId("job-reject-job-wait") as HTMLButtonElement;
    expect(reject.disabled).toBe(true);
    expect(screen.getByText(/承認結果が未確認のため/)).toBeTruthy();
    // Reopening the conversation resends the saved operation_id.
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 20000 });
    expect(mocks.approve.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ operationId: "op-seeded", approvalSource: "job_detail" }),
    );
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull(), { timeout: 20000 });
    // Once the outcome is confirmed, the reject suppression is lifted.
    await waitFor(() => expect(reject.disabled).toBe(false), { timeout: 20000 });
    expect(mocks.reject).not.toHaveBeenCalled();
  });

  it("never sends a reject while the approval outcome is still unconfirmed", async () => {
    seedRecord("op-pending");
    mocks.approve.mockImplementation(() => new Promise(() => {}));
    mountBar();
    const reject = screen.getByTestId("job-reject-job-wait") as HTMLButtonElement;
    expect(reject.disabled).toBe(true);
    fireEvent.click(reject);
    expect(mocks.reject).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(KEY)).not.toBeNull();
  });

  it("resends the same ID when connectivity returns (online)", async () => {
    seedRecord("op-online");
    mocks.approve.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(success);
    mountBar();
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 20000 });
    expect(window.localStorage.getItem(KEY)).not.toBeNull();
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(2), { timeout: 20000 });
    expect(mocks.approve.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ operationId: "op-online" }),
    );
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull(), { timeout: 20000 });
  });

  // Review item 2: recovery must not be limited to waiting_approval. The
  // approval may already have landed (completed) while its response was
  // lost; resending the same ID replays the stored success and clears it.
  it("recovers a seeded record on revisit even though the job is already completed", async () => {
    seedRecord("op-done");
    mocks.approve.mockResolvedValue(success);
    mountBar("completed");
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 20000 });
    expect(mocks.approve.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ operationId: "op-done", approvalSource: "job_detail" }),
    );
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull(), { timeout: 20000 });
  });

  // Review item 2: the job was rejected on another device (cancelled) while
  // the approval outcome was unconfirmed; the same-ID resend ends the record
  // via invalid_state plus the confirmed terminal state.
  it("recovers a seeded record on revisit even though the job is already cancelled", async () => {
    seedRecord("op-cancelled");
    mocks.approve.mockRejectedValue(
      Object.assign(new Error("invalid_state"), { status: 409, code: "invalid_state" }),
    );
    mocks.targetState.mockResolvedValue({
      jobStatus: "cancelled",
      target: { state: "explicit_null" },
    });
    mountBar("cancelled");
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 20000 });
    expect(mocks.approve.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ operationId: "op-cancelled" }),
    );
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull(), { timeout: 20000 });
  });

  // Review item 2: connectivity recovery also applies in a terminal state.
  it("resends the same ID on online even though the job is already completed", async () => {
    seedRecord("op-done-online");
    mocks.approve.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(success);
    mountBar("completed");
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 20000 });
    expect(window.localStorage.getItem(KEY)).not.toBeNull();
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(2), { timeout: 20000 });
    expect(mocks.approve.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ operationId: "op-done-online" }),
    );
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull(), { timeout: 20000 });
  });

  // Review item C: with a beginOperation that would succeed, the unconfirmed
  // guard itself must stop the reject while the record exists — and after a
  // definitive refusal clears the record, the reject must actually be sent.
  it("blocks reject at the action guard while unconfirmed, then sends it after a definitive refusal", async () => {
    seedRecord("op-guard");
    mocks.approve.mockImplementation(() => new Promise(() => {}));
    mountBar();
    const reject = screen.getByTestId("job-reject-job-wait") as HTMLButtonElement;
    fireEvent.click(reject);
    expect(mocks.beginOperation).not.toHaveBeenCalled();
    expect(mocks.reject).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(KEY)).not.toBeNull();
  });

  it("sends the reject once a definitive refusal has cleared the record", async () => {
    seedRecord("op-refused");
    mocks.approve.mockRejectedValue(
      Object.assign(new Error("acceptance_conditions_changed"), {
        status: 409,
        code: "acceptance_conditions_changed",
      }),
    );
    mocks.reject.mockResolvedValue({});
    mountBar();
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull(), { timeout: 20000 });
    const reject = screen.getByTestId("job-reject-job-wait") as HTMLButtonElement;
    await waitFor(() => expect(reject.disabled).toBe(false), { timeout: 20000 });
    fireEvent.click(reject);
    await waitFor(() => expect(mocks.reject).toHaveBeenCalledTimes(1), { timeout: 20000 });
    expect(mocks.beginOperation).toHaveBeenCalled();
  });
});
