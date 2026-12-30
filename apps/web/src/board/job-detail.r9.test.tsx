// @vitest-environment jsdom
// Review round 9 regression tests: items 4-A (detail/hook level), 9-C
// (slot-only re-settle and fresh-save failure notice), 10 (reopened
// detail keeps a directly confirmed outcome), 11 (strengthened:
// eligibility lost during the fresh save after a real re-settle).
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
  loadConfirmedResolutionEntryFor,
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
const slotKey = "ai-chat-app:u28:approval-resolution:job-test";
const entryPrefix = "ai-chat-app:u28:approval-resolution-entry:";
const refusalError = (code: string) => Object.assign(new Error(code), { status: 409, code });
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

function seedRecord(operationId: string) {
  window.localStorage.setItem(
    key,
    JSON.stringify({
      job_id: "job-test",
      operation_id: operationId,
      approval_source: "job_detail",
      document_id: "rev-1",
      revision: 3,
      project_id: "p",
      saved_at: Date.now(),
    }),
  );
}

function stored(): { operation_id: string } | null {
  const raw = window.localStorage.getItem(key);
  return raw ? (JSON.parse(raw) as { operation_id: string }) : null;
}

function failWritesFor(predicate: (k: string) => boolean) {
  const original = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    k: string,
    value: string,
  ) {
    if (predicate(k)) throw new Error("quota");
    return original.call(this, k, value);
  });
}

