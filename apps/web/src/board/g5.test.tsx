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
vi.mock("../documents/document-detail-screen", () => ({ useOpenNote: () => vi.fn() }));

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
    status_label: status,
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
    cards: [row(group, status, group)],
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

it("959px shows one member; chips switch in one action; at 960px all columns return", () => {
  const resize = viewport(959);
  const store = fixedStore();
  const { container } = render(
    <UnsavedChangesProvider>
      <WindowsProvider>
        <BoardView store={store} visible />
      </WindowsProvider>
    </UnsavedChangesProvider>,
  );
  const chips = screen.getByRole("navigation", { name: "表示するメンバー" });
  const buttons = within(chips).getAllByRole("button");
  expect(buttons).toHaveLength(2);
  expect(buttons[0]?.textContent).toMatch(/承認1件.*実行中/);
  if (!buttons[1]) throw Error("chip");
  fireEvent.click(buttons[1]);
  expect(container.querySelector("[data-member-column]")?.getAttribute("data-member-column")).toBe(
    "b",
  );
  const colEl = container.querySelector("[data-member-column]");
  expect(
    Array.from(colEl?.querySelectorAll("[data-group]") ?? []).map((e) =>
      e.getAttribute("data-group"),
    ),
  ).toEqual(["awaiting_action", "working", "completed"]);
  expect(colEl?.querySelector('[data-card="awaiting_action"]')?.getAttribute("data-tone")).toBe(
    "awaiting",
  );
  expect(colEl?.querySelector('[data-card="working"]')?.getAttribute("data-tone")).toBe("working");
  const h = container.querySelector("header");
  expect(h?.textContent).toContain("設計");
  expect(h?.querySelector("details")?.hasAttribute("open")).toBe(false);
  expect(h?.querySelector("progress")?.style.height).toBe("var(--board-exp-gauge-height)");
  expect(levelProgress(null, 0)).toBeNull();
  expect(container.textContent).not.toContain("旧指揮官");
  expect(container.textContent).not.toContain("private-test-value");
  expect(stubs.read).not.toHaveBeenCalled();
  expect(screen.getByTestId("history-top")).toBeInTheDocument();
  resize(960);
  expect(screen.queryByRole("navigation", { name: "表示するメンバー" })).toBeNull();
  expect(container.querySelectorAll("[data-member-column]")).toHaveLength(2);
});

