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
const bucket = { cards: [], has_more: false, next_cursor: null, total_count: 0, omitted_count: 0 };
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
function fixedStore() {
  const data = parseBoard({
    project: { id: "p", name: "P", status: "active" },
    generated_at: at,
    action_required_total: 2,
    commander: { app_user_id: "u", display_name: "旧指揮官" },
    columns: [col("a"), col("b")],
  });
  const store = new BoardStore("p");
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
