// @vitest-environment jsdom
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
  loadApprovalResolution,
  loadApprovalResolutionMeta,
  loadPendingBoardRefreshes,
  saveApprovalResolution,
  saveUnconfirmedApproval,
} from "./approval-unconfirmed";
import { JobDetail, useApprovalRecovery } from "./job-detail";
import { Status } from "./parts";
import type { Operations } from "./store";
import { parseDetail, parseVerifiedApprovalTargetDetailed } from "./types";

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

// Round 8, item 10-A: normal allocation/publication premises a working
// shared lock manager; the environment provides one explicitly
// (individual tests may replace it with rejecting/custom managers).
beforeEach(() => {
  installSerialLocks();
});

afterEach(() => {
  cleanup();
  mocks.title.mockReset();
  window.localStorage.clear();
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
      expect(summary.queryByRole("button", { name: "対象ノートを開く" })).toBeNull();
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

describe("U-22 S13 card note actions", () => {
  const mark = { kind: "document_revision", document_id: "rev-1", revision: 3 };
  async function summary() {
    return within(await screen.findByRole("region", { name: "確認してほしい内容" }));
  }
  type Posted = {
    operation_id: string;
    title: string;
    content_md: string;
    project_id: string;
    doc_kind: string;
    doc_status: string;
  };
  function payload(args: readonly unknown[] | undefined): Posted {
    if (!args) throw new Error("expected a recorded fetch call");
    const init = args[1] as RequestInit;
    return JSON.parse(String(init.body)) as Posted;
  }
  function created(body: Posted, overrides: Record<string, unknown> = {}) {
    return {
      ok: true,
      redirected: false,
      json: async () => ({
        document: {
          id: "created-note",
          ...body,
          revision: 1,
          is_pinned_context: 0,
          is_favorite: 0,
          created_at: time,
          updated_at: time,
          base_document_id: null,
          base_document_revision: null,
          author: {
            type: "user",
            member_id: null,
            display_name: null,
            model_snapshot: null,
            effort_snapshot: null,
          },
          ...overrides,
        },
      }),
    };
  }
  const successFetch = () =>
    vi.fn(async (_url: string, init: RequestInit) => created(payload([_url, init])));

  it("opens only the verified proposal ID with the existing note window and trigger", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    try {
      mount("waiting_approval", "drawer", true, {
        job: { result_message_id: "request-msg", verified_approval_target: mark },
      });
      const card = await summary();
      const trigger = card.getByRole("button", { name: "対象ノートを開く" });
      expect(fetcher).not.toHaveBeenCalled();
      expect(mocks.open).not.toHaveBeenCalled();
      fireEvent.click(trigger);
      expect(mocks.open).toHaveBeenCalledTimes(1);
      expect(mocks.open).toHaveBeenCalledWith(
        expect.objectContaining({ target: { kind: "note", id: "rev-1" }, triggerElement: trigger }),
      );
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("writes the exact public template only on click and opens a confirmed draft", async () => {
    const fetcher = successFetch();
    vi.stubGlobal("fetch", fetcher);
    mocks.title.mockReturnValue("  日別整理  ");
    try {
      mount("waiting_approval", "drawer", true, {
        job: {
          result_message_id: "request-msg",
          target_member_name: "担当A",
          verified_approval_target: mark,
          error: { code: "公開理由", message: "確認が必要" },
          approval_payload: { private_body: "SECRET", document_id: "unverified" },
        },
      });
      const card = await summary();
      const trigger = card.getByRole("button", {
        name: "ジョブ内容をノートに送る",
      }) as HTMLButtonElement;
      expect(fetcher).not.toHaveBeenCalled();
      fireEvent.click(trigger);
      fireEvent.click(trigger);
      await card.findByText("ノートを作成しました");
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledWith(
        "/api/v1/documents",
        expect.objectContaining({ method: "POST", credentials: "same-origin" }),
      );
      expect(payload(fetcher.mock.calls[0])).toEqual({
        title: "確認依頼：日別整理",
        content_md: [
          "対象ジョブ：job-test",
          "状態：承認待ち",
          "確認内容：この依頼に対する後続作業の承認",
          "承認成立時：このジョブは完了し、同じ担当（担当A）の後続ジョブが受付されます。",
          "依頼本文のメッセージID：request-msg",
          "承認する操作：文書改訂（対象：rev-1、改訂番号：3）",
          "ジョブに記録された理由：公開理由 / 確認が必要",
        ].join("\n"),
        project_id: "p",
        doc_kind: "project_note",
        doc_status: "draft",
        operation_id: expect.stringMatching(
          /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i,
        ),
      });
      expect(mocks.open).toHaveBeenCalledWith(
        expect.objectContaining({
          target: { kind: "note", id: "created-note" },
          triggerElement: trigger,
        }),
      );
      expect(trigger.disabled).toBe(true);
      fireEvent.click(trigger);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["refusal", "unknown", "wrong-project"] as const)(
    "explicit retry preserves the complete original operation after %s",
    async (mode) => {
      const fetcher = successFetch();
      if (mode === "refusal") {
        fetcher.mockImplementationOnce(
          async () =>
            ({
              ok: false,
              redirected: false,
              status: 403,
              json: async () => ({ error: "FORBIDDEN" }),
            }) as unknown as ReturnType<typeof created>,
        );
      } else if (mode === "unknown") {
        fetcher.mockRejectedValueOnce(new Error("response lost"));
      } else {
        fetcher.mockImplementationOnce(async (_url, init) =>
          created(payload([_url, init]), { project_id: "other" }),
        );
      }
      vi.stubGlobal("fetch", fetcher);
      try {
        mount("waiting_approval", "sheet", true, {
          job: { result_message_id: "request-msg", target_member_name: " " },
        });
        const card = await summary();
        const trigger = card.getByRole("button", {
          name: "ジョブ内容をノートに送る",
        }) as HTMLButtonElement;
        expect(fetcher).not.toHaveBeenCalled();
        fireEvent.click(trigger);
        await card.findByText(
          mode === "refusal"
            ? "作成できませんでした：FORBIDDEN"
            : "作成できたか確認できません。同じボタンで再試行できます。",
        );
        expect(trigger.disabled).toBe(false);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(mocks.open).not.toHaveBeenCalled();
        const first = payload(fetcher.mock.calls[0]);
        expect(first.title).toBe("確認依頼：job-test");
        expect(first.content_md).toContain("同じ担当の後続ジョブが受付されます。");
        expect(first.content_md).toContain("承認する操作・変更対象：未確認");
        fireEvent.click(trigger);
        await card.findByText("ノートを作成しました");
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(payload(fetcher.mock.calls[1])).toEqual(first);
        expect(mocks.open).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("does not expose an unverifiable target; without a matched request sends only the public minimum", async () => {
    const fetcher = successFetch();
    vi.stubGlobal("fetch", fetcher);
    try {
      mount("waiting_approval", "drawer", true, {
        job: {
          result_message_id: "origin",
          verified_approval_target: mark,
          approval_payload: { secret: "SECRET", document_id: "private" },
        },
      });
      const card = await summary();
      expect(card.queryByRole("button", { name: "対象ノートを開く" })).toBeNull();
      fireEvent.click(card.getByRole("button", { name: "ジョブ内容をノートに送る" }));
      await card.findByText("ノートを作成しました");
      expect(payload(fetcher.mock.calls[0]).content_md).toBe(
        ["対象ジョブ：job-test", "状態：承認待ち", "承認する操作・変更対象：未確認"].join("\n"),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not offer either note action without a project", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    try {
      mount("waiting_approval", "drawer", true, {
        job: { project_id: null, result_message_id: "request-msg", verified_approval_target: mark },
      });
      const card = await summary();
      expect(card.queryByRole("button", { name: "対象ノートを開く" })).toBeNull();
      expect(card.queryByRole("button", { name: "ジョブ内容をノートに送る" })).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("holds the original operation if a refresh changes the public inputs", async () => {
    const fetcher = successFetch().mockRejectedValueOnce(new Error("response lost"));
    vi.stubGlobal("fetch", fetcher);
    try {
      mount("waiting_approval", "drawer", true, { job: { result_message_id: "request-msg" } });
      const card = await summary();
      const trigger = card.getByRole("button", {
        name: "ジョブ内容をノートに送る",
      }) as HTMLButtonElement;
      fireEvent.click(trigger);
      await card.findByText("作成できたか確認できません。同じボタンで再試行できます。");
      mocks.read.mockResolvedValue(
        fixture("waiting_approval", true, { job: { result_message_id: "changed" } }),
      );
      window.dispatchEvent(new Event("online"));
      await waitFor(() => expect(trigger.disabled).toBe(true));
      expect(card.getByText(/確認内容が変わったため/)).toBeTruthy();
      fireEvent.click(trigger);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(mocks.open).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a stale detail read with a cached project disables writing", async () => {
    const fetcher = successFetch();
    vi.stubGlobal("fetch", fetcher);
    try {
      mount("waiting_approval", "drawer", true, {
        job: { result_message_id: "request-msg", verified_approval_target: mark },
      });
      const card = await summary();
      const trigger = card.getByRole("button", {
        name: "ジョブ内容をノートに送る",
      }) as HTMLButtonElement;
      mocks.read.mockRejectedValue(new Error("offline"));
      window.dispatchEvent(new Event("online"));
      await waitFor(() => expect(trigger.disabled).toBe(true));
      expect(card.queryByRole("button", { name: "対象ノートを開く" })).toBeNull();
      fireEvent.click(trigger);
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a confirmed save does not become a write retry if the note window cannot open", async () => {
    const fetcher = successFetch();
    vi.stubGlobal("fetch", fetcher);
    mocks.open.mockImplementationOnce(() => {
      throw new Error("window failure");
    });
    try {
      mount("waiting_approval", "drawer");
      const card = await summary();
      const trigger = card.getByRole("button", {
        name: "ジョブ内容をノートに送る",
      }) as HTMLButtonElement;
      fireEvent.click(trigger);
      await card.findByText("ノートを作成しました。ノート一覧から開いてください。");
      expect(trigger.disabled).toBe(true);
      fireEvent.click(trigger);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses only a single fixed line for a public reason, without introducing Markdown images", async () => {
    const fetcher = successFetch();
    vi.stubGlobal("fetch", fetcher);
    try {
      mount("waiting_approval", "drawer", true, {
        job: {
          error: {
            code: "READ_TIMEOUT",
            message: "公開情報\n![x](https://example.invalid/a) <img>",
          },
        },
      });
      const card = await summary();
      fireEvent.click(card.getByRole("button", { name: "ジョブ内容をノートに送る" }));
      await card.findByText("ノートを作成しました");
      expect(payload(fetcher.mock.calls[0]).content_md.split("\n")).toEqual([
        "対象ジョブ：job-test",
        "状態：承認待ち",
        "承認する操作・変更対象：未確認",
        "ジョブに記録された理由：READ_TIMEOUT / 公開情報 !\\[x\\](https://example.invalid/a) \\<img\\>",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not open the completed write after its card was dismissed", async () => {
    let finish: (() => void) | undefined;
    const fetcher = successFetch().mockImplementationOnce(async (_url, init) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return created(payload([_url, init]));
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      const view = mount("waiting_approval", "drawer");
      const trigger = (await summary()).getByRole("button", {
        name: "ジョブ内容をノートに送る",
      }) as HTMLButtonElement;
      fireEvent.click(trigger);
      await waitFor(() => expect(finish).toBeTypeOf("function"));
      expect(trigger.disabled).toBe(true);
      view.unmount();
      finish?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.open).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("U-28 instant approve (job_detail mode)", () => {
  const mark = { kind: "document_revision", document_id: "rev-1", revision: 3 };
  const key = "ai-chat-app:u28:unconfirmed-approval:job-test";
  const success = { status: "completed", successor_job_id: "job-next" };

  async function mountVerified() {
    const view = mount("waiting_approval", "drawer", true, {
      job: { result_message_id: "request-msg", verified_approval_target: mark },
    });
    await screen.findByRole("region", { name: "確認してほしい内容" });
    return view;
  }
  function footer() {
    return within(screen.getByTestId("s13-actions"));
  }
  function stored(): { operation_id: string; document_id?: string; revision?: number } | null {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }
  function seedRecord(operationId = "op-seeded") {
    window.localStorage.setItem(
      key,
      JSON.stringify({
        job_id: "job-test",
        operation_id: operationId,
        approval_source: "job_detail",
        document_id: "rev-1",
        revision: 3,
      }),
    );
  }
  const refusal = (code: string) => Object.assign(new Error(code), { status: 409, code });
  function approveCall(index: number): {
    jobId: unknown;
    operationId: string;
    approvalSource: string;
  } {
    const call = mocks.approve.mock.calls[index];
    if (!call) throw new Error("expected an approve call");
    const params = call[1] as { operationId: string; approvalSource: string };
    return {
      jobId: call[0],
      operationId: params.operationId,
      approvalSource: params.approvalSource,
    };
  }

  it("distinguishes an explicit server null from a parse failure", () => {
    expect(parseVerifiedApprovalTargetDetailed(null)).toEqual({ state: "explicit_null" });
    expect(parseVerifiedApprovalTargetDetailed(mark)).toEqual({ state: "target", target: mark });
    expect(parseVerifiedApprovalTargetDetailed(undefined)).toEqual({ state: "invalid" });
    expect(parseVerifiedApprovalTargetDetailed({ ...mark, revision: "3" })).toEqual({
      state: "invalid",
    });
    expect(parseVerifiedApprovalTargetDetailed({ ...mark, extra: 1 })).toEqual({
      state: "invalid",
    });
  });

  it("enables approve only for the verified target, persists before sending, and confirms success", async () => {
    let atSendTime: string | null = null;
    mocks.approve.mockImplementation(async () => {
      atSendTime = window.localStorage.getItem(key);
      return success;
    });
    await mountVerified();
    const bar = footer();
    // §6: the target name/version stays next to the fixed action bar.
    expect(bar.getByText("対象：rev-1（改訂番号：3）")).toBeTruthy();
    const approve = bar.getByRole("button", { name: "✓ 承認する" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    // The confirmed success is shown as the JobBody status (the waiting-only
    // action bar ends with the confirmation, review item 5).
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    const params = approveCall(0);
    expect(params.jobId).toBe("job-test");
    expect(params.approvalSource).toBe("job_detail");
    // The record (with the same operation_id) already existed at send time.
    expect(atSendTime).not.toBeNull();
    const saved = JSON.parse(atSendTime!) as {
      operation_id: string;
      document_id: string;
      revision: number;
    };
    expect(saved.operation_id).toBe(params.operationId);
    expect(saved.document_id).toBe("rev-1");
    expect(saved.revision).toBe(3);
    // Success is a terminal outcome: the record is gone.
    expect(stored()).toBeNull();
  });

  it("does not send when the pre-send persistence fails", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    await mountVerified();
    const bar = footer();
    fireEvent.click(bar.getByRole("button", { name: "✓ 承認する" }));
    expect(await bar.findByText(/保存できなかったため、送信しませんでした/)).toBeTruthy();
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("keeps the record on network failure, suppresses new approval and reject paths, and resends the same ID", async () => {
    mocks.approve.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(success);
    await mountVerified();
    const bar = footer();
    fireEvent.click(bar.getByRole("button", { name: "✓ 承認する" }));
    const recheck = await bar.findByRole("button", { name: "承認結果を再確認" });
    const first = stored();
    expect(first?.operation_id).toBeTruthy();
    expect((bar.getByRole("button", { name: "✓ 承認する" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (bar.getByRole("button", { name: "会話で返信・調整" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(mocks.go).not.toHaveBeenCalled();
    fireEvent.click(recheck);
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    expect(approveCall(1).operationId).toBe(first!.operation_id);
    expect(stored()).toBeNull();
  });

  it("auto-resends the same operation_id when the detail is reopened with a record", async () => {
    seedRecord();
    mocks.approve.mockResolvedValue(success);
    // Not mountVerified(): the auto-resend can confirm success before the
    // waiting-only summary card is ever painted (review item 5 ends it).
    mount("waiting_approval", "drawer", true, {
      job: { result_message_id: "request-msg", verified_approval_target: mark },
    });
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    expect(approveCall(0).operationId).toBe("op-seeded");
    expect(stored()).toBeNull();
  });

  it("keeps suppression while an auto-resend stays unconfirmed", async () => {
    seedRecord();
    mocks.approve.mockRejectedValue(new Error("offline"));
    await mountVerified();
    const bar = footer();
    await bar.findByRole("button", { name: "承認結果を再確認" });
    expect(stored()?.operation_id).toBe("op-seeded");
    expect(
      (bar.getByRole("button", { name: "会話で返信・調整" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("clears the record on a definitive acceptance refusal", async () => {
    mocks.approve.mockRejectedValue(refusal("acceptance_conditions_changed"));
    await mountVerified();
    const bar = footer();
    fireEvent.click(bar.getByRole("button", { name: "✓ 承認する" }));
    expect(await bar.findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()).toBeNull();
    expect(bar.queryByRole("button", { name: "承認結果を再確認" })).toBeNull();
  });

  it("clears on approval_target_changed only when expiry is confirmed by an explicit null", async () => {
    mocks.approve.mockRejectedValue(refusal("approval_target_changed"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "waiting_approval",
      target: { state: "explicit_null" },
    });
    await mountVerified();
    const bar = footer();
    fireEvent.click(bar.getByRole("button", { name: "✓ 承認する" }));
    expect(await bar.findByText(/承認対象が変わっていたため/)).toBeTruthy();
    expect(stored()).toBeNull();
    // No re-verifiable target remains: the button stays disabled.
    expect((bar.getByRole("button", { name: "✓ 承認する" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("clears on approval_target_changed when the re-read version differs from the saved one", async () => {
    mocks.approve.mockRejectedValue(refusal("approval_target_changed"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "waiting_approval",
      target: { state: "target", target: { ...mark, revision: 4 } },
    });
    await mountVerified();
    const bar = footer();
    fireEvent.click(bar.getByRole("button", { name: "✓ 承認する" }));
    expect(await bar.findByText(/承認対象が変わっていたため/)).toBeTruthy();
    expect(stored()).toBeNull();
  });

  it("keeps the record when the re-read target is uninterpretable", async () => {
    mocks.approve.mockRejectedValue(refusal("approval_target_changed"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "waiting_approval",
      target: { state: "invalid" },
    });
    await mountVerified();
    const bar = footer();
    fireEvent.click(bar.getByRole("button", { name: "✓ 承認する" }));
    expect(await bar.findByText(/承認結果を確認できませんでした/)).toBeTruthy();
    expect(stored()).not.toBeNull();
    expect(bar.getByRole("button", { name: "承認結果を再確認" })).toBeTruthy();
  });

  it("clears on invalid_state only when the job is confirmed terminal, without claiming a refresh otherwise", async () => {
    mocks.approve.mockRejectedValue(refusal("invalid_state"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "waiting_approval",
      target: { state: "explicit_null" },
    });
    await mountVerified();
    const bar = footer();
    fireEvent.click(bar.getByRole("button", { name: "✓ 承認する" }));
    expect(await bar.findByText(/承認結果を確認できませんでした/)).toBeTruthy();
    expect(bar.queryByText(/最新の状態を表示しています/)).toBeNull();
    expect(stored()).not.toBeNull();
    // Terminal is confirmed by the re-check, and the detail GET now returns
    // the real terminal state: only once that state is on screen may the
    // "latest state is displayed" notice appear (outside the action bar,
    // which unmounts with the waiting state).
    mocks.targetState.mockResolvedValue({
      jobStatus: "completed",
      target: { state: "explicit_null" },
    });
    mocks.read.mockResolvedValue(fixture("completed", true, { job: { result_message_id: "r" } }));
    fireEvent.click(bar.getByRole("button", { name: "承認結果を再確認" }));
    expect(
      await screen.findByText(/状態が変わっていました。最新の状態を表示しています。/),
    ).toBeTruthy();
    expect(stored()).toBeNull();
    expect(screen.queryByRole("button", { name: "✓ 承認する" })).toBeNull();
  });

  it("keeps approval disabled after invalid_state when the display re-read fails", async () => {
    mocks.approve.mockRejectedValue(refusal("invalid_state"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "completed",
      target: { state: "explicit_null" },
    });
    await mountVerified();
    const bar = footer();
    mocks.read.mockRejectedValue(new Error("offline"));
    fireEvent.click(bar.getByRole("button", { name: "✓ 承認する" }));
    expect(await bar.findByText(/最新の状態を取得しています/)).toBeTruthy();
    // The record itself is terminated (terminal state confirmed), but the
    // approval must not be re-enabled and the latest state must not be
    // claimed as displayed while the screen still shows waiting_approval.
    expect(stored()).toBeNull();
    expect(bar.queryByText(/最新の状態を表示しています/)).toBeNull();
    expect((bar.getByRole("button", { name: "✓ 承認する" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("keeps the same operation_id on fingerprint_mismatch and never reissues", async () => {
    mocks.approve.mockRejectedValue(refusal("fingerprint_mismatch"));
    await mountVerified();
    const bar = footer();
    fireEvent.click(bar.getByRole("button", { name: "✓ 承認する" }));
    expect(await bar.findByText(/照合できませんでした/)).toBeTruthy();
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    expect(stored()?.operation_id).toBe(approveCall(0).operationId);
    expect((bar.getByRole("button", { name: "✓ 承認する" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("keeps the record on a 5xx response", async () => {
    mocks.approve.mockRejectedValue(Object.assign(new Error("boom"), { status: 500, code: null }));
    await mountVerified();
    const bar = footer();
    fireEvent.click(bar.getByRole("button", { name: "✓ 承認する" }));
    expect(await bar.findByText(/承認結果を確認できませんでした/)).toBeTruthy();
    expect(stored()).not.toBeNull();
  });
});

describe("U-28 review fixes (recovery independent of the waiting-only action bar)", {
  timeout: 30000,
}, () => {
  const mark = { kind: "document_revision", document_id: "rev-1", revision: 3 };
  const key = "ai-chat-app:u28:unconfirmed-approval:job-test";
  const success = { status: "completed", successor_job_id: "job-next" };

  function seedRecord(operationId = "op-seeded") {
    window.localStorage.setItem(
      key,
      JSON.stringify({
        job_id: "job-test",
        operation_id: operationId,
        approval_source: "job_detail",
        document_id: "rev-1",
        revision: 3,
      }),
    );
  }
  function stored(): { operation_id: string } | null {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }
  function mountStatus(status: string) {
    return mount(status, "drawer", true, {
      job: { result_message_id: "request-msg", verified_approval_target: mark },
    });
  }

  it.each(["completed", "cancelled"])(
    "recovers a seeded record on revisit even though the job is already %s",
    async (status) => {
      seedRecord();
      mocks.approve.mockResolvedValue(success);
      mountStatus(status);
      await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
      expect(mocks.approve.mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({ operationId: "op-seeded", approvalSource: "job_detail" }),
      );
      await waitFor(() => expect(stored()).toBeNull(), { timeout: 5000 });
    },
  );

  it("offers a manual recheck in a terminal state and resolves with the same ID", async () => {
    seedRecord();
    mocks.approve.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(success);
    mountStatus("completed");
    const bar = within(await screen.findByTestId("s13-actions"));
    const recheck = await bar.findByRole("button", { name: "承認結果を再確認" });
    expect(stored()?.operation_id).toBe("op-seeded");
    fireEvent.click(recheck);
    await waitFor(() => expect(stored()).toBeNull(), { timeout: 5000 });
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    expect(mocks.approve.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ operationId: "op-seeded" }),
    );
    expect(bar.queryByRole("button", { name: "承認結果を再確認" })).toBeNull();
  });

  it("resends the same ID when connectivity returns (online) in the detail", async () => {
    seedRecord();
    mocks.approve.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(success);
    mountStatus("waiting_approval");
    const bar = within(await screen.findByTestId("s13-actions"));
    await bar.findByRole("button", { name: "承認結果を再確認" });
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(stored()).toBeNull(), { timeout: 5000 });
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    expect(mocks.approve.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ operationId: "op-seeded" }),
    );
  });

  it("keeps the confirmed success visible after the detail re-read shows completed", async () => {
    mocks.approve.mockResolvedValue(success);
    const view = mountStatus("waiting_approval");
    await screen.findByRole("region", { name: "確認してほしい内容" });
    mocks.read.mockResolvedValue(fixture("completed", true, { job: { result_message_id: "r" } }));
    const bar = within(view.container).getByTestId("s13-actions");
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    // The waiting-only action bar unmounts; the confirmed result stays.
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "✓ 承認する" })).toBeNull();
    expect(stored()).toBeNull();
  });

  it("keeps the confirmed success visible when the detail re-read fails", async () => {
    mocks.approve.mockResolvedValue(success);
    const view = mountStatus("waiting_approval");
    await screen.findByRole("region", { name: "確認してほしい内容" });
    mocks.read.mockRejectedValue(new Error("offline"));
    const bar = within(view.container).getByTestId("s13-actions");
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(stored()).toBeNull();
  });

  // Review item 5: the completed status confirmed by the approve response
  // itself must replace the waiting display even when the detail GET fails
  // afterwards — no waiting-only card, status or guidance may coexist with
  // the confirmed success.
  it("ends the waiting-only display on a confirmed success even when the detail re-read fails", async () => {
    mocks.approve.mockResolvedValue(success);
    const view = mountStatus("waiting_approval");
    await screen.findByRole("region", { name: "確認してほしい内容" });
    mocks.read.mockRejectedValue(new Error("offline"));
    const bar = within(view.container).getByTestId("s13-actions");
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(await screen.findByText("承認しました")).toBeTruthy();
    // The waiting-only summary card and its reject-and-re-request guidance
    // are gone, and the status badge no longer says waiting.
    expect(screen.queryByRole("region", { name: "確認してほしい内容" })).toBeNull();
    expect(screen.queryByText(/状態：承認待ち/)).toBeNull();
    expect(screen.queryByText(/承認する操作・変更対象：未確認/)).toBeNull();
    expect(screen.queryByText("承認待ち")).toBeNull();
    expect(screen.queryByRole("button", { name: "✓ 承認する" })).toBeNull();
    expect(stored()).toBeNull();
  });

  it("notifies the board on success directly, not via the detail re-read", async () => {
    mocks.approve.mockResolvedValue(success);
    const view = mountStatus("waiting_approval");
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    await screen.findByText("承認しました");
    expect(mocks.idle).toHaveBeenCalledWith("p", "job-test", true);
  });

  it("still notifies the board when the detail is closed before the success arrives", async () => {
    let resolveApprove: ((value: typeof success) => void) | undefined;
    mocks.approve.mockImplementation(
      () =>
        new Promise<typeof success>((resolve) => {
          resolveApprove = resolve;
        }),
    );
    const view = mountStatus("waiting_approval");
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    view.unmount();
    resolveApprove?.(success);
    await waitFor(() => expect(mocks.idle).toHaveBeenCalledWith("p", "job-test", true), {
      timeout: 5000,
    });
    expect(stored()).toBeNull();
  });

  it("two screens sharing one storage never save or send a second operation_id", async () => {
    let resolveApprove: ((value: typeof success) => void) | undefined;
    mocks.approve.mockImplementation(
      () =>
        new Promise<typeof success>((resolve) => {
          resolveApprove = resolve;
        }),
    );
    const first = mountStatus("waiting_approval");
    await screen.findAllByRole("region", { name: "確認してほしい内容" });
    const second = mountStatus("waiting_approval");
    await screen.findAllByRole("region", { name: "確認してほしい内容" });
    const barA = within(first.container).getByTestId("s13-actions");
    fireEvent.click(within(barA).getByRole("button", { name: "✓ 承認する" }));
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    const saved = stored();
    expect(saved?.operation_id).toBeTruthy();
    // The second screen adopts the stored record: its approve is suppressed
    // and it does not generate, save or send another ID.
    const barB = within(second.container).getByTestId("s13-actions");
    await waitFor(
      () =>
        expect(
          (
            within(barB).getByRole("button", {
              name: /✓ 承認する|承認しています…/,
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(within(barB).getByRole("button", { name: "承認結果を再確認" })).toBeTruthy();
    expect(stored()?.operation_id).toBe(saved!.operation_id);
    resolveApprove?.(success);
    await waitFor(() => expect(stored()).toBeNull(), { timeout: 5000 });
    expect(mocks.approve).toHaveBeenCalledTimes(1);
  });

  // Review item 4: another screen resolves the record via invalid_state.
  // The stale detail must adopt the shared confirmed outcome — its approve
  // button must never re-enable and fire a new operation_id.
  it("keeps approval disabled on a stale detail when another screen resolves via invalid_state", async () => {
    seedRecord();
    mocks.approve.mockRejectedValueOnce(new Error("offline"));
    const first = mountStatus("waiting_approval");
    await screen.findAllByRole("region", { name: "確認してほしい内容" });
    const barA = within(first.container).getByTestId("s13-actions");
    // The first screen's own auto-recovery has settled, still unconfirmed.
    await within(barA).findByText(/承認結果を確認できませんでした/);
    expect(stored()?.operation_id).toBe("op-seeded");
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    // A second screen resends the same ID and confirms the terminal state.
    mocks.approve.mockRejectedValue(
      Object.assign(new Error("invalid_state"), { status: 409, code: "invalid_state" }),
    );
    mocks.targetState.mockResolvedValue({
      jobStatus: "completed",
      target: { state: "explicit_null" },
    });
    mountStatus("waiting_approval");
    await waitFor(() => expect(stored()).toBeNull(), { timeout: 5000 });
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    // The stale detail adopts the outcome: approval stays disabled and even
    // a click sends nothing (no new operation_id is ever POSTed).
    const approveA = within(barA).getByRole("button", {
      name: "✓ 承認する",
    }) as HTMLButtonElement;
    await waitFor(() => expect(approveA.disabled).toBe(true), { timeout: 5000 });
    fireEvent.click(approveA);
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    expect(stored()).toBeNull();
  });

  // Review item 4: the same adoption happens when another screen confirms
  // the stored success replay.
  it("shows the confirmed success on a stale detail when another screen resolves via success replay", async () => {
    seedRecord();
    mocks.approve.mockRejectedValueOnce(new Error("offline"));
    const first = mountStatus("waiting_approval");
    await screen.findAllByRole("region", { name: "確認してほしい内容" });
    const barA = within(first.container).getByTestId("s13-actions");
    await within(barA).findByText(/承認結果を確認できませんでした/);
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    mocks.approve.mockResolvedValue(success);
    mountStatus("waiting_approval");
    await waitFor(() => expect(stored()).toBeNull(), { timeout: 5000 });
    expect(mocks.approve).toHaveBeenCalledTimes(2);
    // The first screen shows the confirmed success and its waiting-only
    // approval action is gone — no path to a second, new-ID approval.
    await within(first.container).findByText("承認しました");
    expect(within(barA).queryByRole("button", { name: "✓ 承認する" })).toBeNull();
    expect(mocks.approve).toHaveBeenCalledTimes(2);
  });
});

describe("U-28 review item 7 (board refresh for early auto-recovery success)", {
  timeout: 30000,
}, () => {
  const key = "ai-chat-app:u28:unconfirmed-approval:job-test";
  const success = { status: "completed", successor_job_id: "job-next" };

  function seedRecord(withProject: boolean) {
    window.localStorage.setItem(
      key,
      JSON.stringify({
        job_id: "job-test",
        operation_id: "op-seeded",
        approval_source: "job_detail",
        document_id: "rev-1",
        revision: 3,
        ...(withProject ? { project_id: "p" } : {}),
      }),
    );
  }

  function hookHarness() {
    const recheck = vi.fn();
    const operations = { recheck } as unknown as Parameters<typeof useApprovalRecovery>[1];
    const projectRef: { current: string | null } = { current: null };
    const refreshRef: { current: () => void } = { current: vi.fn() };
    return { recheck, operations, projectRef, refreshRef };
  }

  it("notifies the board with the project saved in the record when success precedes the first detail read", async () => {
    seedRecord(true);
    mocks.approve.mockResolvedValue(success);
    const { recheck, operations, projectRef, refreshRef } = hookHarness();
    // projectRef stays null: the first detail GET has not landed yet.
    renderHook(() => useApprovalRecovery("job-test", operations, projectRef, refreshRef, 0));
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    await waitFor(() => expect(recheck).toHaveBeenCalledWith("p", "job-test", true), {
      timeout: 5000,
    });
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  it("still notifies the board when the detail unmounts before the early success arrives", async () => {
    seedRecord(true);
    let resolveApprove: ((value: typeof success) => void) | undefined;
    mocks.approve.mockImplementation(
      () =>
        new Promise<typeof success>((resolve) => {
          resolveApprove = resolve;
        }),
    );
    const { recheck, operations, projectRef, refreshRef } = hookHarness();
    const view = renderHook(() =>
      useApprovalRecovery("job-test", operations, projectRef, refreshRef, 0),
    );
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    view.unmount();
    resolveApprove?.(success);
    await waitFor(() => expect(recheck).toHaveBeenCalledWith("p", "job-test", true), {
      timeout: 5000,
    });
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  it("pays the board refresh once the project becomes known while the detail is mounted", async () => {
    seedRecord(false);
    mocks.approve.mockResolvedValue(success);
    const { recheck, operations, projectRef, refreshRef } = hookHarness();
    const view = renderHook(() =>
      useApprovalRecovery("job-test", operations, projectRef, refreshRef, 0),
    );
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    // Success landed with no project known anywhere: no board refresh yet.
    await waitFor(() => expect(view.result.current.outcome).toBe("approved"), { timeout: 5000 });
    expect(recheck).not.toHaveBeenCalled();
    // The detail read lands and reveals the project: the debt is paid.
    projectRef.current = "p";
    view.rerender();
    await waitFor(() => expect(recheck).toHaveBeenCalledWith("p", "job-test", true), {
      timeout: 5000,
    });
  });
});

describe("U-28 review round 3 (items 4-A/4-B/5/7-A/7-B/8, optional A)", { timeout: 30000 }, () => {
  const mark = { kind: "document_revision", document_id: "rev-1", revision: 3 };
  const key = "ai-chat-app:u28:unconfirmed-approval:job-test";
  const success = { status: "completed", successor_job_id: "job-next" };
  const refusalError = (code: string) => Object.assign(new Error(code), { status: 409, code });

  afterEach(() => {
    Reflect.deleteProperty(window.navigator, "locks");
  });

  function seedRecord(withProject: boolean, operationId = "op-seeded") {
    window.localStorage.setItem(
      key,
      JSON.stringify({
        job_id: "job-test",
        operation_id: operationId,
        approval_source: "job_detail",
        document_id: "rev-1",
        revision: 3,
        ...(withProject ? { project_id: "p" } : {}),
      }),
    );
  }
  function stored(): { operation_id: string } | null {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }
  function mountRaw() {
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
  function mountWaiting() {
    return mount("waiting_approval", "drawer", true, {
      job: { result_message_id: "request-msg", verified_approval_target: mark },
    });
  }
  function stubRejectingLocks() {
    const error = Object.assign(new Error("lock unavailable"), { name: "SecurityError" });
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: vi.fn().mockRejectedValue(error) },
    });
  }
  // Another tab/screen resolving the same operation through the real
  // shared-storage functions (publish the resolution, then clear).
  async function resolveElsewhere(
    operationId: string,
    kind: "success" | "invalid_state" | "refusal",
  ) {
    await saveApprovalResolution("job-test", operationId, kind);
    await clearUnconfirmedApproval("job-test", operationId);
  }

  // 4-A (success): the record's disappearance is processed (here: the own
  // attempt's storage re-read after a network failure) without the shared
  // resolution ever being adopted through the held-record path — the
  // attempt-end reconciliation must still adopt it and never re-enable.
  it("4-A: adopts the shared success when the own resend ends after the record vanished", async () => {
    seedRecord(false);
    let rejectApprove: ((error: Error) => void) | undefined;
    mocks.approve.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectApprove = reject;
        }),
    );
    mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    await resolveElsewhere("op-seeded", "success");
    expect(stored()).toBeNull();
    // This screen's resend now fails on the network, after the record is
    // already gone.
    rejectApprove?.(new Error("offline"));
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "✓ 承認する" })).toBeNull();
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    expect(stored()).toBeNull();
  });

  // 4-A (invalid_state): same arrival order with a terminal-state ending.
  it("4-A: adopts the shared invalid_state ending when the own resend ends after the record vanished", async () => {
    seedRecord(false);
    let rejectApprove: ((error: Error) => void) | undefined;
    mocks.approve.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectApprove = reject;
        }),
    );
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    await resolveElsewhere("op-seeded", "invalid_state");
    rejectApprove?.(new Error("offline"));
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/最新の状態を取得しています/)).toBeTruthy();
    const approve = within(bar).getByRole("button", {
      name: "✓ 承認する",
    }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    expect(stored()).toBeNull();
  });

  // 4-B: ID1's definitive refusal arrives late on this screen, after ID2's
  // success was already confirmed and shared. Neither the display nor the
  // shared resolution may be overwritten, and no new ID may be sent.
  it("4-B: a late refusal for the old operation never overwrites the newer success", async () => {
    seedRecord(false);
    let rejectApprove: ((error: Error) => void) | undefined;
    mocks.approve.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectApprove = reject;
        }),
    );
    mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(mocks.approve.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ operationId: "op-seeded" }),
    );
    // Elsewhere: ID1 ends in a definitive refusal, then a fresh approval
    // ID2 is created and succeeds.
    await resolveElsewhere("op-seeded", "refusal");
    await saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-2",
      approval_source: "job_detail",
      project_id: "p",
    });
    await resolveElsewhere("op-2", "success");
    // The delayed ID1 refusal response finally arrives on this screen.
    rejectApprove?.(refusalError("acceptance_conditions_changed"));
    expect(await screen.findByText("承認しました")).toBeTruthy();
    await waitFor(
      () =>
        expect(loadApprovalResolution("job-test")).toEqual({
          job_id: "job-test",
          operation_id: "op-2",
          resolution: "success",
          at: expect.any(Number),
        }),
      { timeout: 5000 },
    );
    expect(screen.getByText("承認しました")).toBeTruthy();
    expect(screen.queryByText(/条件が変わったため承認できませんでした/)).toBeNull();
    expect(screen.queryByRole("button", { name: "✓ 承認する" })).toBeNull();
    expect(stored()).toBeNull();
    // No call ever carried an operation_id this screen generated after the
    // fact: every call is one of the two known operations.
    for (const call of mocks.approve.mock.calls) {
      expect(["op-seeded", "op-2"]).toContain((call[1] as { operationId: string }).operationId);
    }
  });

  // Item 5: a stale operation override (verified / waiting_approval, left
  // by an earlier action whose result was unknown) must not roll the
  // success-confirmed completed status back to the waiting badge.
  it("5: a stale verified/waiting_approval operation override does not roll back a completed status", () => {
    const { job } = fixture("completed", true, {
      job: { result_message_id: "r", status_label: "完了" },
    });
    const stale = { state: "verified", status: "waiting_approval", floor: 1, observed: 1 };
    const operations = {
      operationFor: () => stale,
      subscribeOperation: () => () => {},
    } as unknown as Operations;
    render(<Status item={job} operations={operations} compact />);
    expect(screen.getByText("完了")).toBeTruthy();
    expect(screen.queryByText("確認")).toBeNull();
  });

  // Item 5: auto-recovery succeeds before the first detail GET, and that
  // GET then fails — the confirmed approval must still be displayed even
  // though there is no detail to render.
  it("5: shows the confirmed approval when the first detail read fails after an early auto-recovery success", async () => {
    seedRecord(true);
    mocks.approve.mockResolvedValue(success);
    mocks.read.mockRejectedValue(new Error("offline"));
    mountRaw();
    expect(await screen.findByText("ジョブ詳細を取得できませんでした")).toBeTruthy();
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(stored()).toBeNull();
  });

  // Item 7-B: this screen never received the success response itself (its
  // first detail GET is still in flight and its resend hangs); it adopts
  // the shared success from another tab — the board re-read must still
  // fire, addressed with the project saved in the record.
  it("7-B: fires the board re-read when adopting another tab's shared success", async () => {
    seedRecord(true);
    let rejectApprove: ((error: Error) => void) | undefined;
    mocks.approve.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectApprove = reject;
        }),
    );
    mocks.read.mockImplementation(() => new Promise(() => {}));
    mountRaw();
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    await resolveElsewhere("op-seeded", "success");
    expect(await screen.findByText("承認しました")).toBeTruthy();
    await waitFor(() => expect(mocks.idle).toHaveBeenCalledWith("p", "job-test", true), {
      timeout: 5000,
    });
    rejectApprove?.(new Error("offline"));
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
  });

  // Item 7-A: an old record (no project_id) whose detail closes before the
  // project is known: the board debt is persisted, not held in a component
  // ref, so it survives the unmount and the board store can pay it.
  it("7-A: persists the board refresh debt when an old record succeeds after the detail closed", async () => {
    seedRecord(false);
    let resolveApprove: ((value: typeof success) => void) | undefined;
    mocks.approve.mockImplementation(
      () =>
        new Promise<typeof success>((resolve) => {
          resolveApprove = resolve;
        }),
    );
    const recheck = vi.fn();
    const operations = { recheck } as unknown as Parameters<typeof useApprovalRecovery>[1];
    const projectRef: { current: string | null } = { current: null };
    const refreshRef: { current: () => void } = { current: vi.fn() };
    const view = renderHook(() =>
      useApprovalRecovery("job-test", operations, projectRef, refreshRef, 0),
    );
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    view.unmount();
    resolveApprove?.(success);
    await waitFor(
      () => expect(loadPendingBoardRefreshes().map((debt) => debt.job_id)).toContain("job-test"),
      { timeout: 5000 },
    );
    expect(recheck).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  });

  // Item 8 (save path): a rejected Web Locks request on the pre-send save
  // sends nothing and lands on the existing save-failure message.
  it("8: a rejected lock request on save sends nothing and shows the save failure", async () => {
    stubRejectingLocks();
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(await within(bar).findByText(/保存できなかったため、送信しませんでした/)).toBeTruthy();
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  });

  // Item 8 (clear path) + round 8, item 10-A: stubRejectingLocks rejects
  // EVERY lock request, so this is the total-rejection condition, not
  // the deletion-only one. The approve API confirms success directly to
  // this screen: the success stays a success and is never shown as
  // unconfirmed (item 8). But no causal seq can be allocated, so the
  // outcome is NOT published to shared storage, and the record remains
  // for a same-ID recovery once locks recover (item 10-A takes priority
  // for publication). Changed in round 8: previously this test expected
  // the shared publication to succeed even under total rejection.
  it("8/10-A: total lock rejection keeps the direct success, unpublished, with the record kept", async () => {
    seedRecord(false);
    stubRejectingLocks();
    mocks.approve.mockResolvedValue(success);
    mountWaiting();
    expect((await screen.findAllByText("承認しました")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/承認結果を確認できませんでした/)).toBeNull();
    expect(loadApprovalResolution("job-test")).toBeNull();
    expect(stored()?.operation_id).toBe("op-seeded");
  });

  // Optional A: this screen's own confirmed success is applied once — the
  // subscription observing its own publication does not trigger a second
  // detail re-read.
  it("A: applies its own confirmed success once, without a duplicate detail re-read", async () => {
    mocks.approve.mockResolvedValue(success);
    const view = mount("waiting_approval", "drawer", true, {
      job: { result_message_id: "request-msg", verified_approval_target: mark },
    });
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(await screen.findByText("承認しました")).toBeTruthy();
    await waitFor(() => expect(stored()).toBeNull(), { timeout: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Initial read + exactly one re-read for the confirmed success.
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });
});

describe("U-28 review round 4 (items 4-A/4-B/5/7/8/9)", { timeout: 30000 }, () => {
  const mark = { kind: "document_revision", document_id: "rev-1", revision: 3 };
  const key = "ai-chat-app:u28:unconfirmed-approval:job-test";
  const resolutionKey = "ai-chat-app:u28:approval-resolution:job-test";
  const success = { status: "completed", successor_job_id: "job-next" };
  const refusalError = (code: string) => Object.assign(new Error(code), { status: 409, code });

  afterEach(() => {
    Reflect.deleteProperty(window.navigator, "locks");
  });

  function seedRecord(operationId = "op-seeded", savedAt?: number) {
    window.localStorage.setItem(
      key,
      JSON.stringify({
        job_id: "job-test",
        operation_id: operationId,
        approval_source: "job_detail",
        document_id: "rev-1",
        revision: 3,
        project_id: "p",
        ...(savedAt !== undefined ? { saved_at: savedAt } : {}),
      }),
    );
  }
  function stored(): { operation_id: string } | null {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }
  function mountRaw() {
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
  function mountWaiting() {
    return mount("waiting_approval", "drawer", true, {
      job: { result_message_id: "request-msg", verified_approval_target: mark },
    });
  }
  function stubRejectingLocks() {
    const error = Object.assign(new Error("lock unavailable"), { name: "SecurityError" });
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: vi.fn().mockRejectedValue(error) },
    });
  }
  function dispatchStorage(k: string) {
    const event = new Event("storage");
    Object.assign(event, { key: k, newValue: null, oldValue: null });
    window.dispatchEvent(event);
  }
  // An older operation (op-1) whose definitive refusal is the shared
  // resolution; its record is already cleared.
  async function seedStaleRefusal() {
    await saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-1",
      approval_source: "job_detail",
    });
    await saveApprovalResolution("job-test", "op-1", "refusal");
    await clearUnconfirmedApproval("job-test", "op-1");
  }
  function failResolutionWrites() {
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

  // 4-A: the other tab's save → publish → clear all landed before this
  // screen processed ANY notification, and this screen never held the
  // record (its detail GET is still in flight). The other tab runs on an
  // independent module instance, so none of its calls notify this screen
  // synchronously — the notifications arrive batched, afterwards.
  it("4-A: adopts a success resolved entirely before this screen processed any notification", async () => {
    vi.resetModules();
    const other = await import("./approval-unconfirmed");
    mocks.read.mockImplementation(() => new Promise(() => {}));
    mountRaw();
    await other.saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-b",
      approval_source: "job_detail",
      project_id: "p",
    });
    await other.saveApprovalResolution("job-test", "op-b", "success");
    await other.clearUnconfirmedApproval("job-test", "op-b");
    expect(mocks.approve).not.toHaveBeenCalled();
    dispatchStorage(key);
    expect(await screen.findByText("承認しました")).toBeTruthy();
    // No new operation_id was ever generated or sent from the stale screen.
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  });

  it("4-A: adopts an invalid_state ending resolved entirely before any notification was processed", async () => {
    vi.resetModules();
    const other = await import("./approval-unconfirmed");
    mocks.read.mockImplementation(() => new Promise(() => {}));
    mountRaw();
    await other.saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-b",
      approval_source: "job_detail",
      project_id: "p",
    });
    await other.saveApprovalResolution("job-test", "op-b", "invalid_state");
    await other.clearUnconfirmedApproval("job-test", "op-b");
    dispatchStorage(key);
    expect(
      await screen.findByText(/状態が変わっていました。最新の状態は取得できていません/),
    ).toBeTruthy();
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  });

  // Item 5: with the first detail GET failing, every confirmed terminal
  // kind — not only success — stays visible.
  it("5: shows a confirmed refusal when the first detail read fails", async () => {
    seedRecord("op-seeded");
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    mocks.read.mockRejectedValue(new Error("offline"));
    mountRaw();
    expect(await screen.findByText("ジョブ詳細を取得できませんでした")).toBeTruthy();
    expect(await screen.findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()).toBeNull();
  });

  it("5: shows a confirmed target change when the first detail read fails", async () => {
    seedRecord("op-seeded");
    mocks.approve.mockRejectedValue(refusalError("approval_target_changed"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "waiting_approval",
      target: { state: "explicit_null" },
    });
    mocks.read.mockRejectedValue(new Error("offline"));
    mountRaw();
    expect(await screen.findByText("ジョブ詳細を取得できませんでした")).toBeTruthy();
    expect(
      await screen.findByText(/承認対象が変わっていたため、承認は成立していません/),
    ).toBeTruthy();
    expect(stored()).toBeNull();
  });

  it("5: shows a confirmed state change without claiming the latest detail was obtained", async () => {
    seedRecord("op-seeded");
    mocks.approve.mockRejectedValue(refusalError("invalid_state"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "cancelled",
      target: { state: "explicit_null" },
    });
    mocks.read.mockRejectedValue(new Error("offline"));
    mountRaw();
    expect(await screen.findByText("ジョブ詳細を取得できませんでした")).toBeTruthy();
    expect(
      await screen.findByText(/状態が変わっていました。最新の状態は取得できていません/),
    ).toBeTruthy();
    expect(screen.queryByText(/最新の状態を表示しています/)).toBeNull();
    expect(stored()).toBeNull();
  });

  // Item 8: the record clear cannot take the lock, so the record survives
  // in storage (asserted) — yet the confirmed outcome must stand alone:
  // no "承認結果が未確認です" notice anywhere (the exact text the last
  // round's tests could not detect), no recheck button, no suppression.
  it("8: after a success whose clear failed, the surviving record is not shown as unconfirmed", async () => {
    seedRecord("op-seeded");
    stubRejectingLocks();
    mocks.approve.mockResolvedValue(success);
    mountWaiting();
    expect((await screen.findAllByText("承認しました")).length).toBeGreaterThan(0);
    expect(stored()?.operation_id).toBe("op-seeded");
    expect(screen.queryByText(/承認結果が未確認です/)).toBeNull();
    expect(screen.queryByRole("button", { name: "承認結果を再確認" })).toBeNull();
  });

  it("8: after a definitive refusal whose clear failed, reject suppression does not survive", async () => {
    seedRecord("op-seeded");
    stubRejectingLocks();
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-seeded");
    expect(screen.queryByText(/承認結果が未確認です/)).toBeNull();
    expect(within(bar).queryByRole("button", { name: "承認結果を再確認" })).toBeNull();
    // Suppression is lifted: a fresh approval may be started again.
    expect(
      (within(bar).getByRole("button", { name: "✓ 承認する" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("8: after an invalid_state ending whose clear failed, no unconfirmed notice remains", async () => {
    seedRecord("op-seeded");
    stubRejectingLocks();
    mocks.approve.mockRejectedValue(refusalError("invalid_state"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "cancelled",
      target: { state: "explicit_null" },
    });
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/最新の状態を取得しています/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-seeded");
    expect(screen.queryByText(/承認結果が未確認です/)).toBeNull();
    expect(
      (within(bar).getByRole("button", { name: "✓ 承認する" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  // Item 9: op-2's own confirmed outcome is published nowhere (the
  // resolution write fails on quota). The screen that confirmed it
  // directly keeps it; the stale op-1 refusal must not replace it.
  it("9: keeps the directly confirmed success when publishing it fails over a stale refusal", async () => {
    await seedStaleRefusal();
    seedRecord("op-2", Date.now());
    failResolutionWrites();
    mocks.approve.mockResolvedValue(success);
    mountWaiting();
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(screen.queryByText(/条件が変わったため承認できませんでした/)).toBeNull();
    expect(loadApprovalResolution("job-test")).toMatchObject({
      operation_id: "op-1",
      resolution: "refusal",
    });
    // The record survives so the outcome stays re-confirmable by resend.
    expect(stored()?.operation_id).toBe("op-2");
  });

  it("9: keeps the directly confirmed invalid_state when publishing it fails over a stale refusal", async () => {
    await seedStaleRefusal();
    seedRecord("op-2", Date.now());
    failResolutionWrites();
    mocks.approve.mockRejectedValue(refusalError("invalid_state"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "cancelled",
      target: { state: "explicit_null" },
    });
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/最新の状態を取得しています/)).toBeTruthy();
    expect(screen.queryByText(/条件が変わったため承認できませんでした/)).toBeNull();
    expect(
      (within(bar).getByRole("button", { name: "✓ 承認する" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(stored()?.operation_id).toBe("op-2");
  });

  // Item 9 (suppression side): this screen's resend of op-2 fails on the
  // network after another screen cleared op-2's record without managing
  // to publish its outcome. Only the stale op-1 refusal is shared — that
  // alone must neither present the old refusal nor permit a new approval.
  it("9: a stale shared refusal alone never permits a new approval after the record vanished", async () => {
    await seedStaleRefusal();
    seedRecord("op-2", Date.now());
    let rejectApprove: ((error: Error) => void) | undefined;
    mocks.approve.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectApprove = reject;
        }),
    );
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    await clearUnconfirmedApproval("job-test", "op-2");
    rejectApprove?.(new Error("offline"));
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/最新の状態を確認しています/)).toBeTruthy();
    expect(screen.queryByText(/条件が変わったため承認できませんでした/)).toBeNull();
    expect(
      (within(bar).getByRole("button", { name: "✓ 承認する" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(mocks.approve).toHaveBeenCalledTimes(1);
  });
});

describe("U-28 review round 5 (items 4-A/4-B/5/7-C/8/9)", { timeout: 30000 }, () => {
  const mark = { kind: "document_revision", document_id: "rev-1", revision: 3 };
  const key = "ai-chat-app:u28:unconfirmed-approval:job-test";
  const resolutionKey = "ai-chat-app:u28:approval-resolution:job-test";
  const success = { status: "completed", successor_job_id: "job-next" };
  const refusalError = (code: string) => Object.assign(new Error(code), { status: 409, code });

  afterEach(() => {
    Reflect.deleteProperty(window.navigator, "locks");
    vi.restoreAllMocks();
  });

  function seedRecordRaw(value: Record<string, unknown>) {
    window.localStorage.setItem(key, JSON.stringify({ job_id: "job-test", ...value }));
  }
  function stored(): { operation_id: string } | null {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }
  function mountWaiting() {
    return mount("waiting_approval", "drawer", true, {
      job: { result_message_id: "request-msg", verified_approval_target: mark },
    });
  }
  function mountRaw() {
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
  function dispatchStorage(k: string) {
    const event = new Event("storage");
    Object.assign(event, { key: k, newValue: null, oldValue: null });
    window.dispatchEvent(event);
  }
  function stubRejectingLocks() {
    const error = Object.assign(new Error("lock unavailable"), { name: "SecurityError" });
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: vi.fn().mockRejectedValue(error) },
    });
  }
  function failResolutionWrites() {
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

  // 4-A: this screen already applied ID1's refusal (its record reference
  // is still the last thing it held). ID2 is then saved, resolved and
  // cleared entirely in another tab; the notifications arrive batched.
  // The newer confirmed success must still be adopted.
  it("4-A: adopts a newer success batched after an older refusal was already applied", async () => {
    vi.resetModules();
    const other = await import("./approval-unconfirmed");
    await saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-1",
      approval_source: "job_detail",
      project_id: "p",
    });
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    // The other tab runs a fresh approval to success, all before this
    // screen processes any of the notifications.
    await other.saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-2",
      approval_source: "job_detail",
      project_id: "p",
    });
    await other.saveApprovalResolution("job-test", "op-2", "success");
    await other.clearUnconfirmedApproval("job-test", "op-2");
    dispatchStorage(key);
    expect(await screen.findByText("承認しました")).toBeTruthy();
    // No operation_id was generated or sent by this screen for ID2/ID3.
    expect(mocks.approve).toHaveBeenCalledTimes(1);
  });

  // 4-A (start-time reconciliation): even when NO notification has been
  // processed at all, tapping approve on the stale detail must adopt the
  // already-confirmed shared result instead of sending a new ID.
  it("4-A: tapping approve before any notification adopts the shared success, sending nothing", async () => {
    vi.resetModules();
    const other = await import("./approval-unconfirmed");
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    await other.saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-2",
      approval_source: "job_detail",
      project_id: "p",
    });
    await other.saveApprovalResolution("job-test", "op-2", "success");
    await other.clearUnconfirmedApproval("job-test", "op-2");
    const bar = within(view.container).getByTestId("s13-actions");
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  });

  // 5: a non-waiting detail is already displayed; invalid_state is
  // confirmed; the display re-read that follows fails. The confirmed
  // state-change outcome stays visible (without claiming the latest
  // state was obtained).
  it("5: keeps the confirmed state-change outcome when the re-read after a displayed terminal detail fails", async () => {
    seedRecordRaw({
      operation_id: "op-seeded",
      approval_source: "job_detail",
      project_id: "p",
    });
    mocks.approve.mockRejectedValue(refusalError("invalid_state"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "cancelled",
      target: { state: "explicit_null" },
    });
    mocks.read
      .mockResolvedValueOnce(fixture("cancelled", true, { job: { result_message_id: "r" } }))
      .mockRejectedValue(new Error("offline"));
    mountRaw();
    expect(
      await screen.findByText(/承認は成立していません。最新の状態は取得できていません/),
    ).toBeTruthy();
    expect(screen.queryByText(/最新の状態を表示しています/)).toBeNull();
  });

  // 8 + round 8, item 10-A: under TOTAL lock rejection the refusal is
  // confirmed directly, but it cannot be published and the record clear
  // cannot run either — the record survives unpublished. After the lock
  // manager recovers (a working manager is installed again — deleting
  // the property would model "no Web Locks", which round 8 treats as
  // allocation failure, not recovery), re-tapping first re-confirms the
  // SAME operation_id (publishing + clearing it, per the round-8
  // recovery expectation) and only then starts a fresh approval with a
  // NEW operation_id. Changed in round 8: previously the refusal was
  // published even under total rejection (local fallback), so the
  // re-tap needed no same-ID re-confirmation and the fresh POST was
  // call #2; it is now call #3.
  it("8: re-tapping after a failed clear retries the clear and sends a fresh operation_id", async () => {
    seedRecordRaw({
      operation_id: "op-1",
      approval_source: "job_detail",
      document_id: "rev-1",
      revision: 3,
      project_id: "p",
    });
    stubRejectingLocks();
    mocks.approve.mockRejectedValueOnce(refusalError("acceptance_conditions_changed"));
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-1");
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    // The lock manager recovers and the user re-taps the enabled button.
    installSerialLocks();
    // Round 9, item 10: the same-ID re-confirmation (call #2) must
    // return the SAME definitive refusal — the server's stored result
    // for op-1 is idempotent and cannot turn into a success on resend.
    // Only the fresh operation_id (call #3) succeeds. (Previously call
    // #2 was mocked as a success, so the test never verified the
    // idempotent refusal re-confirmation it claimed to cover.)
    mocks.approve.mockRejectedValueOnce(refusalError("acceptance_conditions_changed"));
    mocks.approve.mockResolvedValue(success);
    const button = within(bar).getByRole("button", {
      name: "✓ 承認する",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(3), { timeout: 5000 });
    // Call #2 is the same-ID re-confirmation of the settled refusal…
    expect((mocks.approve.mock.calls[1]?.[1] as { operationId: string }).operationId).toBe("op-1");
    // …and call #3 is the fresh approval carrying a NEW operation_id.
    const freshId = (mocks.approve.mock.calls[2]?.[1] as { operationId: string }).operationId;
    expect(freshId).not.toBe("op-1");
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(stored()).toBeNull();
  });

  // 9-A: both records are old-format (no saved_at, no seq). ID2's direct
  // success cannot be published (quota); the old ID1 refusal must not
  // replace the directly confirmed success.
  it("9-A: old-format records without timestamps keep the directly confirmed success", async () => {
    await saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-1",
      approval_source: "job_detail",
    });
    await saveApprovalResolution("job-test", "op-1", "refusal");
    await clearUnconfirmedApproval("job-test", "op-1");
    seedRecordRaw({ operation_id: "op-2", approval_source: "job_detail" });
    failResolutionWrites();
    mocks.approve.mockResolvedValue(success);
    mountWaiting();
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(screen.queryByText(/条件が変わったため承認できませんでした/)).toBeNull();
    expect(stored()?.operation_id).toBe("op-2");
  });

  // 9-B: the clock is rolled back between ID1's resolution and ID2's.
  // ID2's timestamps now predate ID1's record, yet ID2's confirmed
  // success is the newer operation's result and wins over ID1's late
  // refusal response on this screen.
  it("9-B: a rolled-back clock does not let ID1's late refusal overwrite ID2's success", async () => {
    let nowMs = 1_700_000_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      await saveUnconfirmedApproval({
        job_id: "job-test",
        operation_id: "op-1",
        approval_source: "job_detail",
        project_id: "p",
      });
      let rejectApprove: ((error: Error) => void) | undefined;
      mocks.approve.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectApprove = reject;
          }),
      );
      const view = mountWaiting();
      await screen.findByRole("region", { name: "確認してほしい内容" });
      await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
      // Elsewhere ID1 is refused and cleared; the clock then rolls back
      // and a fresh approval ID2 succeeds with *earlier* timestamps.
      await saveApprovalResolution("job-test", "op-1", "refusal");
      await clearUnconfirmedApproval("job-test", "op-1");
      nowMs -= 60_000;
      await saveUnconfirmedApproval({
        job_id: "job-test",
        operation_id: "op-2",
        approval_source: "job_detail",
        project_id: "p",
      });
      await saveApprovalResolution("job-test", "op-2", "success");
      await clearUnconfirmedApproval("job-test", "op-2");
      rejectApprove?.(refusalError("acceptance_conditions_changed"));
      expect(await screen.findByText("承認しました")).toBeTruthy();
      expect(screen.queryByText(/条件が変わったため承認できませんでした/)).toBeNull();
      const bar = within(view.container).getByTestId("s13-actions");
      expect(within(bar).queryByRole("button", { name: "✓ 承認する" })).toBeNull();
      void bar;
    } finally {
      dateSpy.mockRestore();
    }
  });

  // 9-C: ID2's refusal was confirmed directly but publishing it failed,
  // so the record survived. A later online re-confirmation of the same
  // ID fails on the network: the confirmed refusal stays displayed and
  // is not replaced by the generic unconfirmed notice.
  it("9-C: a failed online re-confirmation does not erase a directly confirmed refusal", async () => {
    seedRecordRaw({
      operation_id: "op-2",
      approval_source: "job_detail",
      document_id: "rev-1",
      revision: 3,
      project_id: "p",
      saved_at: Date.now(),
    });
    failResolutionWrites();
    mocks.approve.mockRejectedValueOnce(refusalError("acceptance_conditions_changed"));
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-2");
    mocks.approve.mockRejectedValue(new Error("offline"));
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(2), { timeout: 5000 });
    // Let the failed re-confirmation settle, then check the display.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(bar).getByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(screen.queryByText(/承認結果を確認できませんでした/)).toBeNull();
    expect(stored()?.operation_id).toBe("op-2");
  });

  // 7-C (detail side): the persisted board debt could not be written at
  // success time (quota on the debt key). While the detail stays mounted,
  // learning the project still pays the board refresh from this screen.
  it("7-C: pays the board refresh when the project becomes known even if persisting the debt failed", async () => {
    seedRecordRaw({ operation_id: "op-old", approval_source: "job_detail" });
    const debtKey = "ai-chat-app:u28:pending-board-refresh:job-test";
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k === debtKey) throw new Error("quota");
      return original.call(this, k, value);
    });
    mocks.approve.mockResolvedValue(success);
    const recheck = vi.fn();
    const operations = { recheck } as unknown as Parameters<typeof useApprovalRecovery>[1];
    const projectRef: { current: string | null } = { current: null };
    const refreshRef: { current: () => void } = { current: vi.fn() };
    const view = renderHook(() =>
      useApprovalRecovery("job-test", operations, projectRef, refreshRef, 0),
    );
    await waitFor(() => expect(view.result.current.outcome).toBe("approved"), { timeout: 5000 });
    expect(loadPendingBoardRefreshes()).toEqual([]);
    expect(recheck).not.toHaveBeenCalled();
    projectRef.current = "p";
    view.rerender();
    await waitFor(() => expect(recheck).toHaveBeenCalledWith("p", "job-test", true), {
      timeout: 5000,
    });
  });
});

describe("U-28 review round 6 (items 4-A/4-B/5/7-B/9-B/9-C)", { timeout: 30000 }, () => {
  const mark = { kind: "document_revision", document_id: "rev-1", revision: 3 };
  const key = "ai-chat-app:u28:unconfirmed-approval:job-test";
  const success = { status: "completed", successor_job_id: "job-next" };
  const refusalError = (code: string) => Object.assign(new Error(code), { status: 409, code });

  afterEach(() => {
    Reflect.deleteProperty(window.navigator, "locks");
    vi.restoreAllMocks();
  });

  function seedRecordRaw(value: Record<string, unknown>) {
    window.localStorage.setItem(key, JSON.stringify({ job_id: "job-test", ...value }));
  }
  function stored(): { operation_id: string } | null {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { operation_id: string }) : null;
  }
  function mountWaiting() {
    return mount("waiting_approval", "drawer", true, {
      job: { result_message_id: "request-msg", verified_approval_target: mark },
    });
  }
  function mountRaw() {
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
  function failAllResolutionWrites() {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      k: string,
      value: string,
    ) {
      if (k.startsWith("ai-chat-app:u28:approval-resolution")) throw new Error("quota");
      return original.call(this, k, value);
    });
  }

  // 4-A(1): the shared success was published AFTER this screen's detail
  // GET started but BEFORE its (pre-approval) response arrived. The
  // late response does not reflect the success, so tapping approve must
  // adopt the confirmed result — judged against the GET's start, not
  // its arrival — and send nothing.
  it("4-A: a resolution published after the detail GET started is adopted on tap, not bypassed", async () => {
    vi.resetModules();
    const other = await import("./approval-unconfirmed");
    let resolveRead: ((value: unknown) => void) | undefined;
    mocks.read.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const view = mountRaw();
    // While the GET is in flight, another tab runs op-2 to success.
    await other.saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-2",
      approval_source: "job_detail",
      project_id: "p",
    });
    await other.saveApprovalResolution("job-test", "op-2", "success");
    await other.clearUnconfirmedApproval("job-test", "op-2");
    // The GET now arrives, still showing the pre-approval state. No
    // storage event is dispatched: this screen has processed nothing.
    resolveRead?.(
      fixture("waiting_approval", true, {
        job: { result_message_id: "request-msg", verified_approval_target: mark },
      }),
    );
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    await within(bar).findByRole("button", { name: "✓ 承認する" });
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  // 4-A(2): another tab confirmed target_changed for the record that
  // still survives in storage (its clear failed there). This screen has
  // not processed any notification, so its button is still enabled —
  // tapping it must adopt the confirmed target change, never send a
  // new operation_id from the stale display.
  it("4-A: a confirmed target_changed on a surviving record blocks a fresh send from a stale display", async () => {
    vi.resetModules();
    const other = await import("./approval-unconfirmed");
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    await other.saveUnconfirmedApproval({
      job_id: "job-test",
      operation_id: "op-1",
      approval_source: "job_detail",
      project_id: "p",
    });
    await other.saveApprovalResolution("job-test", "op-1", "target_changed");
    // (No clear: the record survives. No storage event: unprocessed.)
    const bar = within(view.container).getByTestId("s13-actions");
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(await within(bar).findByText(/承認対象が変わっていたため/)).toBeTruthy();
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  // 4-A(2) deletion path: the tap first settles a refusal-confirmed
  // surviving record (its clear failed under a rejected lock at mount).
  // While that clear is in flight, another tab's newer success lands in
  // shared storage. The post-deletion re-reconciliation must adopt it
  // instead of saving/sending a new operation_id.
  it("4-A: a newer success landing during the deletion retry is adopted, not bypassed", async () => {
    seedRecordRaw({
      operation_id: "op-1",
      approval_source: "job_detail",
      document_id: "rev-1",
      revision: 3,
      project_id: "p",
      saved_at: Date.now(),
    });
    await saveApprovalResolution("job-test", "op-1", "refusal");
    const lockError = Object.assign(new Error("lock unavailable"), { name: "SecurityError" });
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: { request: vi.fn().mockRejectedValue(lockError) },
    });
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-1");
    Reflect.deleteProperty(window.navigator, "locks");
    // When this screen's clear removes op-1's record, the other tab's
    // op-2 success (already resolved and cleared there) lands in the
    // shared slot + entry, synchronously within the removal.
    const originalRemove = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (
      this: Storage,
      k: string,
    ) {
      const result = originalRemove.call(this, k);
      if (k === key) {
        const at = Date.now();
        const row = JSON.stringify({
          job_id: "job-test",
          operation_id: "op-2",
          resolution: "success",
          at,
          seq: 4242,
          record_seq: 4241,
          project_id: "p",
        });
        window.localStorage.setItem("ai-chat-app:u28:approval-resolution:job-test", row);
        window.localStorage.setItem("ai-chat-app:u28:approval-resolution-entry:job-test:op-2", row);
      }
      return result;
    });
    fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  });

  // 5: the detail is already fetched and non-waiting (cancelled by
  // another device) when the refusal is confirmed. The confirmed
  // refusal stays visible on the fetched detail.
  it("5: keeps a confirmed refusal visible on an already-fetched non-waiting detail", async () => {
    seedRecordRaw({
      operation_id: "op-5",
      approval_source: "job_detail",
      project_id: "p",
    });
    mocks.approve.mockRejectedValue(refusalError("acceptance_conditions_changed"));
    mocks.read.mockResolvedValue(fixture("cancelled", true, { job: { result_message_id: "r" } }));
    mountRaw();
    expect(await screen.findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
  });

  // 5: same maintenance for a confirmed target change on a fetched
  // non-waiting detail.
  it("5: keeps a confirmed target change visible on an already-fetched non-waiting detail", async () => {
    seedRecordRaw({
      operation_id: "op-5",
      approval_source: "job_detail",
      document_id: "rev-1",
      revision: 3,
      project_id: "p",
    });
    mocks.approve.mockRejectedValue(refusalError("approval_target_changed"));
    mocks.targetState.mockResolvedValue({
      jobStatus: "cancelled",
      target: { state: "explicit_null" },
    });
    mocks.read.mockResolvedValue(fixture("cancelled", true, { job: { result_message_id: "r" } }));
    mountRaw();
    expect(
      await screen.findByText(/承認対象が変わっていたため、承認は成立していません/),
    ).toBeTruthy();
  });

  // 7-B: an old-format record (no project_id) is resolved by this
  // screen, whose detail read has revealed the project. The published
  // resolution must carry that project so boards that never loaded the
  // job's card can be addressed through the shared resolution.
  it("7-B: a project learned from the detail is published with an old record's resolution", async () => {
    seedRecordRaw({ operation_id: "op-old", approval_source: "job_detail" });
    let resolveApprove: ((value: unknown) => void) | undefined;
    mocks.approve.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveApprove = resolve;
        }),
    );
    mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
    resolveApprove?.(success);
    expect(await screen.findByText("承認しました")).toBeTruthy();
    expect(loadApprovalResolutionMeta("job-test")?.project_id).toBe("p");
  });

  // 9-B (normal tap path): the approval starts from THIS screen's tap,
  // so the record's seq comes from the save the tap itself made. ID1's
  // refusal response arrives only after another tab refused ID1, the
  // clock rolled back 60s, and ID2 succeeded — ID2's success stands.
  it("9-B: the normal tap path keeps ID2's success over ID1's late refusal under a rolled-back clock", async () => {
    vi.resetModules();
    const other = await import("./approval-unconfirmed");
    let nowMs = 1_700_000_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      let rejectApprove: ((error: Error) => void) | undefined;
      mocks.approve.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectApprove = reject;
          }),
      );
      const view = mountWaiting();
      await screen.findByRole("region", { name: "確認してほしい内容" });
      const bar = within(view.container).getByTestId("s13-actions");
      fireEvent.click(within(bar).getByRole("button", { name: "✓ 承認する" }));
      await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1), { timeout: 5000 });
      const firstId = (mocks.approve.mock.calls[0]?.[1] as { operationId: string }).operationId;
      // Another tab resolves ID1 as refused and clears it; the clock
      // rolls back; a fresh approval ID2 succeeds with earlier stamps.
      // (Driven through an independent module instance, so this screen
      // processes none of it until the storage event below.)
      await other.saveApprovalResolution("job-test", firstId, "refusal");
      await other.clearUnconfirmedApproval("job-test", firstId);
      nowMs -= 60_000;
      await other.saveUnconfirmedApproval({
        job_id: "job-test",
        operation_id: "op-2",
        approval_source: "job_detail",
        project_id: "p",
      });
      await other.saveApprovalResolution("job-test", "op-2", "success");
      await other.clearUnconfirmedApproval("job-test", "op-2");
      const event = new Event("storage");
      Object.assign(event, { key, newValue: null, oldValue: null });
      window.dispatchEvent(event);
      expect(await screen.findByText("承認しました")).toBeTruthy();
      // Only now does ID1's own refusal response arrive on this screen.
      // The stamped seq from this screen's own tap save orders it
      // causally: ID2's success is the newer operation's result.
      rejectApprove?.(refusalError("acceptance_conditions_changed"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.getByText("承認しました")).toBeTruthy();
      expect(screen.queryByText(/条件が変わったため承認できませんでした/)).toBeNull();
      expect(mocks.approve).toHaveBeenCalledTimes(1);
    } finally {
      dateSpy.mockRestore();
    }
  });

  // 9-C residual: the refusal was confirmed directly but its
  // publication failed, so nothing is readable from shared storage and
  // the record survived. Once storage recovers, re-tapping the enabled
  // approve button settles the old operation (replay + publish +
  // clear) and then actually starts the fresh approval.
  it("9-C: re-tapping after a publication failure settles the old operation and sends a fresh ID", async () => {
    seedRecordRaw({
      operation_id: "op-2",
      approval_source: "job_detail",
      document_id: "rev-1",
      revision: 3,
      project_id: "p",
      saved_at: Date.now(),
    });
    failAllResolutionWrites();
    mocks.approve.mockRejectedValueOnce(refusalError("acceptance_conditions_changed"));
    const view = mountWaiting();
    await screen.findByRole("region", { name: "確認してほしい内容" });
    const bar = within(view.container).getByTestId("s13-actions");
    expect(await within(bar).findByText(/条件が変わったため承認できませんでした/)).toBeTruthy();
    expect(stored()?.operation_id).toBe("op-2");
    expect(loadApprovalResolution("job-test")).toBeNull();
    // Storage recovers. The replay of op-2 returns its recorded refusal;
    // the fresh approval then succeeds.
    vi.restoreAllMocks();
    mocks.approve.mockRejectedValueOnce(refusalError("acceptance_conditions_changed"));
    mocks.approve.mockResolvedValue(success);
    const button = within(bar).getByRole("button", {
      name: "✓ 承認する",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(await screen.findByText("承認しました")).toBeTruthy();
    await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(3), { timeout: 5000 });
    const thirdId = (mocks.approve.mock.calls[2]?.[1] as { operationId: string }).operationId;
    expect(thirdId).not.toBe("op-2");
    expect(stored()).toBeNull();
  });
});
