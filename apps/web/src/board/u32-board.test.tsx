import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConversationApiError } from "../conversation/api";
import { BoardView } from "./board-view";
import { BoardStore } from "./store";
import { parseBoard, sectionKeys } from "./types";

const m = vi.hoisted(() => ({
  global: vi.fn(),
  detail: vi.fn(),
  approve: vi.fn(),
  retry: vi.fn(),
  open: vi.fn(),
  go: vi.fn(),
}));
vi.mock("./api", async (orig) => ({
  ...(await orig<typeof import("./api")>()),
  fetchBoard: m.global,
  fetchJobDetail: m.detail,
}));
vi.mock("../conversation/api", async (orig) => ({
  ...(await orig<typeof import("../conversation/api")>()),
  approveJobApi: m.approve,
  retryBoardTurn: m.retry,
}));
vi.mock("./open-job-detail", () => ({ useOpenJobDetail: () => m.open }));
vi.mock("./landing", () => ({ useGoToConversation: () => m.go }));
vi.mock("../frame/outbox-context", () => ({ useOutboxSnapshot: () => ({ entries: [] }) }));
const stamp = "2026-12-01T00:00:00.000Z";
function board(pid: string) {
  const base = {
    card_type: "job",
    card_key: "j",
    member_id: "m",
    member_name: "担当A",
    project_id: "p",
    project_name: "試験PJ",
    section: "awaiting_action",
    group: "awaiting_action",
    title: "確認するジョブ",
    status: "waiting_approval",
    status_label: "承認待ち",
    conversation_id: "c",
    created_at: stamp,
    updated_at: stamp,
    linked_tasks: [],
    related_notes: [],
  };
  const completed = {
    ...base,
    card_key: "d",
    title: "完了した案件",
    section: "completed",
    group: "completed",
    status: "done",
    status_label: "完了",
  };
  const extra = {
    ...base,
    card_type: "case",
    card_key: "k",
    title: "外部の返信待ち",
    member_id: null,
    member_name: null,
    section: "working",
    group: "working",
    status: "working",
    case_info: {
      waiting_on: "external",
      condition_kind: "wait",
      condition_text: "返答が届く",
      job_id: null,
      revision: 1,
    },
  };
  return parseBoard({
    project: { id: pid, name: pid, status: "active" },
    columns: [],
    action_required_total: 1,
    generated_at: stamp,
    sections: sectionKeys.map((section) => ({
      section,
      cards: [base, completed, ...(pid === "@all" ? [extra] : [])].filter(
        (x) => x.section === section,
      ),
    })),
  });
}
function mount() {
  const store = new BoardStore("p"),
    data = board("p"),
    state = { ...store.snapshot(), data, received: Date.now() };
  store.snapshot = () => state;
  store.refresh = vi.fn(async () => {});
  const { rerender } = render(<BoardView store={store} visible />);
  return { store, rerender };
}
beforeEach(() => {
  m.global.mockResolvedValue(board("@all"));
  m.detail.mockResolvedValue({
    job: {
      id: "j",
      status: "waiting_approval",
      result_message_id: "request",
      message_id: "origin",
      conversation_id: "c",
      project_id: "p",
    },
    conversation: { id: "c", project_id: "p" },
  });
  m.approve.mockResolvedValue({
    job_id: "j",
    status: "completed",
    successor_job_id: "later",
    approval_message_id: "record",
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
test("entry switches scope, filters by waiting owner, folds terminal cards and retains a case without an owner", async () => {
  mount();
  expect(await screen.findByText("外部の返信待ち")).toBeTruthy();
  expect(m.global.mock.calls[0]?.[0]).toBe("@all");
  const fold = screen.getByRole("button", { name: /完了・中止 1件/ });
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(fold);
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "本人待ち (1)" }));
  expect(screen.queryByText("外部の返信待ち")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "このPJ" }));
  expect(screen.queryByText("外部の返信待ち")).toBeNull();
  expect(screen.getByText("確認するジョブ")).toBeTruthy();
});
test("only explicit second confirmation writes the job_detail contract; success has no Undo or S13 navigation", async () => {
  mount();
  await screen.findByText("外部の返信待ち");
  fireEvent.click(screen.getByRole("button", { name: "承認" }));
  const dialog = await screen.findByRole("dialog", { name: "承認の確認" });
  expect(dialog.textContent).toContain("同じ担当の後続ジョブ");
  expect(m.approve).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "戻る" }));
  expect(m.approve).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "承認" }));
  const confirm = await screen.findByRole("button", { name: "承認を確定" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(await screen.findByText("承認しました（会話に記録）")).toBeTruthy();
  expect(m.approve).toHaveBeenCalledTimes(1);
  expect(m.approve).toHaveBeenCalledWith("j", {
    approvalSource: "job_detail",
    operationId: expect.any(String),
  });
  expect(m.open).not.toHaveBeenCalled();
  expect(screen.queryByText("元に戻す")).toBeNull();
});
test("changed job evidence prevents confirmation and never writes", async () => {
  m.detail.mockResolvedValue({ job: { status: "completed" }, conversation: null });
  mount();
  await screen.findByText("外部の返信待ち");
  fireEvent.click(screen.getByRole("button", { name: "承認" }));
  await waitFor(() =>
    expect(screen.getByText("最新の依頼を元の会話で確認してください。")).toBeTruthy(),
  );
  expect(screen.queryByRole("button", { name: "承認を確定" })).toBeNull();
  expect(m.approve).not.toHaveBeenCalled();
});

