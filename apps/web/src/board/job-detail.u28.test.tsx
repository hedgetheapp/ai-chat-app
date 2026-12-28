// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WindowContentProps } from "../windows/types";
import { JobDetail } from "./job-detail";
import { parseDetail } from "./types";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  title: vi.fn<(_project: string | null, _job: string) => string | undefined>(),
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
// Records needs the unrelated notes/router context. Leave real Status, Times and CancelControl in use.
vi.mock("./parts", async (original) => ({
  ...(await original<typeof import("./parts")>()),
  Records: () => null,
}));

const time = "2026-01-10T00:00:00Z";
function fixture(
  status: string,
  conversation = true,
  extra: { job?: Record<string, unknown>; session?: unknown; relatedNotes?: unknown[] } = {},
) {
  return parseDetail({
    job: {
      id: "job-test",
      job_type: "test",
      status,
      status_label: status === "waiting_approval" ? "承認待ち" : status,
      created_at: time,
      updated_at: time,
      project_id: "p",
      conversation_id: conversation ? "conv" : null,
      message_id: "origin",
      timing: {},
      cancel_requested: false,
      ...extra.job,
    },
    conversation: conversation
      ? { id: "conv", scope_type: "project", project_id: "p", title: "会話" }
      : null,
    execution_session: extra.session ?? null,
    related_tasks: [],
    related_notes: extra.relatedNotes ?? [],
    arrival_history: [],
    successor_jobs: [],
  });
}

function mount(
  status: string,
  form: WindowContentProps["form"],
  conversation = true,
  extra: { job?: Record<string, unknown>; session?: unknown; relatedNotes?: unknown[] } = {},
) {
  mocks.read.mockResolvedValue(fixture(status, conversation, extra));
  const content: WindowContentProps = {
    target: { kind: "job", id: "job-test" },
    dirtyId: "s13-test",
    windowKey: "job:job-test",
    form,
    requestClose: vi.fn(),
    registerSaveHandler: () => () => {},
  };
  return render(<JobDetail content={content} title="試験ジョブ" />);
}

