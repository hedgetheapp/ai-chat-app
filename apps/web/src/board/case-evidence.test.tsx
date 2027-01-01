import type { FactoryEvidenceResponse } from "@ai-chat-app/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CaseBoard } from "./case-board";
import { readCaseEvidence } from "./case-evidence-api";
import { BoardStore } from "./store";
import { parseBoard, sectionKeys } from "./types";

const legacyDetail = vi.hoisted(() => vi.fn());
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  fetchJobDetail: legacyDetail,
}));
vi.mock("./open-job-detail", () => ({ useOpenJobDetail: () => vi.fn() }));
vi.mock("./landing", () => ({ useGoToConversation: () => vi.fn() }));

const stamp = "2026-01-01T00:00:00Z";
type Section = "awaiting_action" | "working" | "completed" | "stopped";
const labels = {
  awaiting_action: "判断・回答待ち",
  working: "進行中",
  completed: "完了",
  stopped: "停止",
};
let serial = 0;
let id: string;
function board(revision: number, section: Section, project = "@all", includeJob = false) {
  const row = {
    card_type: "case",
    card_key: id,
    member_id: null,
    member_name: null,
    project_id: "p",
    project_name: "Example",
    section,
    group: section === "stopped" ? "awaiting_action" : section,
    title: "案件例",
    status: section,
    status_label: labels[section],
    conversation_id: null,
    created_at: stamp,
    updated_at: stamp,
    linked_tasks: [],
    related_notes: [],
    case_info: {
      waiting_on: section === "working" ? "member" : "self",
      condition_kind: "event",
      condition_text: `確認 rev.${revision}`,
      job_id: null,
      revision,
    },
  };
  const legacy = {
    ...row,
    card_type: "job",
    card_key: "legacy-job",
    member_id: "legacy-member",
    member_name: "Example",
    section: "awaiting_action",
    group: "awaiting_action",
    title: "既存ジョブ",
    status: "waiting_approval",
    status_label: "承認待ち",
    conversation_id: "legacy-conversation",
    message_id: "legacy-message",
    case_info: null,
  };
  const cards = includeJob ? [row, legacy] : [row];
  return {
    project: { id: project, name: "Example", status: "active" },
    columns: [],
    generated_at: stamp,
    action_required_total: (section === "awaiting_action" ? 1 : 0) + (includeJob ? 1 : 0),
    sections: sectionKeys.map((s) => ({ section: s, cards: cards.filter((c) => c.section === s) })),
  };
}

function pack(round = 1): FactoryEvidenceResponse {
  return {
    case_id: id,
    id: "e" + round,
    task_id: "T-01",
    head_sha: "a".repeat(40),
    round,
    pr_number: 7,
    ci_status: "green",
    verdict: "PASS",
    summary_lines: ["要点" + round, "補足"],
    created_at: stamp,
    updated_at: stamp,
    evidence_ref: "https://drive.google.com/file/d/example/view",
  };
}

const snapshot = (revision: number, evidences = [pack()]) => ({ revision, evidences });
type Decision = { decision: "approve" | "reject"; revision: number };
function transport(revision = 3, section: Section = "awaiting_action") {
  const state = {
    revision,
    section,
    evidence: snapshot(revision) as unknown,
    failEvidence: false,
    includeJob: false,
  };
  const events: string[] = [];
  const decide = vi.fn(async (body: Decision) => {
    state.revision = body.revision + 1;
    state.section = body.decision === "approve" ? "completed" : "stopped";
    state.evidence = snapshot(
      state.revision,
      (state.evidence as ReturnType<typeof snapshot>).evidences,
    );
    return Response.json({ id, state: state.section, revision: state.revision });
  });
  const evidence = vi.fn(async () =>
    state.failEvidence ? new Response(null, { status: 503 }) : Response.json(state.evidence),
  );
  const boardRead = vi.fn(async (project: string) =>
    Response.json(board(state.revision, state.section, project, state.includeJob)),
  );
  const legacyApproval = vi.fn(async (_body: unknown) =>
    Response.json({
      job_id: "legacy-job",
      status: "completed",
      successor_job_id: "later",
      approval_message_id: "record",
    }),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/v1/board" || path === "/api/v1/projects/p/board") {
        events.push("board");
        return boardRead(path.endsWith("p/board") ? "p" : "@all");
      }
      if (path === `/api/v1/cases/${id}/evidences`) {
        events.push("evidences");
        return evidence();
      }
      if (path === `/api/v1/cases/${id}/decide`) {
        expect(init?.method).toBe("POST");
        events.push("decide");
        return decide(JSON.parse(String(init?.body)));
      }
      if (path === "/api/v1/jobs/legacy-job/approve") {
        expect(init?.method).toBe("POST");
        events.push("legacy-approve");
        return legacyApproval(JSON.parse(String(init?.body)));
      }
      throw new Error("Unexpected path: " + path);
    }),
  );
  return { state, events, evidence, decide, boardRead, legacyApproval };
}