test("retry quotes the original in a fresh turn only after confirmation, with the same message id after an uncertain response", async () => {
  // jsdom has no SubtleCrypto; the production implementation uses browser SHA-256.
  vi.stubGlobal("crypto", {
    subtle: { digest: vi.fn(async () => new Uint8Array(32).fill(7).buffer) },
  });
  try {
    const data = board("@all"),
      src = data.sections?.[0]?.cards[0];
    if (!src || !data.sections) throw Error();
    data.sections[0]!.cards = [];
    data.sections[1]!.cards = [
      {
        ...src,
        card_key: "failed",
        status: "failed",
        section: "failed",
        group: "failed",
        message_id: "origin",
      },
    ];
    m.global.mockResolvedValue(data);
    m.detail.mockResolvedValue({
      job: {
        id: "failed",
        status: "failed",
        updated_at: stamp,
        message_id: "origin",
        target_member_id: "m",
      },
      conversation: { id: "c", project_id: "p" },
    });
    m.retry.mockRejectedValueOnce(Error("unknown")).mockResolvedValueOnce(undefined);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "再実行" }));
    expect(m.retry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "再実行を依頼する" }));
    await screen.findByRole("button", { name: "同じ依頼の結果を確認" });
    fireEvent.click(screen.getByRole("button", { name: "このPJ" }));
    expect(screen.queryByRole("button", { name: "同じ依頼の結果を確認" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "全案件" }));
    const retrySame = await screen.findByRole("button", { name: "同じ依頼の結果を確認" });
    expect(screen.queryByRole("button", { name: "再実行を依頼する" })).toBeNull();
    expect(m.retry).toHaveBeenCalledTimes(1);
    fireEvent.click(retrySame);
    expect(await screen.findByText("元の会話で同じ担当へ再実行を依頼しました。")).toBeTruthy();
    expect(m.retry.mock.calls[0]).toEqual(["c", "m", "origin", "failed", expect.any(String)]);
    expect(m.retry.mock.calls[1]).toEqual(m.retry.mock.calls[0]);
    expect(m.open).not.toHaveBeenCalled();
    expect(m.approve).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
}, 30000);

test("actual transport serializes exclusive job_detail mode and a quoted, normally accepted retry turn", async () => {
  const api = await vi.importActual<typeof import("../conversation/api")>("../conversation/api");
  const transport = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ job_ids: ["new"], status: "completed" }),
  );
  vi.stubGlobal("fetch", transport);
  try {
    await api.approveJobApi(
      "job-a",
      { operationId: "op", approvalSource: "job_detail" },
      undefined,
      transport,
    );
    await api.retryBoardTurn("conv", "member", "msg", "job-a", "new-message");
    expect(String(transport.mock.calls[0]?.[0])).toContain("/api/v1/jobs/job-a/approve");
    expect(JSON.parse(String(transport.mock.calls[0]?.[1]?.body))).toEqual({
      operation_id: "op",
      approval_source: "job_detail",
    });
    expect(String(transport.mock.calls[1]?.[0])).toContain("/api/v1/conversations/conv/messages");
    expect(JSON.parse(String(transport.mock.calls[1]?.[1]?.body))).toEqual({
      message_id: "new-message",
      quote_message_id: "msg",
      content_md: expect.stringContaining("job-a"),
      recipients: [{ member_id: "member" }],
    });
  } finally {
    vi.unstubAllGlobals();
  }
}, 30000);

