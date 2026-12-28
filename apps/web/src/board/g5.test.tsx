import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { UnsavedChangesProvider } from "../frame/unsaved-changes-context";
import { WindowHost } from "../windows/window-host";
import { WindowsProvider } from "../windows/windows-context";
import { BoardView, levelProgress } from "./board-view";
import { useOpenJobDetail } from "./open-job-detail";
import { BoardStore } from "./store";
import { parseBoard, parseDetail } from "./types";

const stubs = vi.hoisted(() => ({ read: vi.fn(), go: vi.fn(), engine: {}, entries: [] }));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  fetchJobDetail: stubs.read,
}));
vi.mock("./landing", () => ({ useGoToConversation: () => stubs.go }));
vi.mock("../frame", () => ({ useOutboxEngine: () => stubs.engine }));
vi.mock("../frame/outbox-context", () => ({
  useOutboxSnapshot: () => ({ entries: stubs.entries }),
}));
vi.mock("../documents/use-open-note", () => ({ useOpenNote: () => vi.fn() }));

const at = "2026-12-24T12:00:00.000Z";
const bucket = {
  cards: [],
  has_more: false,
  next_cursor: null as string | null,
  total_count: 0,
  omitted_count: 0,
};
function row(id: string, status: string, group: string) {
  return {
    card_type: "job",
    card_key: id,
    member_id: "a",
    group,
    status,
    title: id,
    status_label:
      (
        {
          waiting_approval: "承認待ち",
          manual_review: "要確認停止",
          unresumable: "再開不能",
          running: "実行中",
          completed: "完了",
        } as Record<string, string>
      )[status] ?? "状態不明",
    created_at: at,
    updated_at: at,
    related_notes: [],
    linked_tasks: [],
    started_at: at,
    elapsed_sec: 252,
    actual_sec: null,
    estimated_sec: null,
    ended_at: null,
    execution_session: {
      has_session: true,
      id: "internal-test-value",
      provider_session_id: "private-test-value",
    },
  };
}
function col(id: string) {
  const items = (status: string, group: string) => ({
    ...bucket,
    cards: [{ ...row(`${id}-${group}`, status, group), member_id: id }],
    total_count: 1,
  });
  return {
    member_id: id,
    name: id,
    role_title: "設計",
    is_history_column: false,
    is_active_assignment: true,
    is_archived: false,
    action_required_count: 1,
    effective_settings: { model: "sample" },
    growth: { rpg_exp: 0, rpg_level: 1 },
    groups: {
      awaiting_action: items("waiting_approval", "awaiting_action"),
      working: items("running", "working"),
      waiting: bucket,
      failed: bucket,
      completed: { ...items("completed", "completed"), window_days: 7, older_count: 1 },
    },
  };
}
function fixedStore(columns = [col("a"), col("b")]) {
  const data = parseBoard({
    project: { id: "p", name: "P", status: "active" },
    generated_at: at,
    action_required_total: columns.reduce((sum, column) => sum + column.action_required_count, 0),
    commander: { app_user_id: "u", display_name: "旧指揮官" },
    columns,
  });
  const store = new BoardStore("p");
  // BoardStore.position is shared per project across instances; reset the
  // selection so each fixture starts from the first column.
  store.position.id = null;
  store.position.index = 0;
  const state = { ...store.snapshot(), data, missingDirectory: false, received: Date.now() };
  store.snapshot = () => state;
  return store;
}
function viewport(initial: number) {
  let width = initial;
  vi.stubGlobal("innerWidth", initial);
  const media = new Map<string, Set<() => void>>();
  vi.stubGlobal("matchMedia", (query: string) => {
    const min = Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0);
    const listeners = media.get(query) ?? new Set<() => void>();
    media.set(query, listeners);
    return {
      media: query,
      get matches() {
        return width >= min;
      },
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    };
  });
  return (n: number) =>
    act(() => {
      width = n;
      vi.stubGlobal("innerWidth", n);
      window.dispatchEvent(new Event("resize"));
      for (const [q, listeners] of media) {
        const event = { matches: width >= Number(/min-width:\s*(\d+)px/.exec(q)?.[1] ?? 0) };
        for (const fn of listeners) (fn as (e: typeof event) => void)(event);
      }
    });
}
function Openers() {
  const open = useOpenJobDetail();
  return (
    <>
      {["one", "two"].map((id) => (
        <button type="button" key={id} onClick={(e) => open(id, id, e.currentTarget)}>
          {id}
        </button>
      ))}
    </>
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("U-27: both sides of 960px share one board, ordered sections and the same filtered cards", () => {
  const resize = viewport(959);
  renderActionBoard(fixedStore());
  const board = screen.getByTestId("s14-board");
  const scope = within(board);
  const filters = within(scope.getByRole("navigation", { name: "表示するメンバー" }));
  const completed = () => scope.getByRole("button", { name: "完了" });
  const assertBoard = (owners: string[]) => {
    expect(screen.getAllByTestId("s14-board")).toHaveLength(1);
    // All owners share a single vertical series; no per-owner duplicate lane.
    const sections = scope.getAllByRole("region");
    expect(sections.map((section) => section.getAttribute("aria-label"))).toEqual([
      "確認",
      "実行中",
      "完了",
    ]);
    for (const [title, group, tone] of [
      ["確認", "awaiting_action", "check"],
      ["実行中", "working", "work"],
      ["完了", "completed", "done"],
    ] as const) {
      const section = scope.getByRole("region", { name: title });
      expect(section.parentElement).toBe(board);
      const cards = within(section).getAllByRole("article");
      expect(cards.map((card) => card.dataset.card)).toEqual(owners.map((id) => `${id}-${group}`));
      expect(cards.map((card) => card.dataset.member)).toEqual(owners);
      for (const card of cards) expect(card).toHaveAttribute("data-tone", tone);
    }
  };

  expect(filters.getAllByRole("button")).toHaveLength(3);
  expect(filters.getByRole("button", { name: "全員" })).toHaveAttribute("aria-pressed", "true");
  expect(scope.queryByRole("complementary", { name: "メンバー状態" })).toBeNull();
  expect(completed()).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(completed());
  assertBoard(["a", "b"]);
  resize(960);
  assertBoard(["a", "b"]);
  fireEvent.click(filters.getByRole("button", { name: "b" }));
  expect(filters.getByRole("button", { name: "b" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(completed());
  assertBoard(["b"]);
  resize(959);
  assertBoard(["b"]);
  const member = scope.getByRole("complementary", { name: "メンバー状態" });
  expect(member).toHaveTextContent("役割：設計");
  expect(member).toHaveTextContent("モデル：sample");
  expect(member).toHaveTextContent("実行中");
  expect(member.querySelector("details, progress")).toBeNull();
  expect(levelProgress(null, 0)).toBeNull();
  expect(board.textContent).not.toMatch(/旧指揮官|完了履歴|直近7日|EXP/);
  expect(board.outerHTML).not.toMatch(/private-test-value|internal-test-value/);
  expect(stubs.read).not.toHaveBeenCalled();
});

it("S13 replaces only its drawer; safe fields, one exit, footer outside scroll, same detail on resize", async () => {
  const resize = viewport(960);
  stubs.read.mockImplementation(async (id: string) =>
    parseDetail({
      job: {
        id,
        job_type: "chat",
        status: id === "two" ? "running" : "completed",
        status_label: id === "two" ? "実行中" : "完了",
        project_id: "p",
        conversation_id: "visible-conv",
        message_id: "visible-msg",
        created_at: at,
        updated_at: at,
        timing: {},
        cancel_requested: false,
        usage: { input_tokens: 0 },
        accepted_settings: { effective_effort: "high" },
      },
      conversation: {
        id: "visible-conv",
        title: "会議",
        project_id: "p",
        scope_type: "project_stream",
      },
      execution_session: {
        id: "internal-test-value",
        provider_session_id: "private-test-value",
        actual_model: "approved-model",
      },
      related_tasks: [],
      related_notes: [],
      arrival_history: [],
      predecessor_job: { id: "old", status: "done" },
      successor_jobs: [{ id: "future", status: "running" }],
    }),
  );
  render(
    <UnsavedChangesProvider>
      <WindowsProvider>
        <Openers />
        <WindowHost />
      </WindowsProvider>
    </UnsavedChangesProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "one" }));
  const panel = await screen.findByTestId("window-panel-job:one");
  await within(panel).findByText("実使用モデル：approved-model");
  expect(panel.parentElement?.getAttribute("data-window-form")).toBe("drawer");
  expect(panel.className).toContain("--job-detail-width");
  const checkCompleted = (current: HTMLElement) => {
    expect(within(current).getAllByRole("button", { name: "閉じる" })).toHaveLength(1);
    expect(within(current).getByRole("button", { name: "閉じる" })).toHaveTextContent("×");
    expect(within(current).queryByRole("button", { name: "戻る" })).toBeNull();
    expect(current.textContent).not.toMatch(
      /前任ジョブ|後継ジョブ|遷移元へ戻る|フローティングで開く/,
    );
    // 必須3：公開済みの execution_session.id は表示する。provider 側 ID は出さない。
    expect(current.outerHTML).not.toMatch(/private-test-value/);
    expect(current).toHaveTextContent("AI実行セッションID：internal-test-value");
    expect(current).toHaveTextContent("実使用モデル：approved-model");
    expect(current).toHaveTextContent("推論レベル：未確認");
    expect(current).toHaveTextContent("入力 0 トークン");
    const scroll = within(current).getByTestId("s13-scroll");
    const actions = within(current).getByTestId("s13-actions");
    expect(scroll).not.toContainElement(actions);
    expect(actions.tagName).toBe("FOOTER");
    expect(within(actions).getByRole("button", { name: "元の会話を開く" })).toBeEnabled();
    expect(within(actions).queryByRole("button", { name: "手動停止" })).toBeNull();
  };
  checkCompleted(panel);
  resize(959);
  const sheet = screen.getByTestId("window-panel-job:one");
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(sheet.parentElement).toHaveAttribute("data-window-form", "sheet");
  checkCompleted(sheet);
  expect(stubs.read.mock.calls.map(([id]) => id)).toEqual(["one"]);
  fireEvent.click(screen.getByRole("button", { name: "two" }));
  const second = await screen.findByTestId("window-panel-job:two");
  expect(screen.queryByTestId("window-panel-job:one")).toBeNull();
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  const active = within(await within(second).findByTestId("s13-actions"));
  expect(active.getByRole("button", { name: "手動停止" })).toBeEnabled();
  fireEvent.click(await within(second).findByRole("button", { name: "元の会話を開く" }));
  expect(stubs.go).toHaveBeenCalledWith(
    expect.objectContaining({
      jobId: "two",
      conversationId: "visible-conv",
      messageId: "visible-msg",
    }),
  );
});

function actionStore(
  cards: ReturnType<typeof row>[],
  overrides: {
    omitted_count?: number;
    total_count?: number;
    has_more?: boolean;
    next_cursor?: string | null;
  } = {},
) {
  const a = col("a");
  a.action_required_count = overrides.total_count ?? cards.length;
  a.groups.awaiting_action = {
    ...a.groups.awaiting_action,
    cards,
    total_count: cards.length,
    ...overrides,
  };
  return fixedStore([a]);
}

function renderActionBoard(store: BoardStore) {
  return render(
    <UnsavedChangesProvider>
      <WindowsProvider>
        <BoardView store={store} visible />
        <WindowHost />
      </WindowsProvider>
    </UnsavedChangesProvider>,
  );
}

const unknownBreakdown =
  /(?:省略|未表示|未取得|残り)[^。]{0,45}(?:状態|内訳|種別)[^。]{0,20}(?:不明|未確認|未確定|わかりません|分かりません)/;
const checkLane = () => within(screen.getByRole("region", { name: "確認" }));
const actionCard = (id: string) => within(checkLane().getByTestId(`board-card-${id}`));

// The lane is deliberately shared. "会話で確認" is navigation, not an approval.
// Follow the actual card into S13 to inspect the approval boundary on its job.
function mockActionDetails(cards: ReturnType<typeof row>[]) {
  stubs.read.mockImplementation(async (id: string) => {
    const card = cards.find((c) => c.card_key === id);
    if (!card) throw Error(`unexpected detail: ${id}`);
    return parseDetail({
      job: {
        id,
        status: card.status,
        status_label: card.status_label,
        job_type: "chat",
        project_id: "p",
        conversation_id: "visible-conv",
        created_at: at,
        updated_at: at,
        timing: {},
        cancel_requested: false,
      },
      related_tasks: [],
      related_notes: [],
      arrival_history: [],
      successor_jobs: [],
    });
  });
}

async function fromCard(id: string) {
  fireEvent.click(actionCard(id).getByRole("button", { name: "詳細" }));
  const panel = await screen.findByTestId(`window-panel-job:${id}`);
  await within(panel).findByTestId("s13-actions");
  return within(panel);
}

it("R1: one check lane distinguishes approval from manual review at either width", async () => {
  const resize = viewport(959);
  const cards = [
    row("approval-one", "waiting_approval", "awaiting_action"),
    row("review-one", "manual_review", "awaiting_action"),
  ];
  mockActionDetails(cards);
  renderActionBoard(actionStore(cards));
  for (const width of [959, 960]) {
    resize(width);
    expect(checkLane().getAllByRole("article")).toHaveLength(2);
    expect(screen.getByTestId("s14-board")).not.toHaveTextContent(/承認\s*2\s*件/);
    expect(actionCard("approval-one").getByText("確認")).toBeVisible();
    expect(actionCard("approval-one").queryByText("要確認停止")).toBeNull();
    expect(actionCard("review-one").getByText("要確認停止")).toBeVisible();
    expect(screen.getByRole("region", { name: "確認" })).not.toHaveTextContent(unknownBreakdown);
    if (width === 959) expect(stubs.read).not.toHaveBeenCalled();

    const approval = await fromCard("approval-one");
    expect(approval.getByRole("region", { name: "確認してほしい内容" })).toBeVisible();
    expect(approval.getByRole("button", { name: /承認する/ })).toBeVisible();
    expect(approval.queryByRole("button", { name: "会話で外部の結果を確認" })).toBeNull();
    fireEvent.click(approval.getByRole("button", { name: "閉じる" }));
    const other = await fromCard("review-one");
    expect(other.queryByRole("region", { name: "確認してほしい内容" })).toBeNull();
    expect(other.queryByRole("button", { name: /承認する/ })).toBeNull();
    expect(other.getByRole("button", { name: "会話で外部の結果を確認" })).toBeVisible();
    fireEvent.click(other.getByRole("button", { name: "閉じる" }));
  }
});

it("R1: unresumable and unknown jobs stay visible without entering an approval flow", async () => {
  viewport(959);
  const cards = [
    row("unresumable-one", "unresumable", "awaiting_action"),
    row("unknown-one", "future_status", "awaiting_action"),
  ];
  mockActionDetails(cards);
  renderActionBoard(actionStore(cards));
  expect(checkLane().getAllByRole("article")).toHaveLength(2);
  expect(screen.getByTestId("s14-board")).not.toHaveTextContent(/承認\s*[1-9]/);
  for (const card of cards) {
    expect(actionCard(card.card_key).getByText(card.status_label)).toBeVisible();
    const detail = await fromCard(card.card_key);
    expect(detail.queryByRole("region", { name: "確認してほしい内容" })).toBeNull();
    expect(detail.queryByRole("button", { name: /承認する/ })).toBeNull();
    expect(detail.getByRole("button", { name: "元の会話を開く" })).toBeEnabled();
    if (card.status === "unresumable")
      expect(detail.getByText(/新規セッションでの再実行/)).toBeVisible();
    fireEvent.click(detail.getByRole("button", { name: "閉じる" }));
  }
});

it.each([
  ["omitted_count only", { omitted_count: 1, has_more: false, next_cursor: null }],
  ["has_more only", { omitted_count: 0, has_more: true, next_cursor: "test-cursor" }],
] as const)("R1: %s leaves the status of unshown cards explicitly unknown", (_name, paging) => {
  viewport(959);
  const card = row("shown-approval", "waiting_approval", "awaiting_action");
  // Keep totals equal to the loaded page: neither case can pass by inferring
  // omission from a different count or from the other signal.
  renderActionBoard(actionStore([card], { ...paging, total_count: 1 }));
  const check = screen.getByRole("region", { name: "確認" });
  expect(within(check).getAllByRole("article")).toHaveLength(1);
  expect(actionCard("shown-approval").getByText("確認")).toBeVisible();
  // A plain group-level "続きを取得" button is not a status breakdown. One common
  // message is sufficient: the omitted rows could be approvals OR other checks.
  expect(check).toHaveTextContent(unknownBreakdown);
  expect(screen.getByTestId("s14-board")).not.toHaveTextContent(/承認\s*2\s*件/);
});

it("R1: pagination failure keeps the cards, communicates retention and offers exactly one group retry", () => {
  viewport(959);
  const card = row("shown-approval", "waiting_approval", "awaiting_action");
  const store = actionStore([card], {
    omitted_count: 1,
    has_more: true,
    total_count: 2,
    next_cursor: "test-cursor",
  });
  const original = store.pageState.bind(store);
  vi.spyOn(store, "pageState").mockImplementation((id, key) =>
    id === "a" && key === "awaiting_action" ? "failed" : original(id, key),
  );
  const more = vi.spyOn(store, "more").mockResolvedValue(undefined);
  renderActionBoard(store);
  const lane = checkLane();
  expect(lane.getAllByRole("article")).toHaveLength(1);
  expect(actionCard("shown-approval").getByText("確認")).toBeVisible();
  expect(actionCard("shown-approval").queryByRole("button", { name: /続きを/ })).toBeNull();
  const retry = lane.getAllByRole("button", { name: /続きを再取得/ });
  expect(retry).toHaveLength(1);
  fireEvent.click(lane.getByRole("button", { name: /続きを再取得/ }));
  expect(more).toHaveBeenCalledExactlyOnceWith("a", "awaiting_action");
  const alerts = lane.getAllByRole("alert");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toHaveTextContent(/取得できません|失敗/);
  expect(alerts[0]).toHaveTextContent(/(?:前回|表示済み|表示中|取得済み).*(?:保持|維持|表示して)/);
});

function renderReasons(reasonFor: (id: string) => string | null) {
  viewport(960);
  stubs.read.mockImplementation(async (id: string) =>
    parseDetail({
      job: {
        id,
        job_type: "chat",
        status: "completed",
        status_label: "完了",
        project_id: "p",
        conversation_id: "visible-conv",
        message_id: "visible-msg",
        created_at: at,
        updated_at: at,
        timing: {},
        cancel_requested: false,
      },
      conversation: {
        id: "visible-conv",
        title: "会議",
        project_id: "p",
        scope_type: "project_stream",
      },
      execution_session: {
        session_state_label: "継続不可",
        session_state_reason: reasonFor(id),
      },
      related_tasks: [],
      related_notes: [],
      arrival_history: [],
      successor_jobs: [],
    }),
  );
  render(
    <UnsavedChangesProvider>
      <WindowsProvider>
        <Openers />
        <WindowHost />
      </WindowsProvider>
    </UnsavedChangesProvider>,
  );
}

async function openReason(id: "one" | "two") {
  fireEvent.click(screen.getByRole("button", { name: id }));
  const panel = await screen.findByTestId(`window-panel-job:${id}`);
  await within(panel).findByText("セッション状態：継続不可");
  return panel;
}

it("R2: an approved reason is a public label separate from the state label", async () => {
  renderReasons(() => "lease_expired");
  const panel = await openReason("one");
  const reason = within(panel).getByText("セッション状態の理由：実行の貸出期限が切れました");
  expect(reason).toBeVisible();
  expect(reason.previousElementSibling).toHaveTextContent("セッション状態：継続不可");
  expect(panel.textContent).not.toContain("lease_expired");
});

it("R2: null removes the reason row, including after replacing a detail with a previously known reason", async () => {
  renderReasons((id) => (id === "one" ? "lease_expired" : null));
  const prior = await openReason("one");
  expect(within(prior).getByText(/^セッション状態の理由：/)).toBeVisible();
  const next = await openReason("two");
  expect(within(next).queryByText(/^セッション状態の理由：/)).toBeNull();
  expect(screen.queryByText(/^セッション状態の理由：/)).toBeNull();
});

it("R2: an unknown reason never reaches any rendered DOM text or attribute", async () => {
  const marker = "provider-internal-detail-xyz";
  renderReasons(() => marker);
  const panel = await openReason("one");
  expect(within(panel).getByText("セッション状態の理由：理由未確認")).toBeVisible();
  expect(document.documentElement.outerHTML).not.toContain(marker);
});
