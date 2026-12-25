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
  await screen.findByText(
    "この日のタスクはありません。右上の「＋ 追加」またはチャットからAI整理で追加できます。",
  );
  expect(screen.getByRole("heading", { name: "今日のタスク" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "進行中・未着手（0）" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "完了（0）" })).toBeTruthy();
  expect(screen.getByText("承認待ち件数は未確認です")).toBeTruthy();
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
  expect(screen.getByRole("heading", { name: "今日のタスク" })).toBeTruthy();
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