function mount(revision = 3, section: Section = "awaiting_action", emptyProject = false) {
  const store = new BoardStore("p");
  store.refresh = vi.fn(async () => {});
  const project = board(revision, section, "p");
  if (emptyProject) {
    project.sections = project.sections.map((s) => ({ ...s, cards: [] }));
    project.action_required_total = 0;
  }
  const view = (data: ReturnType<typeof board>) => (
    <CaseBoard
      project={parseBoard(data)}
      store={store}
      visible
      stale={false}
      memberHead={() => null}
      pendingRows={() => null}
    />
  );
  const mounted = render(view(project));
  return {
    publishProject: (revision: number, section: Section) =>
      mounted.rerender(
        view({
          ...board(revision, section, "p"),
          generated_at: "2026-01-02T00:00:00Z",
        }),
      ),
  };
}

async function approval() {
  const button = (await screen.findByRole("button", { name: "承認" })) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  return button;
}

async function openEvidence() {
  fireEvent.click(await screen.findByRole("button", { name: /案件例/ }));
  return within(await screen.findByRole("dialog", { name: "証拠詳細" }));
}

async function retryAtParentRevision(revision: number) {
  // The legacy condition is owned by the parent row, not the evidence GET.
  // Scope the alert to the displayed revision, rather than to a transient
  // old Row that is about to be replaced by a refresh.
  const condition = await screen.findByText(`確認 rev.${revision}`);
  const slot = condition.closest(".u32-slot");
  if (!(slot instanceof HTMLElement)) throw Error("Missing parent row");
  const alert = await within(slot).findByRole("alert");
  return within(alert).getByRole("button", { name: "再取得" });
}

function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