afterEach(() => {
  cleanup();
  mocks.title.mockReset();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("S13: JobDetail entry", () => {
  const mark = { kind: "document_revision", document_id: "rev-1", revision: 3 };

  it("parseDetail keeps only the exact server-owned target, in the same job response", () => {
    const { job } = fixture("waiting_approval", true, {
      job: {
        verified_approval_target: mark,
        approval_payload: {
          verified_approval_target: { ...mark, document_id: "unverified" },
          private_body: "NOT_DISPLAYED",
        },
      },
    });
    expect(job.verified_approval_target).toEqual(mark);
    expect(job).not.toHaveProperty("approval_payload");
  });

  it.each(
    [
      undefined,
      null,
      [],
      "document_revision",
      {},
      { kind: "document_revision", document_id: "rev-1" },
      { ...mark, kind: "document" },
      { ...mark, document_id: 42 },
      { ...mark, document_id: "" },
      { ...mark, document_id: "../other" },
      { ...mark, revision: "3" },
      { ...mark, revision: 0 },
      { ...mark, revision: -1 },
      { ...mark, revision: 1.25 },
      { ...mark, revision: Number.MAX_SAFE_INTEGER + 1 },
      { ...mark, added: "private" },
    ].map((value) => ({ value })),
  )("parseDetail retains the job but nulls a missing/malformed target ($value)", ({ value }) => {
    const { job } = fixture("waiting_approval", true, {
      job: {
        verified_approval_target: value,
        approval_payload: { approval_target: mark, verified_approval_target: mark },
      },
    });
    expect(job.id).toBe("job-test");
    expect(job.verified_approval_target).toBeNull();
    expect(job).not.toHaveProperty("approval_payload");
  });

  it("does not open a comparison from a malformed public projection or a nested payload marker", async () => {
    const get = vi.fn();
    vi.stubGlobal("fetch", get);
    try {
      mount("waiting_approval", "drawer", true, {
        job: {
          result_message_id: "r",
          verified_approval_target: { ...mark, extra: "private" },
          approval_payload: { verified_approval_target: mark },
        },
      });
      const summary = within(await screen.findByRole("region", { name: "確認してほしい内容" }));
      expect(summary.getByText(/承認する操作・変更対象：未確認/)).toBeTruthy();
      expect(summary.queryByRole("button", { name: "この改訂の差分を見る" })).toBeNull();
      expect(summary.getByRole("button", { name: "会話の承認依頼を読む" })).toBeTruthy();
      expect(get).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("reads only the stored revision and never displays a newer comparison", async () => {
    const get = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        proposal: {
          id: "rev-1",
          revision: 4,
          doc_status: "proposal",
          project_id: "p",
          base_document_id: "base-1",
          base_document_revision: 2,
          content_md: "LATER-EDIT",
        },
        base: {
          id: "base-1",
          revision: 2,
          doc_status: "canonical",
          project_id: "p",
          content_md: "Before",
        },
      }),
    });
    vi.stubGlobal("fetch", get);
    try {
      mount("waiting_approval", "drawer", true, {
        job: {
          result_message_id: "r",
          verified_approval_target: {
            kind: "document_revision",
            document_id: "rev-1",
            revision: 3,
          },
        },
      });
      const open = await screen.findByRole("button", { name: "この改訂の差分を見る" });
      expect(screen.getByText(/対象：rev-1、改訂番号：3/)).toBeTruthy();
      expect(get).not.toHaveBeenCalled();
      fireEvent.click(open);
      await screen.findByText("指定された版の差分を確認できません。");
      expect(screen.queryByText("LATER-EDIT")).toBeNull();
      expect(get).toHaveBeenCalledWith(
        "/api/v1/documents/rev-1/revision-comparison",
        expect.objectContaining({ method: "GET" }),
      );
      get.mockResolvedValue({
        ok: true,
        json: async () => ({
          proposal: {
            id: "rev-1",
            revision: 3,
            doc_status: "proposal",
            project_id: "p",
            base_document_id: "base-1",
            base_document_revision: 2,
            content_md: "After",
            body_md: "NOT_THE_WIRE_BODY",
          },
          base: {
            id: "base-1",
            revision: 2,
            doc_status: "canonical",
            project_id: "p",
            content_md: "Before",
          },
        }),
      });
      fireEvent.click(open);
      await screen.findByText("After");
      expect(screen.getByText("Before")).toBeTruthy();
      expect(screen.queryByText("NOT_THE_WIRE_BODY")).toBeNull();
      expect(get).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenNthCalledWith(
        2,
        "/api/v1/documents/rev-1/revision-comparison",
        expect.objectContaining({ method: "GET" }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("does not display a body_md-only comparison even when the declared revision matches", async () => {
    const get = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        proposal: {
          id: "rev-1",
          revision: 3,
          doc_status: "proposal",
          project_id: "p",
          base_document_id: "base-1",
          base_document_revision: 2,
          body_md: "UNKNOWN_BODY",
        },
        base: {
          id: "base-1",
          revision: 2,
          doc_status: "canonical",
          project_id: "p",
          content_md: "Before",
        },
      }),
    });
    vi.stubGlobal("fetch", get);
    try {
      mount("waiting_approval", "drawer", true, {
        job: { result_message_id: "r", verified_approval_target: mark },
      });
      fireEvent.click(await screen.findByRole("button", { name: "この改訂の差分を見る" }));
      await screen.findByText("指定された版の差分を確認できません。");
      expect(screen.queryByText("UNKNOWN_BODY")).toBeNull();
      expect(screen.queryByText("Before")).toBeNull();
      expect(screen.queryByRole("region", { name: "指定版の比較" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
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
    expect(
      document.getElementById(approve.getAttribute("aria-describedby")!)?.textContent,
    ).toContain("元の会話");
    fireEvent.click(footer.getByRole("button", { name: "会話で返信・調整" }));
    expect(mocks.close).toHaveBeenCalledTimes(1);
    expect(mocks.go).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p",
        conversationId: "conv",
        jobId: "job-test",
        messageId: "origin",
      }),
    );
  });
  it("wait without a conversation: neither action is enabled", async () => {
    mount("waiting_approval", "sheet", false);
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const buttons = within(screen.getByTestId("s13-actions")).getAllByRole(
      "button",
    ) as HTMLButtonElement[];
    expect(buttons).toHaveLength(2);
    expect(buttons.every((b) => b.disabled)).toBe(true);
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
  it.each([false, true])(
    "copies the public execution id, reports clipboard failure=%s",
    async (fail) => {
      const writeText = fail
        ? vi.fn().mockRejectedValue(new Error("denied"))
        : vi.fn().mockResolvedValue(undefined);
      // Shadow the optional Clipboard API, not the entire navigator object.
      const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      try {
        mount("running", "drawer", true, {
          session: { id: "exec-42", provider_session_id: "private-provider" },
        });
        await screen.findByText("AI実行セッションID：exec-42");
        fireEvent.click(screen.getByRole("button", { name: "AI実行セッションIDをコピー" }));
        expect(writeText).toHaveBeenCalledWith("exec-42");
        expect(
          await screen.findByText(fail ? "コピーできませんでした" : "コピーしました"),
        ).toBeTruthy();
        expect(screen.queryByText(/private-provider/)).toBeNull();
      } finally {
        if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
    },
  );
  it.each([null, "", "  "])(
    "never substitutes another id when execution id is missing (%s)",
    async (id) => {
      mount("running", "sheet", true, { session: { id, provider_session_id: "private-provider" } });
      expect(await screen.findByText("AI実行セッションID：未確認")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "AI実行セッションIDをコピー" })).toBeNull();
      expect(screen.queryByText(/private-provider/)).toBeNull();
    },
  );
  it("labels the matched public board title as context, not an approval target or revision", async () => {
    mocks.title.mockReturnValue("日別タスクの整理");
    mount("waiting_approval", "drawer");
    const region = within(await screen.findByRole("region", { name: "確認してほしい内容" }));
    expect(mocks.title).toHaveBeenCalledWith("p", "job-test");
    expect(region.getByText("ボード上のジョブ名：日別タスクの整理")).toBeTruthy();
    expect(region.getByText(/承認する操作・変更対象：未確認/)).toBeTruthy();
    expect(region.queryByText(/差分を見る/)).toBeNull();
    expect(mocks.go).not.toHaveBeenCalled();
  });
  it("summarizes the persisted job approval and opens the request read-only, without inventing a domain target", async () => {
    mount("waiting_approval", "drawer", true, {
      job: {
        result_message_id: "request-msg",
        target_member_name: "担当A",
        // A payload can contain arbitrary fields. The board parser must still ignore them.
        approval_payload: {
          operation: "example",
          document_id: "doc-unverified",
          text: "NOT_DISPLAYED",
        },
      },
      relatedNotes: [{ id: "doc-unverified", title: "改訂らしい文書", doc_status: "proposal" }],
    });
    const summary = within(await screen.findByRole("region", { name: "確認してほしい内容" }));
    expect(summary.getByText("確認内容：この依頼に対する後続作業の承認")).toBeTruthy();
    expect(
      summary.getByText(
        "承認成立時、このジョブは完了し、同じ担当（担当A）の後続ジョブが受付されます。",
      ),
    ).toBeTruthy();
    expect(summary.getByText(/承認する操作・変更対象：未確認/)).toBeTruthy();
    expect(summary.queryByText(/NOT_DISPLAYED|doc-unverified|差分を見る/)).toBeNull();
    const approval = within(screen.getByTestId("s13-actions")).getByRole("button", {
      name: "✓ 承認する",
    }) as HTMLButtonElement;
    expect(approval.disabled).toBe(true);
    fireEvent.click(approval);
    expect(mocks.go).not.toHaveBeenCalled();
    fireEvent.click(summary.getByRole("button", { name: "会話の承認依頼を読む" }));
    expect(mocks.go).toHaveBeenCalledWith(
      expect.objectContaining({
        row: "result",
        projectId: "p",
        conversationId: "conv",
        jobId: "job-test",
        messageId: "request-msg",
      }),
    );
    expect(mocks.cancel).not.toHaveBeenCalled();
  });
  it.each([
    { result_message_id: null },
    { result_message_id: "" },
    { result_message_id: "  " },
    { result_message_id: "origin" },
    { result_message_id: "r", conversation_id: "other" },
    { result_message_id: "r", project_id: "other" },
  ])("leaves an unmatched request unresolved (%j)", async (job) => {
    mount("waiting_approval", "drawer", true, { job });
    const summary = within(await screen.findByRole("region", { name: "確認してほしい内容" }));
    expect(summary.getByText(/承認する操作・変更対象：未確認/)).toBeTruthy();
    expect(summary.queryByText(/確認内容：この依頼/)).toBeNull();
    expect(summary.queryByRole("button", { name: "会話の承認依頼を読む" })).toBeNull();
    expect(summary.queryByText(/差分を見る/)).toBeNull();
    expect(mocks.go).not.toHaveBeenCalled();
  });
  it("does not treat a result id alone as a matched request without a conversation", async () => {
    mount("waiting_approval", "drawer", false, { job: { result_message_id: "request-msg" } });
    const summary = within(await screen.findByRole("region", { name: "確認してほしい内容" }));
    expect(summary.queryByRole("button", { name: "会話の承認依頼を読む" })).toBeNull();
    expect(summary.getByText(/承認する操作・変更対象：未確認/)).toBeTruthy();
  });
  it.each(["sheet", "drawer", "floating"] as const)(
    "reflects the host's effective form %s",
    async (form) => {
      mount("waiting_approval", form);
      await screen.findByRole("region", { name: "確認してほしい内容" });
      const section = screen.getByTestId("s13-job-job-test");
      expect(section.querySelector("[data-s13-form]")?.getAttribute("data-s13-form")).toBe(form);
      expect(!!within(section).queryByTestId("s13-drag-handle")).toBe(form === "sheet");
    },
  );
});
