// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { label, shift, tasks as taskStore, tasks, today } from "./store";
import { TaskListScreen } from "./task-list-screen";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  tasks.select(today());
});
it("keeps the AI reorder action on a single line in the group header", () => {
  const css = readFileSync(resolve(import.meta.dirname, "style.css"), "utf-8");
  const start = css.indexOf(".t25-text-action");
  expect(start).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  const body = css.slice(open + 1, close);
  expect(body).toMatch(/white-space:\s*nowrap/);
  expect(body).toMatch(/flex-shrink:\s*0/);
});
it("keeps input and never infers an interrupted add from an empty list", async () => {
  const operations: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit) => {
      if (init.method === "POST") {
        operations.push(JSON.parse(String(init.body)).operation_id);
        throw new Error("断線");
      }
      if (path.endsWith("/projects")) return Response.json({ projects: [] });
      if (path.endsWith("/undated")) return Response.json({ tasks: [], has_any_tasks: false });
      return Response.json({ date: today(), list_version: 0, tasks: [] });
    }),
  );
  const root = createRootRoute();
  const tasks = createRoute({
    getParentRoute: () => root,
    path: "/tasks",
    component: TaskListScreen,
  });
  const notes = createRoute({
    getParentRoute: () => root,
    path: "/documents/unaffiliated",
    component: () => null,
  });
  const router = createRouter({
    routeTree: root.addChildren([tasks, notes]),
    history: createMemoryHistory({ initialEntries: ["/tasks"] }),
  });
  render(<RouterProvider router={router} />);
  await screen.findByText("この日のタスクはありません。");
  expect(screen.queryByRole("heading", { name: "今日のタスク" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "進行中・未着手（0）" })).toBeNull();
  expect(screen.getByRole("button", { name: /完了.*0件/ }).getAttribute("aria-expanded")).toBe(
    "false",
  );
  expect(screen.getByText("確認：未確認")).toBeTruthy();
  expect(operations).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "タスクを追加" }));
  const modal = within(screen.getByRole("dialog"));
  fireEvent.change(modal.getByLabelText("タイトル"), { target: { value: "A" } });
  fireEvent.click(modal.getByText("追加"));
  await modal.findByText(/追加できたか確認できません/);
  expect(operations).toHaveLength(1);
  expect(modal.getByDisplayValue("A")).toBeTruthy();
  const retry = modal.getByText("新しい操作で追加をやり直す") as HTMLButtonElement;
  await waitFor(() => expect(retry.disabled).toBe(false));
  fireEvent.click(retry);
  await modal.findByText(/追加できたか確認できません/);
  expect(operations).toHaveLength(2);
  expect(operations[0]).not.toBe(operations[1]);
  await waitFor(() => expect(taskStore.snapshot().saving).toBe(false));
});

function renderTaskRoute(entry: string) {
  const root = createRootRoute();
  const route = createRoute({
    getParentRoute: () => root,
    path: "/tasks",
    validateSearch: (search: Record<string, unknown>) => ({
      focusTask: typeof search.focusTask === "string" ? search.focusTask : undefined,
      taskDay: typeof search.taskDay === "string" ? search.taskDay : undefined,
    }),
    component: TaskListScreen,
  });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [entry] }),
  });
  render(<RouterProvider router={router} />);
}
function observeTaskRequests() {
  const writes: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit) => {
      if (init.method === "POST") {
        writes.push(String(init.body));
        throw new Error("simulated missing response");
      }
      if (path.endsWith("/projects")) return Response.json({ projects: [] });
      if (path.endsWith("/undated")) return Response.json({ tasks: [], has_any_tasks: false });
      return Response.json({ date: path.split("/").at(-1), list_version: 1, tasks: [] });
    }),
  );
  return writes;
}
function bar() {
  return within(screen.getByRole("navigation", { name: "表示日" }));
}
const undated = () => bar().getByRole("button", { name: "日付未指定" });