beforeEach(() => {
  id = "case-" + ++serial;
  legacyDetail.mockReset();
  legacyDetail.mockResolvedValue({
    job: {
      id: "legacy-job",
      status: "waiting_approval",
      result_message_id: "legacy-result",
      message_id: "legacy-message",
      conversation_id: "legacy-conversation",
      project_id: "p",
    },
    conversation: { id: "legacy-conversation", project_id: "p" },
  });
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test.each([
  ["承認", "approve", "completed", "完了・中止"],
  ["差し戻す", "reject", "stopped", "停止"],
] as const)(
  "%s uses the displayed version and retains terminal evidence through the parent Row",
  async (label, decision, section, regionLabel) => {
    const m = transport();
    const pending = deferred();
    m.decide.mockReturnValueOnce(pending.promise);
    mount();
    const panel = await openEvidence();
    expect(panel.getByText("rev.3")).toBeTruthy();
    expect(panel.getByText("a".repeat(40))).toBeTruthy();
    expect(panel.getByText("#7 · R1")).toBeTruthy();
    const button = panel.getByRole("button", { name: label });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(m.decide).toHaveBeenCalledTimes(1);
    expect(m.decide).toHaveBeenCalledWith({ decision, revision: 3 });
    m.state.revision = 4;
    m.state.section = section;
    m.state.evidence = snapshot(4);
    pending.resolve(Response.json({ id, state: section, revision: 4 }));

    if (section === "completed") {
      const fold = await screen.findByRole("button", { name: /完了・中止 1件/ });
      if (fold.getAttribute("aria-expanded") === "false") fireEvent.click(fold);
    }
    const region = await screen.findByRole("region", { name: regionLabel });
    fireEvent.click(await within(region).findByRole("button", { name: /案件例/ }));
    const settled = within(await screen.findByRole("dialog", { name: "証拠詳細" }));
    expect(settled.getByText(labels[section])).toBeTruthy();
    expect(settled.getByText("rev.4")).toBeTruthy();
    expect(settled.getByText("a".repeat(40))).toBeTruthy();
    expect(settled.getByText("要点1")).toBeTruthy();
    expect(settled.getByText("#7 · R1")).toBeTruthy();
    expect(settled.getByText("PASS · CI 緑")).toBeTruthy();
    expect(settled.getByRole("link")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    expect(screen.queryByRole("button", { name: "差し戻す" })).toBeNull();
    expect(m.events.slice(0, 5)).toEqual(["board", "evidences", "decide", "board", "evidences"]);
    expect(m.decide).toHaveBeenCalledTimes(1);
  },
);

test("409 re-reads both versions and requires a new explicit decision", async () => {
  const m = transport();
  m.decide.mockImplementationOnce(async () => {
    m.state.revision = 4;
    m.state.evidence = snapshot(4, [pack(2)]);
    return Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 });
  });
  mount();
  fireEvent.click(await approval());
  await screen.findByText("最新の状態に更新しました");
  await screen.findByText("要点2");
  expect(m.events.slice(0, 5)).toEqual(["board", "evidences", "decide", "board", "evidences"]);
  const panel = await openEvidence();
  expect(panel.getByText("rev.4")).toBeTruthy();
  expect(panel.getByText("#7 · R2")).toBeTruthy();
  expect(m.decide).toHaveBeenCalledTimes(1);
  fireEvent.click(panel.getByRole("button", { name: "差し戻す" }));
  await waitFor(() =>
    expect(m.decide.mock.calls.map(([body]) => body)).toEqual([
      { decision: "approve", revision: 3 },
      { decision: "reject", revision: 4 },
    ]),
  );
  const stopped = await screen.findByRole("region", { name: "停止" });
  fireEvent.click(await within(stopped).findByRole("button", { name: /案件例/ }));
  const settled = within(await screen.findByRole("dialog", { name: "証拠詳細" }));
  expect(settled.getByText("rev.5")).toBeTruthy();
  expect(settled.getByText("#7 · R2")).toBeTruthy();
  expect(settled.queryByRole("button", { name: "承認" })).toBeNull();
});

test("REV-04 waits for the parent refresh and the new Row's bound display", async () => {
  const m = transport();
  mount();
  const button = await approval();
  const parent = deferred();
  const child = deferred();
  m.decide.mockImplementationOnce(async () => {
    m.state.revision = 4;
    m.state.evidence = snapshot(4, [pack(2)]);
    return Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 });
  });
  m.boardRead
    .mockImplementationOnce(async (project) => Response.json(board(4, "awaiting_action", project)))
    .mockReturnValueOnce(parent.promise);
  m.evidence
    .mockImplementationOnce(async () => Response.json(snapshot(4, [pack(2)])))
    .mockReturnValueOnce(child.promise);
  fireEvent.click(button);
  await waitFor(() => expect(m.boardRead).toHaveBeenCalledTimes(3));
  expect(m.events.slice(0, 6)).toEqual([
    "board",
    "evidences",
    "decide",
    "board",
    "evidences",
    "board",
  ]);
  expect(screen.getByText("表示は未更新です。")).toBeTruthy();
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  expect(screen.queryByText("要点2")).toBeNull();
  expect(screen.queryByRole("button", { name: "承認" })).toBeNull();

  await act(async () => {
    parent.resolve(Response.json(board(4, "awaiting_action")));
    await parent.promise;
  });
  await waitFor(() => expect(m.evidence).toHaveBeenCalledTimes(3));
  expect(screen.getByText("表示は未更新です。")).toBeTruthy();
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  expect(screen.queryByText("要点2")).toBeNull();
  await act(async () => {
    child.resolve(Response.json(snapshot(4, [pack(2)])));
    await child.promise;
  });
  await screen.findByText("要点2");
  expect(await screen.findByText("最新の状態に更新しました")).toBeTruthy();
  expect(screen.queryByText("表示は未更新です。")).toBeNull();
  const panel = await openEvidence();
  expect(panel.getByText("rev.4")).toBeTruthy();
  expect(m.decide).toHaveBeenCalledTimes(1);
});

