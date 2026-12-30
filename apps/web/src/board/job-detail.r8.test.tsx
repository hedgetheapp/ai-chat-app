// @vitest-environment jsdom
// Review round 8 regression tests: items 4-A, 9-C, 11 (detail level).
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
import {
  clearUnconfirmedApproval,
  loadUnconfirmedApproval,
  saveApprovalResolution,
  saveUnconfirmedApproval,
} from "./approval-unconfirmed";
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

function fixtureNoTarget() {
  const parsed = fixture("waiting_approval");
  return {
    ...parsed,
    job: { ...parsed.job, verified_approval_target: null },
  } as ReturnType<typeof fixture>;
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

describe("round 8, item 4-A: the read-start stamp is a state value adopted with the detail", () => {
  it("a tap judged against the OLD adopted detail's stamp adopts the shared success and sends nothing", async () => {
    // Another operation was resolved and shared after the displayed
    // detail's read started (its seq is beyond the stamp the tap is
    // judged against: order 0).
    await saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-other",
      approval_source: "job_detail",
      project_id: "p",
    });
    await saveApprovalResolution("job-test", "op-other", "success");
    await clearUnconfirmedApproval("job-test", "op-other");
    const recheck = vi.fn();
    const operations = { recheck } as unknown as Parameters<typeof useApprovalRecovery>[1];
    const projectRef: { current: string | null } = { current: "p" };
    const refreshRef: { current: () => void } = { current: vi.fn() };
    const eligibilityRef = {
      current: {
        canApprove: true,
        target: { document_id: "rev-1", revision: 3 },
      },
    } as unknown as NonNullable<Parameters<typeof useApprovalRecovery>[6]>;
    const view = renderHook(() =>
      useApprovalRecovery(
        "job-test",
        operations,
        projectRef,
        refreshRef,
        0,
        { order: 0, at: 0 },
        eligibilityRef,
      ),
    );
    await view.result.current.approve({ document_id: "rev-1", revision: 3 } as never);
    // The shared success was adopted; no new operation_id was saved or
    // sent, even though eligibility would have allowed a send.
    await waitFor(() => expect(view.result.current.outcome).toBe("approved"));
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  });
});

describe("round 8, item 11: eligibility lost while the fresh save waits", () => {
  it("no record is written and nothing is sent when eligibility is lost during the seq wait", async () => {
    // Gate the first seq-lock request: the fresh save parks inside its
    // allocation wait, after the tap-time eligibility check passed.
    let releaseGate: (() => void) | undefined;
    let gateArmed = true;
    const tails = new Map<string, Promise<unknown>>();
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, callback: () => unknown) => {
          if (name === "ai-chat-app:u28:order-seq-lock" && gateArmed) {
            gateArmed = false;
            return new Promise<void>((resolve) => {
              releaseGate = resolve;
            }).then(callback);
          }
          const previous = tails.get(name) ?? Promise.resolve();
          const run = previous.then(callback);
          tails.set(
            name,
            run.then(
              () => undefined,
              () => undefined,
            ),
          );
          return run;
        },
      },
    });
    const recheck = vi.fn();
    const operations = { recheck } as unknown as Parameters<typeof useApprovalRecovery>[1];
    const projectRef: { current: string | null } = { current: "p" };
    const refreshRef: { current: () => void } = { current: vi.fn() };
    const eligibilityRef = {
      current: {
        canApprove: true,
        target: { document_id: "rev-1", revision: 3 },
      },
    } as unknown as NonNullable<Parameters<typeof useApprovalRecovery>[6]>;
    const view = renderHook(() =>
      useApprovalRecovery(
        "job-test",
        operations,
        projectRef,
        refreshRef,
        0,
        { order: 0, at: 0 },
        eligibilityRef,
      ),
    );
    const pending = view.result.current.approve({ document_id: "rev-1", revision: 3 } as never);
    await waitFor(() => expect(releaseGate).toBeDefined());
    // The detail re-read lands during the wait: the job is cancelled,
    // eligibility is gone.
    eligibilityRef.current = { canApprove: false, target: null } as never;
    releaseGate?.();
    await pending;
    expect(stored()).toBeNull();
    expect(loadUnconfirmedApproval("job-test")).toBeNull();
    expect(mocks.approve).not.toHaveBeenCalled();
    await waitFor(() => expect(view.result.current.notice).toMatch(/承認の状態が変わったため/));
  });
});

describe("round 8, item 9-C: re-settle failure notices name the actual failure stage", () => {
  it("a re-publication failure is reported as a save failure, not a deletion failure", async () => {
    seedRecord();
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === resolutionKey) throw new Error("quota");
      return original.call(this, k, value);
    });
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-seeded");
    // Re-tap while the resolution slot STILL cannot be written: the
    // same-ID recheck confirms the refusal again, but re-publication
    // fails — the deletion step is never reached.
    const approve = within(bar).getByRole("button", { name: "✓ 承認する" });
    fireEvent.click(approve);
    expect(await within(bar).findByText(/確定済みの承認結果を保存できなかったため/)).toBeTruthy();
    expect(within(bar).queryByText(/確定済みの承認記録を削除できなかったため/)).toBeNull();
    expect(within(bar).getByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-seeded");
  });
});

describe("round 8, item 9-C: eligibility loss during the re-settle keeps the refusal reason", () => {
  async function mountDirectlyConfirmedRefusal() {
    seedRecord();
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === resolutionKey) throw new Error("quota");
      return original.call(this, k, value);
    });
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-seeded");
    vi.restoreAllMocks();
    return { view, bar };
  }

  it("the eligibility-loss abort is a separate notice; the confirmed refusal reason stays", async () => {
    const { bar } = await mountDirectlyConfirmedRefusal();
    mocks.approve.mockImplementation(async () => {
      // The job stays waiting_approval but the verified target is gone:
      // eligibility is lost while the screen still shows the waiting
      // state (the reviewer's 9-C condition — with a cancelled detail
      // the reason is carried by JobBody's own refusal line instead).
      mocks.read.mockResolvedValue(fixtureNoTarget());
      window.dispatchEvent(new Event("online"));
      await new Promise((resolve) => setTimeout(resolve, 100));
      throw refusalError("acceptance_conditions_changed");
    });
    const approve = within(bar).getByRole("button", { name: "✓ 承認する" });
    fireEvent.click(approve);
    await waitFor(() => expect(stored()).toBeNull(), { timeout: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    // No new operation was sent (round 7, item 11 keeps holding)…
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    // …the eligibility-loss guidance is displayed…
    expect(
      await within(bar).findByText(/承認の状態が変わったため、新しい承認を開始できませんでした/),
    ).toBeTruthy();
    // …and the confirmed refusal's reason is STILL displayed (round 8,
    // item 9-C: round 7's setMessage erased it in exactly this case).
    expect(within(bar).getByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
  });
});