function withSecondMember() {
  const data = board("@all");
  const card = data.sections?.find((s) => s.section === "working")?.cards[0];
  if (!card) throw Error("missing fixture");
  card.member_id = "other";
  card.member_name = "担当B";
  return data;
}

test("approval stays pending across a filter unmount, including a late unknown response; reconciling reuses the one operation", async () => {
  m.global.mockResolvedValue(withSecondMember());
  let reject!: (error: Error) => void;
  m.approve.mockImplementationOnce(
    () =>
      new Promise((_, no) => {
        reject = no;
      }),
  );
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "承認" }));
  fireEvent.click(await screen.findByRole("button", { name: "承認を確定" }));
  const original = m.approve.mock.calls[0];
  expect(original?.[1].operationId).toEqual(expect.any(String));
  fireEvent.click(screen.getByRole("button", { name: "担当B" }));
  expect(screen.queryByText("確認するジョブ")).toBeNull();
  reject(Error("no response"));
  fireEvent.click(screen.getByRole("button", { name: "全員" }));
  await screen.findByText(/結果未確認/);
  expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
  expect(screen.queryByRole("button", { name: "戻る" })).toBeNull();
  expect(m.approve).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "同じ承認の結果を確認" }));
  await screen.findByText("承認しました（会話に記録）");
  expect(m.approve.mock.calls).toEqual([original, original]);
}, 30000);

test("a changed snapshot of the same job holds its previous uncertain approval without permitting another operation", async () => {
  const global = withSecondMember();
  const original = global.sections?.[0]?.cards[0];
  if (!original) throw Error();
  original.updated_at = "2026-12-02T00:00:00.000Z";
  m.global.mockResolvedValue(global);
  m.approve.mockRejectedValueOnce(Error("unknown"));
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "承認" }));
  fireEvent.click(await screen.findByRole("button", { name: "承認を確定" }));
  await screen.findByText(/結果未確認/);
  fireEvent.click(screen.getByRole("button", { name: "このPJ" }));
  expect(await screen.findByText(/対象が変わったため保留/)).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: /承認を確定|^承認$|同じ承認の結果を確認/ }),
  ).toBeNull();
  expect(m.approve).toHaveBeenCalledTimes(1);
});

test("a detail with a different job ID but otherwise valid target evidence cannot be approved", async () => {
  m.detail.mockResolvedValue({
    job: {
      id: "other-job",
      status: "waiting_approval",
      result_message_id: "request",
      message_id: "origin",
      conversation_id: "c",
      project_id: "p",
    },
    conversation: { id: "c", project_id: "p" },
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "承認" }));
  await screen.findByText("最新の依頼を元の会話で確認してください。");
  expect(screen.queryByRole("button", { name: "承認を確定" })).toBeNull();
  expect(m.approve).not.toHaveBeenCalled();
});

test("past history filters the completed set before paging it by twenty and resets the limit on return", async () => {
  const data = board("@all");
  const completed = data.sections?.find((s) => s.section === "completed");
  const card = completed?.cards[0];
  if (!completed || !card) throw Error();
  completed.cards = [
    card,
    {
      ...card,
      card_key: "boundary",
      title: "ちょうど7日前",
      updated_at: "2026-11-24T00:00:00.000Z",
    },
    ...Array.from({ length: 41 }, (_, i) => ({
      ...card,
      card_key: "old-" + i,
      title: "過去案件" + i,
      updated_at: "2026-11-23T23:59:59.999Z",
    })),
  ];
  m.global.mockResolvedValue(data);
  mount();
  const section = await screen.findByRole("region", { name: "完了・中止" });
  const ui = within(section);
  fireEvent.click(ui.getByRole("button", { name: /完了・中止 43件/ }));
  expect(section.querySelectorAll("article")).toHaveLength(20);
  fireEvent.click(ui.getByRole("button", { name: /過去の履歴を見る/ }));
  expect(ui.queryByText("完了した案件")).toBeNull();
  expect(ui.queryByText("ちょうど7日前")).toBeNull();
  expect(section.querySelectorAll("article")).toHaveLength(20);
  fireEvent.click(ui.getByRole("button", { name: "もっと見る" }));
  expect(section.querySelectorAll("article")).toHaveLength(40);
  fireEvent.click(ui.getByRole("button", { name: "もっと見る" }));
  expect(section.querySelectorAll("article")).toHaveLength(41);
  expect(ui.queryByRole("button", { name: "もっと見る" })).toBeNull();
  fireEvent.click(ui.getByRole("button", { name: "直近の履歴に戻る" }));
  expect(section.querySelectorAll("article")).toHaveLength(20);
  expect(ui.getByText("完了した案件")).toBeTruthy();
}, 30000);