test.each(["failed", "old"] as const)(
  "REV-04 leaves the display unupdated when only the parent refresh is %s",
  async (mode) => {
    const m = transport();
    mount();
    const button = await approval();
    const parent = deferred();
    m.decide.mockImplementationOnce(async () => {
      m.state.revision = 4;
      m.state.evidence = snapshot(4, [pack(2)]);
      return Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 });
    });
    m.boardRead
      .mockImplementationOnce(async (project) =>
        Response.json(board(4, "awaiting_action", project)),
      )
      .mockReturnValueOnce(parent.promise);
    fireEvent.click(button);
    await waitFor(() => expect(m.boardRead).toHaveBeenCalledTimes(3));
    await act(async () => {
      parent.resolve(
        mode === "failed"
          ? new Response(null, { status: 503 })
          : Response.json(board(3, "awaiting_action")),
      );
      await parent.promise;
    });
    if (mode === "failed") await screen.findByText("最新の情報を取得できませんでした。");
    expect(screen.getByText("表示は未更新です。")).toBeTruthy();
    expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
    expect(screen.queryByText("要点2")).toBeNull();
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "ボードを再取得" }));
    await screen.findByText("要点2");
    expect(await screen.findByText("最新の状態に更新しました")).toBeTruthy();
    expect(screen.queryByText("表示は未更新です。")).toBeNull();
    expect(m.decide).toHaveBeenCalledTimes(1);
  },
);

test("REV-04 discards the old scope's receipt while the parent refresh is pending", async () => {
  const m = transport();
  mount(3, "awaiting_action", true);
  const button = await approval();
  const parent = deferred();
  m.decide.mockImplementationOnce(async () => {
    m.state.revision = 4;
    m.state.evidence = snapshot(4, [pack(2)]);
    return Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 });
  });
  m.boardRead
    .mockImplementationOnce(async (project) => Response.json(board(4, "awaiting_action", project)))
    .mockReturnValueOnce(parent.promise);
  fireEvent.click(button);
  await waitFor(() => expect(m.boardRead).toHaveBeenCalledTimes(3));
  expect(screen.getByText("表示は未更新です。")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "このPJ" }));
  expect(screen.queryByText("案件例")).toBeNull();
  await act(async () => {
    parent.resolve(Response.json(board(4, "awaiting_action")));
    await parent.promise;
  });
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  expect(screen.queryByText("案件例")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "全案件" }));
  await screen.findByText("要点2");
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  expect(m.decide).toHaveBeenCalledTimes(1);
});

test("REV-04 also discards an inner reconciliation interrupted by a scope switch", async () => {
  const m = transport();
  mount(3, "awaiting_action", true);
  const button = await approval();
  const inner = deferred();
  m.decide.mockImplementationOnce(async () => {
    m.state.revision = 4;
    m.state.evidence = snapshot(4, [pack(2)]);
    return Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 });
  });
  m.evidence.mockReturnValueOnce(inner.promise);
  fireEvent.click(button);
  await waitFor(() => expect(m.evidence).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole("button", { name: "このPJ" }));
  await act(async () => {
    inner.resolve(Response.json(snapshot(4, [pack(2)])));
    await inner.promise;
  });
  expect(screen.queryByText("案件例")).toBeNull();
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  expect(screen.queryByText("表示は未更新です。")).toBeNull();
  expect(m.decide).toHaveBeenCalledTimes(1);
});