/** Serial locks whose Nth order-seq request (1-based, after arming) is gated. */
function installGatedSeqLocks(gateAt: number) {
  let releaseGate: (() => void) | undefined;
  let seqRequests = 0;
  const tails = new Map<string, Promise<unknown>>();
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request: (name: string, callback: () => unknown) => {
        if (name === "ai-chat-app:u28:order-seq-lock") {
          seqRequests += 1;
          if (seqRequests === gateAt) {
            return new Promise<void>((resolve) => {
              releaseGate = resolve;
            }).then(callback);
          }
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
  return {
    release: () => releaseGate?.(),
    gated: () => releaseGate !== undefined,
  };
}

function hookView() {
  const recheck = vi.fn();
  const operations = { recheck } as unknown as Parameters<typeof useApprovalRecovery>[1];
  const projectRef: { current: string | null } = { current: "p" };
  const refreshRef: { current: () => void } = { current: vi.fn() };
  const eligibilityRef = {
    current: { canApprove: true, target: { document_id: "rev-1", revision: 3 } },
  } as unknown as NonNullable<Parameters<typeof useApprovalRecovery>[6]>;
  const view = renderHook(() =>
    useApprovalRecovery("job-test", operations, projectRef, refreshRef, 0, { order: 0, at: 0 }, eligibilityRef),
  );
  return { view, eligibilityRef };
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

describe("round 9, item 4-A: a prohibiting shared result taken in before the display updates blocks the write", { timeout: 30000 }, () => {
  it.each([
    ["invalid_state", "state_changed"],
    ["target_changed", "target_gone"],
  ] as const)(
    "%s: a click from the pre-update display saves and sends nothing once the shared result is applied",
    async (kind, outcome) => {
      const { view } = hookView();
      // Capture the click handler of the CURRENT (pre-update) render:
      // its closure still sees the enabled, pre-resolution state —
      // exactly the handler a click landing in the window between the
      // shared notification and React's re-render would run.
      const staleApprove = view.result.current.approve;
      // Another tab's terminal result is published; this screen's
      // subscription processes the notification and applies it (the
      // button disables on the next render — the captured handler is
      // already in the user's hand).
      await saveUnconfirmedApproval({
        job_id: "job-test",
        operation_id: "op-other",
        approval_source: "job_detail",
        project_id: "p",
      });
      await saveApprovalResolution("job-test", "op-other", kind);
      await clearUnconfirmedApproval("job-test", "op-other");
      await waitFor(() => expect(view.result.current.outcome).toBe(outcome));
      // The stale click now runs to the save: eligibility (derived
      // from the stale detail) still passes, so only the shared
      // prohibition in the pre-write guard can stop it.
      await staleApprove({ document_id: "rev-1", revision: 3 } as never);
      // The pre-write guard refused the save: no record, no POST.
      expect(loadUnconfirmedApproval("job-test")).toBeNull();
      expect(mocks.approve).not.toHaveBeenCalled();
      expect(view.result.current.outcome).toBe(outcome);
    },
  );
});

describe("round 9, item 9-C: a slot-only confirmation is completed (entry restored) by the re-settle", () => {
  async function mountSlotOnlyRefusal() {
    seedRecord("op-seeded");
    // Slot-only state: the shared slot holds the refusal, the
    // per-operation confirmed entry was never stored, and entry
    // writes currently fail (the capacity condition that created it).
    window.localStorage.setItem(
      slotKey,
      JSON.stringify({
        job_id: "job-test",
        operation_id: "op-seeded",
        resolution: "refusal",
        at: Date.now(),
        seq: 5,
        record_seq: 0,
      }),
    );
    failWritesFor((k) => k.startsWith(entryPrefix));
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-seeded");
    expect(loadConfirmedResolutionEntryFor("job-test", "op-seeded")).toBeNull();
    // The mount's own settle never called the API (the slot already
    // confirmed the outcome) and never reached a deletion.
    expect(mocks.approve).not.toHaveBeenCalled();
    return { view, bar };
  }

  it("re-tapping first restores the confirmed entry, then starts the fresh approval", async () => {
    const { bar } = await mountSlotOnlyRefusal();
    vi.restoreAllMocks();
    mocks.approve.mockResolvedValue(success);
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(await screen.findByText("承認しました")).toBeTruthy();
    // The confirmed entry for the settled operation now exists — the
    // publication was completed, not bypassed by a bare record clear.
    expect(loadConfirmedResolutionEntryFor("job-test", "op-seeded")?.resolution).toBe("refusal");
    // Exactly one POST: the fresh approval with a NEW operation_id.
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    const freshId = (mocks.approve.mock.calls[0]?.[1] as { operationId: string }).operationId;
    expect(freshId).not.toBe("op-seeded");
    expect(stored()).toBeNull();
  });

  it("while the entry still cannot be stored, the notice names the save failure — never a deletion failure", async () => {
    const { bar } = await mountSlotOnlyRefusal();
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(
      await within(bar).findByText(/確定済みの承認結果を保存できなかったため/),
    ).toBeTruthy();
    expect(within(bar).queryByText(/確定済みの承認記録を削除できなかったため/)).toBeNull();
    // The confirmed refusal's reason stays, the record stays for a
    // later retry, and nothing was sent.
    expect(within(bar).getByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-seeded");
    expect(mocks.approve).not.toHaveBeenCalled();
  });
});

describe("round 9, item 9-C: a fresh-save failure after a successful re-settle is a separate notice", () => {
  it("keeps the settled refusal's reason in message and reports the save failure in notice", async () => {
    seedRecord("op-seeded");
    failWritesFor((k) => k === slotKey);
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-seeded");
    // Storage recovers for the settle, but the FRESH record's own save
    // now fails.
    vi.restoreAllMocks();
    failWritesFor((k) => k === key);
    // The same-ID re-confirmation returns the same refusal once more;
    // the base mock would keep refusing, but the fresh approval is
    // never sent (its save fails first), so no success is needed.
    mocks.approve.mockRejectedValueOnce(refusalError("acceptance_conditions_changed"));
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(
      await within(bar).findByText(/承認の記録を保存できなかったため、新しい承認を開始できませんでした/),
    ).toBeTruthy();
    // The refusal reason was NOT replaced by the save-failure text,
    // and the plain first-save message is not used either.
    expect(within(bar).getByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(within(bar).queryByText(/承認の記録を保存できなかったため、送信しませんでした/)).toBeNull();
    // POSTs: the initial confirmation and the same-ID re-confirmation
    // only — the fresh approval was never sent.
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    expect(stored()).toBeNull();
  });
});

describe("round 9, item 10: a reopened detail does not reclassify a directly confirmed operation", () => {
  it("keeps the confirmed refusal displayed after the reopen's re-confirmation fails on the network", async () => {
    seedRecord("op-reopen");
    failWritesFor((k) => k === slotKey);
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    const first = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const firstBar = within(first.container).getByTestId("s13-actions");
    expect(await within(firstBar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-reopen");
    first.unmount();
    // Reopen the same detail in the same tab; the automatic
    // re-confirmation of the same operation_id now fails on the
    // network. The directly confirmed refusal must stay displayed —
    // the operation must not fall back to "unconfirmed".
    vi.restoreAllMocks();
    mocks.approve.mockReset();
    mocks.approve.mockRejectedValue(new Error("offline"));
    const second = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const secondBar = within(second.container).getByTestId("s13-actions");
    expect(await within(secondBar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(within(secondBar).queryByText(/承認結果を確認できませんでした/)).toBeNull();
    expect(stored()?.operation_id).toBe("op-reopen");
  });
});

describe("round 9, item 11 (strengthened): eligibility lost during the fresh save after a re-settle", () => {
  it("sends no fresh approval when eligibility is lost while the post-settle save waits", async () => {
    seedRecord("op-1");
    // Publication fails during the mount attempt (slot unwritable):
    // the refusal is directly confirmed, the record survives.
    failWritesFor((k) => k === slotKey);
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    const { view, eligibilityRef } = (() => {
      const recheck = vi.fn();
      const operations = { recheck } as unknown as Parameters<typeof useApprovalRecovery>[1];
      const projectRef: { current: string | null } = { current: "p" };
      const refreshRef: { current: () => void } = { current: vi.fn() };
      const eligibilityRef = {
        current: { canApprove: true, target: { document_id: "rev-1", revision: 3 } },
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
      return { view, eligibilityRef };
    })();
    await waitFor(() => expect(view.result.current.outcome).toBe("refusal"));
    expect(stored()?.operation_id).toBe("op-1");
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    // Storage recovers; gate the THIRD seq allocation from here: the
    // re-settle's publication takes two, the fresh save's is third.
    vi.restoreAllMocks();
    const gate = installGatedSeqLocks(3);
    const pending = view.result.current.approve({ document_id: "rev-1", revision: 3 } as never);
    await waitFor(() => expect(gate.gated()).toBe(true), { timeout: 5000 });
    // The settle has re-confirmed the same ID (call #2) and cleared
    // the record; the fresh save is parked in its allocation.
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    expect((mocks.approve.mock.calls[1]?.[1] as { operationId: string }).operationId).toBe("op-1");
    // Eligibility is lost during that wait (the detail re-read landed
    // with the target gone).
    eligibilityRef.current = { canApprove: false, target: null } as never;
    gate.release();
    await pending;
    // No fresh record was written and no fresh POST was sent; the
    // eligibility-loss notice is shown separately.
    expect(loadUnconfirmedApproval("job-test")).toBeNull();
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(view.result.current.notice).toMatch(/承認の状態が変わったため/));
    expect(view.result.current.message).toMatch(/条件が変わったため承認できませんでした/);
  });
});