it("S13 replaces only its drawer; safe fields, one exit, footer outside scroll, same detail on resize", async () => {
  const resize = viewport(960);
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
  expect(within(panel).getByRole("button", { name: "閉じる" }).textContent).toBe("×");
  expect(panel.textContent).not.toMatch(
    /前任ジョブ|後継ジョブ|遷移元へ戻る|フローティングで開く|private-test-value|internal-test-value/,
  );
  expect(panel.textContent).toContain("推論レベル：未確認");
  expect(panel.textContent).toContain("入力 0 トークン");
  expect(screen.getByTestId("s13-scroll")).not.toContainElement(screen.getByTestId("s13-actions"));
  expect(
    within(screen.getByTestId("s13-actions")).getByRole("button", { name: "手動停止" }),
  ).toBeDisabled();
  resize(959);
  expect(panel.parentElement?.getAttribute("data-window-form")).toBe("sheet");
  expect(within(panel).queryByRole("button", { name: "戻る" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "two" }));
  const second = await screen.findByTestId("window-panel-job:two");
  expect(screen.queryByTestId("window-panel-job:one")).toBeNull();
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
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
  a.action_required_count = cards.length + (overrides.omitted_count ?? 0);
  a.groups.awaiting_action = {
    ...a.groups.awaiting_action,
    cards,
    total_count: cards.length,
    ...overrides,
  };
  return fixedStore([a, col("b")]);
}

function renderActionBoard(store: BoardStore) {
  return render(
    <UnsavedChangesProvider>
      <WindowsProvider>
        <BoardView store={store} visible />
      </WindowsProvider>
    </UnsavedChangesProvider>,
  );
}

function memberA() {
  return screen.getByRole("region", { name: "a" });
}

function sectionsA() {
  const scope = within(memberA());
  return {
    approval: within(scope.getByRole("region", { name: "あなたの承認待ち" })),
    other: within(scope.getByRole("region", { name: "その他の要対応（承認以外）" })),
  };
}

function chipA() {
  const [chip] = within(screen.getByRole("navigation", { name: "表示するメンバー" })).getAllByRole(
    "button",
  );
  if (!chip) throw Error("member chip");
  return chip;
}

it("R1: approval and manual review are separate within the same group in narrow and wide views", () => {
  const resize = viewport(959);
  renderActionBoard(
    actionStore([
      row("approval-one", "waiting_approval", "awaiting_action"),
      row("review-one", "manual_review", "awaiting_action"),
    ]),
  );
  const check = () => {
    const { approval, other } = sectionsA();
    expect(approval.getByTestId("board-card-approval-one")).toBeVisible();
    expect(approval.queryByTestId("board-card-review-one")).toBeNull();
    expect(other.getByTestId("board-card-review-one")).toBeVisible();
    expect(other.queryByTestId("board-card-approval-one")).toBeNull();
    expect(approval.getByRole("heading", { name: /あなたの承認待ち.*表示 1 件/ })).toBeVisible();
    expect(other.getByRole("heading", { name: /その他の要対応.*表示 1 件/ })).toBeVisible();
    expect(approval.queryByText(/省略分は状態未確認/)).toBeNull();
  };
  check();
  expect(chipA()).toHaveTextContent("承認1件");
  expect(chipA()).not.toHaveTextContent("承認2件");
  resize(960);
  check();
  expect(memberA().querySelectorAll("[data-group]").length).toBe(3);
  expect(stubs.read).not.toHaveBeenCalled();
});

it("R1: unresumable (and an unrecognized status) cannot enter approval, even with zero approvals", () => {
  viewport(959);
  const first = renderActionBoard(
    actionStore([row("unresumable-one", "unresumable", "awaiting_action")]),
  );
  let { approval, other } = sectionsA();
  expect(approval.queryByTestId("board-card-unresumable-one")).toBeNull();
  expect(approval.getByRole("heading", { name: /表示 0 件/ })).toBeVisible();
  expect(other.getByTestId("board-card-unresumable-one")).toBeVisible();
  expect(chipA()).toHaveTextContent("要対応1件");
  expect(chipA()).not.toHaveTextContent(/承認\d/);
  first.unmount();
  renderActionBoard(actionStore([row("unknown-one", "future_status", "awaiting_action")]));
  ({ approval, other } = sectionsA());
  expect(approval.queryByTestId("board-card-unknown-one")).toBeNull();
  expect(other.getByTestId("board-card-unknown-one")).toBeVisible();
});

it("R1: omitted_count alone and has_more both make the group-wide omissions unknown by status", () => {
  viewport(959);
  const card = row("shown-approval", "waiting_approval", "awaiting_action");
  const check = () => {
    const { approval, other } = sectionsA();
    expect(
      approval.getByRole("heading", { name: /表示 1 件（省略分は状態未確認）/ }),
    ).toBeVisible();
    expect(other.getByRole("heading", { name: /表示 0 件（省略分は状態未確認）/ })).toBeVisible();
    expect(chipA()).toHaveTextContent("承認1件以上");
    const group = memberA().querySelector('[data-group="awaiting_action"]');
    if (!(group instanceof HTMLElement)) throw Error("group");
    expect(approval.queryByRole("button", { name: /続きを.*取得/ })).toBeNull();
    expect(other.queryByRole("button", { name: /続きを.*取得/ })).toBeNull();
  };
  // A1: the raw omission signal by itself must be enough, even if no cursor remains.
  const first = renderActionBoard(actionStore([card], { omitted_count: 1, has_more: false }));
  check();
  first.unmount();
  const paged = actionStore([card], {
    omitted_count: 1,
    has_more: true,
    total_count: 2,
    next_cursor: "test-cursor",
  });
  const originalPhase = paged.pageState.bind(paged);
  vi.spyOn(paged, "pageState").mockImplementation((id, key) =>
    id === "a" && key === "awaiting_action" ? "failed" : originalPhase(id, key),
  );
  renderActionBoard(paged);
  check();
  const group = memberA().querySelector('[data-group="awaiting_action"]');
  if (!(group instanceof HTMLElement)) throw Error("group");
  const scope = within(group);
  expect(scope.getAllByRole("button", { name: "続きを再取得" })).toHaveLength(1);
  expect(
    scope
      .getAllByRole("alert")
      .filter((alert) => alert.textContent?.includes("前回の表示を保持しています")),
  ).toHaveLength(1);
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