test("REV-04 cannot report completion from a Row in a collapsed completed section", async () => {
  const m = transport();
  mount();
  const button = await approval();
  const fold = screen.getByRole("button", { name: /完了・中止 0件/ });
  fireEvent.click(fold);
  fireEvent.click(fold);
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  m.decide.mockImplementationOnce(async () => {
    m.state.revision = 4;
    m.state.section = "completed";
    m.state.evidence = snapshot(4, [pack(2)]);
    return Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 });
  });
  fireEvent.click(button);
  const terminal = await screen.findByRole("button", { name: /完了・中止 1件/ });
  await waitFor(() => expect(m.evidence).toHaveBeenCalledTimes(3));
  expect(terminal.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByText("表示は未更新です。")).toBeTruthy();
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  fireEvent.click(terminal);
  expect(await screen.findByText("最新の状態に更新しました")).toBeTruthy();
  const panel = await openEvidence();
  expect(panel.getByText("rev.4")).toBeTruthy();
  expect(panel.queryByRole("button", { name: "承認" })).toBeNull();
  expect(m.decide).toHaveBeenCalledTimes(1);
});

test("REV-05 receives a late 409 after a same-scope parent Row replacement", async () => {
  const m = transport();
  const pending = deferred();
  m.decide.mockReturnValueOnce(pending.promise);
  const view = mount();
  const oldButton = await approval();
  fireEvent.click(oldButton);
  expect(m.decide).toHaveBeenCalledWith({ decision: "approve", revision: 3 });

  // The parent publishes rev.4 before the POST response. The new Row reads
  // its evidence while the original POST still owns the gate.
  m.state.revision = 4;
  m.state.evidence = snapshot(4, [pack(2)]);
  view.publishProject(4, "awaiting_action");
  await screen.findByText("要点2");
  expect(oldButton.isConnected).toBe(false);
  const newButton = screen.getByRole<HTMLButtonElement>("button", { name: "承認" });
  expect(newButton.disabled).toBe(true);
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  await act(async () => {
    pending.resolve(
      Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 }),
    );
    await pending.promise;
  });
  expect(await screen.findByText("表示は未更新です。")).toBeTruthy();
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
  // The already-read rev.4 was observed before endWrite advanced the epoch.
  // It cannot authorize or prove recovery until it is explicitly reacquired.
  const held = await screen.findByText("案件情報の再確認が必要です。");
  fireEvent.click(within(held).getByRole("button", { name: "再取得" }));
  await screen.findByText("要点2");
  expect(await screen.findByText("最新の状態に更新しました")).toBeTruthy();
  const panel = await openEvidence();
  expect(panel.getByText("rev.4")).toBeTruthy();
  expect(panel.getByText("#7 · R2")).toBeTruthy();
  expect(panel.getByRole<HTMLButtonElement>("button", { name: "承認" }).disabled).toBe(false);
  expect(m.decide).toHaveBeenCalledTimes(1);
});

test("REV-05 late POST response cannot revive recovery after scope cancellation", async () => {
  const m = transport();
  const pending = deferred();
  m.decide.mockReturnValueOnce(pending.promise);
  mount(3, "awaiting_action", true);
  fireEvent.click(await approval());
  fireEvent.click(screen.getByRole("button", { name: "このPJ" }));
  expect(screen.queryByText("案件例")).toBeNull();
  m.state.revision = 4;
  m.state.evidence = snapshot(4, [pack(2)]);
  await act(async () => {
    pending.resolve(
      Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 }),
    );
    await pending.promise;
  });
  expect(screen.queryByText("表示は未更新です。")).toBeNull();
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "全案件" }));
  await screen.findByText("要点2");
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  expect(m.decide).toHaveBeenCalledTimes(1);
});