test("approval keeps sending and unknown state across a full face remount on the same store", async () => {
  let reject!: (error: Error) => void;
  m.approve.mockImplementationOnce(
    () =>
      new Promise((_, no) => {
        reject = no;
      }),
  );
  const uuid = vi.spyOn(crypto, "randomUUID");
  try {
    const { store, rerender } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "承認" }));
    fireEvent.click(await screen.findByRole("button", { name: "承認を確定" }));
    const original = m.approve.mock.calls[0];
    expect(original?.[1].operationId).toEqual(expect.any(String));
    expect(uuid).toHaveBeenCalledTimes(1);

    // A full surface removal also removes its CaseBoard, just like the target
    // branch of BoardSurface does. The caller deliberately reuses the Store.
    rerender(<div data-testid="other-board-face" />);
    expect(screen.queryByTestId("s14-board")).toBeNull();
    rerender(<BoardView store={store} visible />);
    const sending = await screen.findByRole("button", { name: "承認を確定" });
    expect((sending as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(sending);
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    expect(m.approve).toHaveBeenCalledTimes(1);
    expect(uuid).toHaveBeenCalledTimes(1);

    // The old handler settles after a second removal, not in its originating Row.
    rerender(<div data-testid="other-board-face" />);
    reject(Error("no response"));
    rerender(<BoardView store={store} visible />);
    await screen.findByText(/結果未確認/);
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    expect(screen.queryByRole("button", { name: "戻る" })).toBeNull();
    expect(m.approve).toHaveBeenCalledTimes(1);
    expect(m.detail).toHaveBeenCalledTimes(1);
    expect(uuid).toHaveBeenCalledTimes(1);

    // A subsequent 4xx cannot settle an earlier ambiguous write.
    m.approve.mockRejectedValueOnce(Object.assign(Error("conflict"), { status: 409 }));
    fireEvent.click(screen.getByRole("button", { name: "同じ承認の結果を確認" }));
    const same = await screen.findByRole("button", { name: "同じ承認の結果を確認" });
    expect(m.approve.mock.calls).toEqual([original, original]);
    fireEvent.click(same);
    await screen.findByText("承認しました（会話に記録）");
    expect(m.approve.mock.calls).toEqual([original, original, original]);
    expect(uuid).toHaveBeenCalledTimes(1);
  } finally {
    uuid.mockRestore();
  }
}, 30000);

