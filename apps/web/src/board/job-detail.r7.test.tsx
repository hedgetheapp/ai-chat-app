// @vitest-environment jsdom
// Review round 7 regression tests: items 4-A, 7-B, 7-C, 9-C, 11.
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSerialLocks } from "../test/fake-locks";
import type { WindowContentProps } from "../windows/types";
import { loadApprovalResolutionMeta, loadPendingBoardRefreshes } from "./approval-unconfirmed";
import { JobDetail, useApprovalRecovery } from "./job-detail";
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
const resolutionKey = "ai-chat-app:u28:approval-resolution:job-test";
const success = { status: "completed", successor_job_id: "job-next" };
const refusalError = (code: string) => Object.assign(new Error(code), { status: 409, code });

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

function seedRecord() {
  window.localStorage.setItem(
    key,
    JSON.stringify({
      job_id: "job-test",
      operation_id: "op-seeded",
      approval_source: "job_detail",
      document_id: "rev-1",
      revision: 3,
      project_id: "p",
    }),
  );
}

function stored(): { operation_id: string } | null {
  const raw = window.localStorage.getItem(key);
  return raw ? (JSON.parse(raw) as { operation_id: string }) : null;
}

function failResolutionSlotWrites() {
  const original = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    k: string,
    value: string,
  ) {
    if (k === resolutionKey) throw new Error("quota");
    return original.call(this, k, value);
  });
}

// Round 8, item 10-A: normal allocation premises a working shared lock
// manager; the environment provides one explicitly.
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

describe("round 7, item 4-A: an in-flight re-read does not mark the old display as refreshed", () => {
  it("tapping the old display while a re-read is pending adopts the shared success and sends nothing", async () => {
    mocks.approve.mockResolvedValue(success);
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    // Another tab (independent module instance, so no synchronous
    // notification reaches this screen) resolves a fresh operation.
    vi.resetModules();
    const other = await import("./approval-unconfirmed");
    await other.saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-other",
      approval_source: "job_detail",
      project_id: "p",
    });
    await other.saveApprovalResolution("job-test", "op-other", "success");
    await other.clearUnconfirmedApproval("job-test", "op-other");
    // This screen starts a re-read (connectivity restored) whose
    // response never lands; the display still shows the pre-approval
    // detail from the first read.
    mocks.read.mockImplementation(() => new Promise(() => {}));
    window.dispatchEvent(new Event("online"));
    const bar = within(view.container).getByTestId("s13-actions");
    const approve = within(bar).getByRole("button", { name: "✓ 承認する" });
    fireEvent.click(approve);
    // The shared success is adopted; no new operation_id is sent.
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  });
});