test("REV-05 legacy job completion does not cancel another case's recovery", async () => {
  const m = transport();
  m.state.includeJob = true;
  const legacy = deferred();
  m.legacyApproval.mockReturnValueOnce(legacy.promise);
  mount();
  const job = (await screen.findByText("既存ジョブ")).closest("article");
  if (!job) throw Error("Missing legacy job");
  fireEvent.click(within(job).getByRole("button", { name: "承認" }));
  const confirmation = await screen.findByRole("dialog", { name: "承認の確認" });
  fireEvent.click(within(confirmation).getByRole("button", { name: "承認を確定" }));
  await waitFor(() => expect(m.legacyApproval).toHaveBeenCalledTimes(1));
  expect(m.legacyApproval).toHaveBeenCalledWith({
    operation_id: expect.any(String),
    approval_source: "job_detail",
  });

  const parent = deferred();
  const afterLegacy = deferred();
  m.decide.mockImplementationOnce(async () => {
    m.state.revision = 4;
    m.state.evidence = snapshot(4, [pack(2)]);
    return Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 });
  });
  m.boardRead
    .mockImplementationOnce(async (project) =>
      Response.json(board(4, "awaiting_action", project, true)),
    )
    .mockReturnValueOnce(parent.promise)
    .mockReturnValueOnce(afterLegacy.promise);
  fireEvent.click(await approval());
  await waitFor(() => expect(m.boardRead).toHaveBeenCalledTimes(3));
  expect(screen.getByText("表示は未更新です。")).toBeTruthy();
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();

  // The unrelated job completes while the new case's parent refresh waits.
  await act(async () => {
    legacy.resolve(
      Response.json({
        job_id: "legacy-job",
        status: "completed",
        successor_job_id: "later",
        approval_message_id: "record",
      }),
    );
    await legacy.promise;
  });
  await waitFor(() => expect(m.boardRead).toHaveBeenCalledTimes(4));
  expect(screen.getByText("承認しました（会話に記録）")).toBeTruthy();
  expect(screen.getByText("表示は未更新です。")).toBeTruthy();
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  await act(async () => {
    // The job-triggered newer parent read owns the display; the canceled
    // earlier request must not publish anything or settle the case ticket.
    parent.resolve(Response.json(board(4, "awaiting_action", "@all", true)));
    await parent.promise;
  });
  expect(screen.getByText("表示は未更新です。")).toBeTruthy();
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  await act(async () => {
    m.state.includeJob = false;
    afterLegacy.resolve(Response.json(board(4, "awaiting_action")));
    await afterLegacy.promise;
  });
  await screen.findByText("要点2");
  expect(await screen.findByText("最新の状態に更新しました")).toBeTruthy();
  expect(screen.queryByText("表示は未更新です。")).toBeNull();
  const panel = await openEvidence();
  expect(panel.getByText("rev.4")).toBeTruthy();
  expect(m.legacyApproval).toHaveBeenCalledTimes(1);
  expect(m.decide).toHaveBeenCalledTimes(1);
});

