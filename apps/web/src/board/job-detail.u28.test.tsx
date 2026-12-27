// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WindowContentProps } from "../windows/types";
import { JobDetail } from "./job-detail";
import { parseDetail } from "./types";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  go: vi.fn(),
  close: vi.fn((_key: string, done: () => void) => done()),
  cancel: vi.fn(),
  events: vi.fn(() => () => {}),
  idle: vi.fn(() => undefined),
}));

vi.mock("./api", () => ({ fetchJobDetail: mocks.read }));
vi.mock("../windows", () => ({ useWindows: () => ({ requestClose: mocks.close }) }));
vi.mock("../frame", () => ({ useOutboxEngine: () => ({}) }));
vi.mock("./landing", () => ({ useGoToConversation: () => mocks.go }));
vi.mock("../conversation/api", () => ({ fetchConversationDetail: vi.fn(), fetchMembers: vi.fn() }));
vi.mock("./store", () => {
  const operations = {
    recordRead: mocks.idle, recheck: mocks.idle, observeResults: mocks.events,
    operationFor: mocks.idle, subscribeOperation: mocks.events,
    permits: () => true, cancel: mocks.cancel, verifyOperation: mocks.idle,
  };
  return {
    beginRead: () => 1, findTitle: async () => {}, titleFor: mocks.idle,
    isMoving: (s: string) => ["running", "handoff", "queued"].includes(s), POLL_MS: 60000,
    subscribeTitles: mocks.events, operationsFor: () => operations, standalone: operations,
    elapsed: () => 0,
  };
});
// Records needs the unrelated notes/router context. Leave real Status, Times and CancelControl in use.
vi.mock("./parts", async (original) => ({
  ...(await original<typeof import("./parts")>()), Records: () => null,
}));

const time = "2026-01-10T00:00:00Z";
function fixture(status: string, conversation = true) {
  return parseDetail({
    job: {
      id: "job-test", job_type: "test", status,
      status_label: status === "waiting_approval" ? "承認待ち" : status,
      created_at: time, updated_at: time, project_id: "p",
      conversation_id: conversation ? "conv" : null, message_id: "origin",
      timing: {}, cancel_requested: false,
    },
    conversation: conversation ? { id: "conv", scope_type: "project", project_id: "p", title: "会話" } : null,
    execution_session: null, related_tasks: [], related_notes: [], arrival_history: [], successor_jobs: [],
  });
}

function mount(status: string, form: WindowContentProps["form"], conversation = true) {
  mocks.read.mockResolvedValue(fixture(status, conversation));
  const content: WindowContentProps = {
    target: { kind: "job", id: "job-test" }, dirtyId: "s13-test", windowKey: "job:job-test",
    form, requestClose: vi.fn(), registerSaveHandler: () => () => {},
  };
  return render(<JobDetail content={content} title="試験ジョブ" />);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("S13: JobDetail entry", () => {
  it("wait: separates a job reference from a write target; only the conversation button acts", async () => {
    mount("waiting_approval", "drawer");
    const summary = await screen.findByRole("region", { name: "確認してほしい内容" });
    expect(within(summary).getByText("対象ジョブ：job-test")).toBeTruthy();
    const footer = within(screen.getByTestId("s13-actions"));
    const approve = footer.getByRole("button", { name: "✓ 承認する" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    expect(mocks.go).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(document.getElementById(approve.getAttribute("aria-describedby")!)?.textContent).toContain("元の会話");
    fireEvent.click(footer.getByRole("button", { name: "会話で返信・調整" }));
    expect(mocks.close).toHaveBeenCalledTimes(1);
    expect(mocks.go).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "p", conversationId: "conv", jobId: "job-test", messageId: "origin",
    }));
  });
  it("wait without a conversation: neither action is enabled", async () => {
    mount("waiting_approval", "sheet", false);
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const buttons = within(screen.getByTestId("s13-actions")).getAllByRole("button") as HTMLButtonElement[];
    expect(buttons).toHaveLength(2);
    expect(buttons.every(b => b.disabled)).toBe(true);
  });
  it("running: does not substitute hop counts for steps; declining a stop sends nothing", async () => {
    mount("running", "drawer");
    expect(await screen.findByText("工程名・ステップ数は未確認です。")).toBeTruthy();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const footer = within(screen.getByTestId("s13-actions"));
    fireEvent.click(footer.getByRole("button", { name: "手動停止" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(footer.getByRole("button", { name: "元の会話を開く" })).toBeTruthy();
    expect(footer.queryByRole("button", { name: "✓ 承認する" })).toBeNull();
  });
  it.each(["sheet", "drawer", "floating"] as const)("reflects the host's effective form %s", async form => {
    mount("waiting_approval", form);
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const section = screen.getByTestId("s13-job-job-test");
    expect(section.querySelector("[data-s13-form]")?.getAttribute("data-s13-form")).toBe(form);
    expect(!!within(section).queryByTestId("s13-drag-handle")).toBe(form === "sheet");
  });
});