describe("round 7, items 9-C/11: re-settle after a directly confirmed refusal", () => {
  // Seed a refusal this screen confirms directly while publication to
  // the shared slot fails (quota): the record survives, the outcome is
  // confirmed locally, and a re-tap re-settles the same operation_id.
  async function mountDirectlyConfirmedRefusal() {
    seedRecord();
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    failResolutionSlotWrites();
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    expect(stored()?.operation_id).toBe("op-seeded");
    vi.restoreAllMocks();
    return { view, bar };
  }

  it("9-C: a failed re-settle keeps the confirmed refusal reason and reports the failure separately", async () => {
    const { bar } = await mountDirectlyConfirmedRefusal();
    // The re-tap's same-ID recheck fails on the network.
    mocks.approve.mockRejectedValue(new Error("offline"));
    const approve = within(bar).getByRole("button", { name: "✓ 承認する" });
    fireEvent.click(approve);
    // Round 8, item 9-C: the settle failure is shown as its own notice
    // naming the stage that actually failed — the recheck never
    // reached any deletion, so the notice is the recheck-failure one,
    // NOT the deletion-failure one...
    expect(await within(bar).findByText(/承認結果を再確認できなかったため/)).toBeTruthy();
    expect(within(bar).queryByText(/確定済みの承認記録を削除できなかったため/)).toBeNull();
    // ...and the directly confirmed refusal reason is still displayed.
    expect(within(bar).getByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    expect(stored()?.operation_id).toBe("op-seeded");
  });

  it("11: eligibility lost during the re-settle blocks the new operation_id", async () => {
    const { bar } = await mountDirectlyConfirmedRefusal();
    // During the re-settle's same-ID resend, the detail re-read lands
    // with a cancelled job (approved/rejected elsewhere): the screen
    // now knows approval is impossible.
    mocks.approve.mockImplementation(async () => {
      mocks.read.mockResolvedValue(fixture("cancelled"));
      window.dispatchEvent(new Event("online"));
      await new Promise((resolve) => setTimeout(resolve, 100));
      throw refusalError("acceptance_conditions_changed");
    });
    const approve = within(bar).getByRole("button", { name: "✓ 承認する" });
    fireEvent.click(approve);
    await waitFor(() => expect(stored()).toBeNull(), { timeout: 5000 });
    // Only the seed attempt and the settle resend happened; no new ID
    // was saved or sent after eligibility was lost.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    expect(stored()).toBeNull();
  });
});

describe("round 7, items 7-B/7-C: hook-level project backfill and debt re-trigger", () => {
  function hookHarness() {
    const recheck = vi.fn();
    const operations = { recheck } as unknown as Parameters<typeof useApprovalRecovery>[1];
    const projectRef: { current: string | null } = { current: null };
    const refreshRef: { current: () => void } = { current: vi.fn() };
    return { recheck, operations, projectRef, refreshRef };
  }

  it("7-B: a project learned after auto-recovery success is backfilled onto the shared resolution", async () => {
    seedRecord();
    window.localStorage.setItem(
      key,
      JSON.stringify({
        job_id: "job-test",
        operation_id: "op-seeded",
        approval_source: "job_detail",
        document_id: "rev-1",
        revision: 3,
      }),
    );
    mocks.approve.mockResolvedValue(success);
    const { operations, projectRef, refreshRef } = hookHarness();
    const view = renderHook(() =>
      useApprovalRecovery("job-test", operations, projectRef, refreshRef, 0),
    );
    await waitFor(() => expect(view.result.current.outcome).toBe("approved"), { timeout: 5000 });
    // The record is gone and the published resolution has no project yet.
    expect(stored()).toBeNull();
    expect(loadApprovalResolutionMeta("job-test")?.project_id).toBeUndefined();
    projectRef.current = "p";
    view.rerender();
    await waitFor(() => expect(loadApprovalResolutionMeta("job-test")?.project_id).toBe("p"), {
      timeout: 5000,
    });
  });

  it("7-C: the direct debt recheck can be re-triggered by a later notification after a failure", async () => {
    window.localStorage.setItem(
      key,
      JSON.stringify({
        job_id: "job-test",
        operation_id: "op-seeded",
        approval_source: "job_detail",
        document_id: "rev-1",
        revision: 3,
      }),
    );
    mocks.approve.mockResolvedValue(success);
    const { recheck, operations, projectRef, refreshRef } = hookHarness();
    const view = renderHook(() =>
      useApprovalRecovery("job-test", operations, projectRef, refreshRef, 0),
    );
    await waitFor(() => expect(view.result.current.outcome).toBe("approved"), { timeout: 5000 });
    expect(loadPendingBoardRefreshes().map((d) => d.job_id)).toContain("job-test");
    projectRef.current = "p";
    view.rerender();
    await waitFor(() => expect(recheck).toHaveBeenCalledTimes(1), { timeout: 5000 });
    // The paying GET is assumed to have failed (the debt survives in
    // storage). Round 8, item 7-C: a later storage notification must
    // re-issue the direct recheck BY ITSELF — no explicit rerender is
    // performed here (round 7's version of this test masked the defect
    // by rerendering manually).
    const event = new Event("storage");
    Object.assign(event, {
      key: "ai-chat-app:u28:pending-board-refresh:job-test",
      newValue: null,
      oldValue: null,
    });
    window.dispatchEvent(event);
    await waitFor(() => expect(recheck).toHaveBeenCalledTimes(2), { timeout: 5000 });
    expect(recheck).toHaveBeenCalledWith("p", "job-test", true);
  });
});