test.each([
  [3, 4],
  [4, 3],
] as const)(
  "board revision %i and evidence revision %i cannot authorize until both agree",
  async (rowRevision, evidenceRevision) => {
    const m = transport(rowRevision);
    m.state.evidence = snapshot(evidenceRevision, [pack(9)]);
    mount(rowRevision);
    const alert = await screen.findByRole("alert");
    expect(m.evidence.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    expect(screen.queryByText("要点9")).toBeNull();
    expect(m.decide).not.toHaveBeenCalled();

    m.state.revision = 4;
    m.state.evidence = snapshot(4, [pack(2)]);
    fireEvent.click(within(alert).getByRole("button", { name: "再取得" }));
    await approval();
    const panel = await openEvidence();
    expect(panel.getByText("rev.4")).toBeTruthy();
    expect(panel.getByText("#7 · R2")).toBeTruthy();
    fireEvent.click(panel.getByRole("button", { name: "承認" }));
    await waitFor(() => {
      expect(m.decide).toHaveBeenCalledTimes(1);
      expect(m.decide).toHaveBeenCalledWith({ decision: "approve", revision: 4 });
    });
  },
);

test.each([
  ["missing", undefined],
  ["zero", 0],
  ["negative", -1],
  ["non-integer", 1.5],
  ["string", "3"],
  ["unsafe", Number.MAX_SAFE_INTEGER + 1],
] as const)("rejects a %s revision in the actual evidence envelope", async (_label, revision) => {
  const m = transport();
  m.state.evidence = { revision, evidences: [pack()] };
  await expect(readCaseEvidence(id, new AbortController().signal)).rejects.toThrow();
  mount();
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
  expect(m.decide).not.toHaveBeenCalled();
});

test("bare arrays and mixed case IDs never become actionable", async () => {
  const m = transport();
  m.state.evidence = [pack()];
  await expect(readCaseEvidence(id, new AbortController().signal)).rejects.toThrow();
  m.state.evidence = snapshot(3, [pack(), { ...pack(2), case_id: "different" }]);
  await expect(readCaseEvidence(id, new AbortController().signal)).rejects.toThrow();
  mount();
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
});

test.each(["success", "conflict", "server failure"] as const)(
  "%s with failed reconciliation never re-enables the old evidence",
  async (mode) => {
    const m = transport();
    m.decide.mockImplementationOnce(async () => {
      m.state.failEvidence = true;
      m.state.revision = 4;
      if (mode === "success") {
        m.state.section = "completed";
        return Response.json({ id, state: "completed", revision: 4 });
      }
      if (mode === "conflict")
        return Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 });
      return Response.json({ error: "internal" }, { status: 500 });
    });
    mount();
    fireEvent.click(await approval());
    await screen.findByText("再取得できませんでした");
    // Parent read 1, two send reconciliation reads, parent publication of
    // rev.4, the new Row's second read, and its failure-triggered refresh.
    // The last parent response is also rev.4, so it cannot replace this Row.
    await waitFor(() => {
      expect(m.boardRead).toHaveBeenCalledTimes(6);
      expect(m.evidence).toHaveBeenCalledTimes(5);
    });
    const firstRetry = await retryAtParentRevision(4);
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    expect(screen.queryByText("最新の状態に更新しました")).toBeNull();

    // Keep the entire stale phase fixed until BOTH generations finish:
    // the rev.4 Row's manual reads fail against the old pair, the parent
    // then publishes rev.3, and that new Row's own two reads also fail.
    // Neither generation may accept a coherent pair below the rev.4 fence.
    m.state.revision = 3;
    m.state.evidence = snapshot(3);
    m.state.failEvidence = false;
    fireEvent.click(firstRetry);
    await waitFor(() => {
      expect(m.boardRead).toHaveBeenCalledTimes(11);
      expect(m.evidence).toHaveBeenCalledTimes(9);
    });
    const secondRetry = await retryAtParentRevision(3);
    expect(firstRetry.isConnected).toBe(false);
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(m.decide).toHaveBeenCalledTimes(1);

    m.state.revision = 4;
    m.state.evidence = snapshot(4, [pack(2)]);
    fireEvent.click(secondRetry);
    const panel = await openEvidence();
    expect(panel.getByText("rev.4")).toBeTruthy();
    expect(panel.getByText("#7 · R2")).toBeTruthy();
    const next = panel.queryByRole("button", { name: "承認" }) as HTMLButtonElement | null;
    expect(Boolean(next)).toBe(mode !== "success");
    expect(m.decide).toHaveBeenCalledTimes(1);
    if (mode !== "success") {
      expect(next?.disabled).toBe(false);
      if (!next) throw Error("Missing new decision control");
      fireEvent.click(next);
      await waitFor(() => {
        expect(m.decide.mock.calls.map(([body]) => body.revision)).toEqual([3, 4]);
      });
      await screen.findByRole("button", { name: /完了・中止 1件/ });
      const completed = screen.getByRole("region", { name: "完了・中止" });
      await within(completed).findByRole("button", { name: /案件例/ });
      expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    }
  },
);

test.each([
  [3, 4],
  [5, 4],
] as const)("409 with mismatched versions %i/%i stays blocked", async (row, evidence) => {
  const m = transport();
  m.decide.mockImplementationOnce(async () => {
    m.state.revision = row;
    m.state.evidence = snapshot(evidence, [pack(2)]);
    return Response.json({ error: "revision_conflict", current_revision: 4 }, { status: 409 });
  });
  mount();
  fireEvent.click(await approval());
  await screen.findByText("再取得できませんでした");
  await waitFor(() =>
    expect(m.evidence.mock.calls.length).toBeGreaterThanOrEqual(row === 3 ? 3 : 5),
  );
  await screen.findByRole("alert");
  expect(screen.queryByText("最新の状態に更新しました")).toBeNull();
  expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
  expect(m.decide).toHaveBeenCalledTimes(1);
  m.state.revision = 5;
  m.state.evidence = snapshot(5, [pack(3)]);
  fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "再取得" }));
  const panel = await openEvidence();
  expect(panel.getByText("rev.5")).toBeTruthy();
  expect(panel.getByText("#7 · R3")).toBeTruthy();
  fireEvent.click(panel.getByRole("button", { name: "承認" }));
  await waitFor(() => {
    expect(m.decide.mock.calls.map(([body]) => body.revision)).toEqual([3, 5]);
  });
});

