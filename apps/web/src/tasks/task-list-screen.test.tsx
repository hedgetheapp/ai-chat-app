// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { today } from "./store";
import { TaskListScreen } from "./task-list-screen";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
  fireEvent.click(modal.getByText("新しい操作で追加をやり直す"));
  await modal.findByText(/追加できたか確認できません/);
  expect(operations).toHaveLength(2);
  expect(operations[0]).not.toBe(operations[1]);
});