it("date bar and selection agree for ordinary dates, undated, and both arrows", async () => {
  const start = today();
  tasks.select(start);
  const writes = observeTaskRequests();
  renderTaskRoute("/tasks");
  await screen.findByRole("navigation", { name: "表示日" });
  expect(bar().getByRole("button", { name: "カレンダー：" + label(start) }).textContent).toBe(
    label(start),
  );
  expect(undated().getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(undated());
  await screen.findByText("日付未指定のタスクはありません");
  expect(bar().queryByRole("button", { name: "カレンダー：" + label(start) })).toBeNull();
  expect(bar().getByRole("button", { name: "カレンダー：日付未指定" }).textContent).toBe(
    "カレンダー",
  );
  expect(undated().getAttribute("aria-pressed")).toBe("true");
  expect(undated().classList.contains("t25-pill")).toBe(true);
  expect(tasks.snapshot().day).toBeNull();
  fireEvent.click(bar().getByRole("button", { name: "前日" }));
  const prior = shift(start, -1);
  await waitFor(() => expect(tasks.snapshot().day).toBe(prior));
  expect(bar().getByRole("button", { name: "カレンダー：" + label(prior) })).toBeTruthy();
  expect(undated().getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(undated());
  expect(tasks.snapshot().day).toBeNull();
  expect(undated().getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(bar().getByRole("button", { name: "翌日" }));
  const next = shift(start, 1);
  await waitFor(() => expect(tasks.snapshot().day).toBe(next));
  expect(bar().getByRole("button", { name: "カレンダー：" + label(next) })).toBeTruthy();
  expect(undated().getAttribute("aria-pressed")).toBe("false");
  expect(screen.queryByRole("heading", { name: "今日のタスク" })).toBeNull();
  fireEvent.click(bar().getByRole("button", { name: "今日" }));
  await waitFor(() => expect(tasks.snapshot().day).toBe(start));
  expect(bar().queryByRole("button", { name: "今日" })).toBeNull();
  expect(writes).toHaveLength(0);
});

it("direct undated landing and unsent add retain null day; explicit save sends null", async () => {
  tasks.select(today());
  const writes = observeTaskRequests();
  renderTaskRoute("/tasks?focusTask=missing&taskDay=undated");
  await screen.findByText("日付未指定のタスクはありません");
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "タスクを追加" }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  expect(tasks.snapshot().day).toBeNull();
  expect(undated().getAttribute("aria-pressed")).toBe("true");
  expect(bar().getByRole("button", { name: "カレンダー：日付未指定" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "タスクを追加" }));
  const modal = within(screen.getByRole("dialog"));
  expect(modal.getByRole("button", { name: "カレンダー：日付未指定" })).toBeTruthy();
  expect((modal.getByRole("button", { name: "日付を外す" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.change(modal.getByLabelText("タイトル"), { target: { value: "未指定のまま" } });
  expect(writes).toHaveLength(0);
  fireEvent.click(modal.getByRole("button", { name: "追加" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(JSON.parse(writes[0] ?? "").scheduled_date).toBeNull();
  await modal.findByText(/追加できたか確認できません/);
  await waitFor(() => expect(tasks.snapshot().saving).toBe(false));
  expect(writes).toHaveLength(1);
});

it("cycles using the revision-checked status route without opening an editor; completion is folded", async () => {
  const date = today();
  const row = {
    id: "t1",
    owner_type: "user",
    owner_member_id: null,
    title: "実装確認",
    description_md: null,
    project_id: null,
    scheduled_date: date,
    sort_order: 1,
    status: "todo",
    source_type: "manual",
    estimated_sec: null,
    started_at: null,
    ended_at: null,
    actual_sec: null,
    linked_conversation_id: null,
    linked_job_id: null,
    revision: 1,
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
  };
  const updates: unknown[] = [];
  tasks.select(date);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (p: string, init: RequestInit) => {
      if (p.endsWith("/projects")) return Response.json({ projects: [] });
      if (p.endsWith("/undated")) return Response.json({ tasks: [], has_any_tasks: true });
      if (p.endsWith("/document-links")) return Response.json({ task_id: row.id, documents: [] });
      if (p.endsWith("/tasks/t1") && init.method === "PATCH") {
        const fields = JSON.parse(String(init.body));
        updates.push(fields);
        row.status = fields.status;
        row.revision++;
        return Response.json({ task: { ...row }, list_version: row.revision });
      }
      return Response.json({ date, tasks: [{ ...row }], list_version: row.revision });
    }),
  );
  renderTaskRoute("/tasks");
  const button = (from: string, to: string) =>
    screen.findByRole("button", { name: "実装確認：" + from + " → " + to });
  fireEvent.click(await button("未着手", "実行中"));
  const working = await button("実行中", "完了");
  expect(working.querySelector("svg")).not.toBeNull();
  expect(working.closest("[data-state]")?.getAttribute("data-state")).toBe("in_progress");
  fireEvent.click(working);
  const done = await screen.findByRole("button", { name: /完了.*1件/ });
  expect(done.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: "実装確認：完了 → 未着手" })).toBeNull();
  fireEvent.click(done);
  fireEvent.click(await button("完了", "未着手"));
  await button("未着手", "実行中");
  expect(updates).toEqual([
    { status: "in_progress", expected_revision: 1 },
    { status: "done", expected_revision: 2 },
    { status: "todo", expected_revision: 3 },
  ]);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "実装確認を編集、未着手" }));
  expect(screen.getByRole("dialog", { name: "タスクを編集" })).toBeTruthy();
});

it("the sole FAB replaces quick-add and closing its blank sheet does not create a task", async () => {
  const date = shift(today(), 15);
  tasks.select(date);
  const writes = observeTaskRequests();
  renderTaskRoute("/tasks");
  await screen.findByText("この日のタスクはありません。");
  const quick = screen.getByRole("button", { name: "タスクを追加" });
  expect(screen.queryByText("+ タスクを追加…")).toBeNull();
  expect(quick.classList.contains("t33-fab")).toBe(true);
  expect(quick.getAttribute("aria-haspopup")).toBe("dialog");
  fireEvent.click(quick);
  const modal = within(screen.getByRole("dialog"));
  expect(modal.getByRole("button", { name: "カレンダー：" + label(date) })).toBeTruthy();
  expect((modal.getByLabelText("タイトル") as HTMLInputElement).value).toBe("");
  fireEvent.click(modal.getByRole("button", { name: "閉じる" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes).toEqual([]);
});