test("a successful decision with an older evidence snapshot stays held", async () => {
  const m = transport();
  m.decide.mockImplementationOnce(async () => {
    m.state.revision = 4;
    m.state.section = "completed";
    m.state.evidence = snapshot(3);
    return Response.json({ id, state: "completed", revision: 4 });
  });
  mount();
  fireEvent.click(await approval());
  await waitFor(() => expect(m.evidence.mock.calls.length).toBeGreaterThanOrEqual(5));
  const region = await screen.findByRole("region", { name: "完了・中止" });
  const blocked = await within(region).findByRole("alert");
  expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  m.state.evidence = snapshot(4);
  fireEvent.click(within(blocked).getByRole("button", { name: "再取得" }));
  const panel = await openEvidence();
  expect(panel.getByText("rev.4")).toBeTruthy();
  expect(panel.getByText("完了")).toBeTruthy();
  expect(panel.queryByRole("button", { name: "承認" })).toBeNull();
  expect(m.decide).toHaveBeenCalledTimes(1);
});

test.each([
  ["timestamp inversion", 3, "2026-01-02T00:00:00Z"],
  ["timestamp tie", 3, stamp],
  ["older round", 2, "2026-01-02T00:00:00Z"],
] as const)("keeps server order with %s", async (_label, oldRound, oldTime) => {
  const m = transport();
  const current: FactoryEvidenceResponse = {
    ...pack(3),
    head_sha: "b".repeat(40),
    verdict: "DESIGN_NG",
    summary_lines: ["現行", "二行目"],
    evidence_ref: null,
  };
  const older = {
    ...pack(oldRound),
    id: "old",
    updated_at: oldTime,
    summary_lines: ["先行"],
  };
  m.state.evidence = snapshot(3, [current, older]);
  const observed = await readCaseEvidence(id, new AbortController().signal);
  expect(observed.revision).toBe(3);
  expect(observed.evidences.map((e) => e.id)).toEqual([current.id, older.id]);
  mount();
  const panel = await openEvidence();
  for (const value of [
    "現行",
    "二行目",
    "T-01",
    "#7 · R3",
    current.head_sha,
    "DESIGN_NG · CI 緑",
    "rev.3",
  ])
    expect(panel.getByText(value)).toBeTruthy();
  expect(panel.queryByText("先行")).toBeNull();
  expect(panel.getAllByRole("listitem")).toHaveLength(2);
  expect(panel.queryByRole("link")).toBeNull();
  fireEvent.click(panel.getByRole("button", { name: "閉じる" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

test.each(["completed", "stopped"] as const)(
  "evidence-free %s case retains the legacy detail",
  async (section) => {
    const m = transport(3, section);
    m.state.evidence = snapshot(3, []);
    mount(3, section);
    await screen.findByText("案件例");
    await waitFor(() => expect(m.evidence).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "詳細" }));
    expect(screen.getByText(`案件 ${id} · 版 3`)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "承認" })).toBeNull();
    expect(m.decide).not.toHaveBeenCalled();
  },
);

test("an aborted old-scope response cannot replace the bound current evidence", async () => {
  const m = transport();
  const pending = deferred();
  m.evidence.mockReturnValueOnce(pending.promise);
  mount();
  await waitFor(() => expect(m.evidence).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "このPJ" }));
  await approval();
  await act(async () => {
    pending.resolve(Response.json(snapshot(4, [pack(9)])));
    await pending.promise;
  });
  const panel = await openEvidence();
  expect(panel.getByText("rev.3")).toBeTruthy();
  expect(panel.getByText("#7 · R1")).toBeTruthy();
  expect(panel.queryByText("要点9")).toBeNull();
});