test("retry retains its unknown state and original message ID across a full face remount", async () => {
  const digest = vi.fn(async () => new Uint8Array(32).fill(7).buffer);
  vi.stubGlobal("crypto", { subtle: { digest } });
  try {
    const data = board("@all");
    const awaiting = data.sections?.find((s) => s.section === "awaiting_action");
    const failed = data.sections?.find((s) => s.section === "failed");
    const src = awaiting?.cards[0];
    if (!awaiting || !failed || !src) throw Error("missing fixture");
    awaiting.cards = [];
    failed.cards = [
      {
        ...src,
        card_key: "failed",
        status: "failed",
        section: "failed",
        group: "failed",
        message_id: "origin",
      },
    ];
    m.global.mockResolvedValue(data);
    m.detail.mockResolvedValue({
      job: {
        id: "failed",
        status: "failed",
        updated_at: stamp,
        message_id: "origin",
        target_member_id: "m",
      },
      conversation: { id: "c", project_id: "p" },
    });
    m.retry.mockRejectedValueOnce(Error("no response")).mockResolvedValueOnce(undefined);
    const { store, rerender } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "再実行" }));
    fireEvent.click(screen.getByRole("button", { name: "再実行を依頼する" }));
    await screen.findByRole("button", { name: "同じ依頼の結果を確認" });
    const original = m.retry.mock.calls[0];
    expect(original).toEqual(["c", "m", "origin", "failed", expect.any(String)]);
    expect(digest).toHaveBeenCalledTimes(1);

    rerender(<div data-testid="other-board-face" />);
    expect(screen.queryByTestId("s14-board")).toBeNull();
    rerender(<BoardView store={store} visible />);
    const same = await screen.findByRole("button", { name: "同じ依頼の結果を確認" });
    expect(screen.getByText(/受付結果が未確認/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "再実行を依頼する" })).toBeNull();
    expect((screen.getByRole("button", { name: "再実行" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(m.retry).toHaveBeenCalledTimes(1);
    expect(digest).toHaveBeenCalledTimes(1);
    fireEvent.click(same);
    await screen.findByText("元の会話で同じ担当へ再実行を依頼しました。");
    expect(m.retry.mock.calls).toEqual([original, original]);
    // A merely deterministic regenerated ID would match but call digest again.
    expect(digest).toHaveBeenCalledTimes(1);
    expect(m.approve).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
}, 30000);

test("transient detail GET failures allow a fresh read on the same card before any approval write", async () => {
  m.detail
    .mockRejectedValueOnce(new TypeError("network unavailable"))
    .mockRejectedValueOnce(new ConversationApiError("取得失敗", 503));
  const uuid = vi.spyOn(crypto, "randomUUID");
  try {
    mount();
    for (const attempts of [1, 2]) {
      fireEvent.click(await screen.findByRole("button", { name: "承認" }));
      await waitFor(() => {
        expect(m.detail).toHaveBeenCalledTimes(attempts);
        expect(
          (screen.getByRole("button", { name: "承認" }) as HTMLButtonElement).disabled,
        ).toBe(false);
      });
      expect(screen.queryByRole("button", { name: "承認を確定" })).toBeNull();
      expect(m.approve).not.toHaveBeenCalled();
      expect(uuid).not.toHaveBeenCalled();
    }
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    const confirm = await screen.findByRole("button", { name: "承認を確定" });
    expect(m.detail).toHaveBeenCalledTimes(3);
    expect(m.approve).not.toHaveBeenCalled();
    expect(uuid).toHaveBeenCalledTimes(1);
    fireEvent.click(confirm);
    await screen.findByText("承認しました（会話に記録）");
    expect(m.approve).toHaveBeenCalledTimes(1);
  } finally {
    uuid.mockRestore();
  }
}, 30000);

test("a rejected invalid detail response remains refused even though the API uses a synthetic 500", async () => {
  // api.ts itself rejects the wrong job/conversation ID before returning Detail.
  m.detail.mockRejectedValueOnce(
    new ConversationApiError("Invalid response", 500, "invalid_response"),
  );
  const { store, rerender } = mount();
  fireEvent.click(await screen.findByRole("button", { name: "承認" }));
  await screen.findByText("最新の依頼を元の会話で確認してください。");
  rerender(<div data-testid="other-board-face" />);
  rerender(<BoardView store={store} visible />);
  await screen.findByText("最新の依頼を元の会話で確認してください。");
  expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
  expect(screen.queryByRole("button", { name: "承認を確定" })).toBeNull();
  expect(m.detail).toHaveBeenCalledTimes(1);
  expect(m.approve).not.toHaveBeenCalled();
}, 30000);

test("an uncertain approval survives the real target-specification round trip on the same store", async () => {
  m.approve.mockRejectedValueOnce(Error("no response"));
  const uuid = vi.spyOn(crypto, "randomUUID");
  try {
    const { store, rerender } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "承認" }));
    fireEvent.click(await screen.findByRole("button", { name: "承認を確定" }));
    await screen.findByText(/結果未確認/);
    const original = m.approve.mock.calls[0];
    expect(original?.[1].operationId).toEqual(expect.any(String));
    expect(m.approve).toHaveBeenCalledTimes(1);
    expect(uuid).toHaveBeenCalledTimes(1);

    // Take the actual target-specification route of BoardSurface: a linked-task
    // hash makes it drop CaseBoard (data.sections && !target) for the column face.
    rerender(<BoardView store={store} visible taskLandingHash="#linked-task:m:task-1" />);
    await screen.findByText(/対象タスクは表示範囲にありません/);
    expect(screen.queryByRole("button", { name: "同じ承認の結果を確認" })).toBeNull();
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    expect(m.approve).toHaveBeenCalledTimes(1);

    // Back to the unspecified face on the same store: the uncertain approval is
    // restored under its original operation ID, with no fresh read or write.
    rerender(<BoardView store={store} visible />);
    const same = await screen.findByRole("button", { name: "同じ承認の結果を確認" });
    expect(screen.getByText(/結果未確認/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    expect(m.detail).toHaveBeenCalledTimes(1);
    expect(m.approve).toHaveBeenCalledTimes(1);
    expect(uuid).toHaveBeenCalledTimes(1);

    fireEvent.click(same);
    await screen.findByText("承認しました（会話に記録）");
    expect(m.approve.mock.calls).toEqual([original, original]);
    expect(uuid).toHaveBeenCalledTimes(1);
  } finally {
    uuid.mockRestore();
  }
}, 30000);
