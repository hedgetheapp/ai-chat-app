// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as api from "./api";
import { tasks, today } from "./store";
import { TaskEditDialog } from "./task-edit-dialog";
import type { Snapshot, Task } from "./types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const day = today();
const initial: Task = {
  id: "task-a",
  owner_type: "user",
  owner_member_id: null,
  title: "作業A",
  description_md: "",
  project_id: null,
  scheduled_date: day,
  sort_order: 0,
  status: "todo",
  source_type: "manual",
  estimated_sec: null,
  started_at: null,
  ended_at: null,
  actual_sec: null,
  linked_conversation_id: null,
  linked_job_id: null,
  revision: 1,
  created_at: day + "T00:00:00Z",
  updated_at: day + "T00:00:00Z",
};
function snapshot(row: Task, version: number): Snapshot {
  return { day: row.scheduled_date, version, rows: [row], any: true, undated: 0 };
}
function show() {
  // The form still takes the existing save lock; isolate only the store's
  // external refresh/floor side effects while inspecting component actions.
  const finish = vi.fn();
  vi.spyOn(tasks, "begin").mockReturnValue(finish);
  vi.spyOn(tasks, "floor").mockImplementation(() => {});
  render(<TaskEditDialog row={initial} source={snapshot(initial, 1)} projects={[]} busy={false} />);
  return finish;
}
const selectStatus = () =>
  screen.getByRole("combobox", { name: "ステータス" }) as HTMLSelectElement;
const save = () => fireEvent.click(screen.getByRole("button", { name: "保存" }));
const acceptLatest = () =>
  fireEvent.click(screen.getByRole("button", { name: "最新の内容を確認し、入力を維持" }));

it("sends a revert against the partially saved status and revision, not the initial row", async () => {
  const changed: Task = { ...initial, status: "done", revision: 2 };
  const reverted: Task = { ...changed, status: "todo", revision: 3 };
  const patch = vi
    .spyOn(api, "patch")
    .mockResolvedValueOnce({ task: changed, list_version: 2 })
    .mockResolvedValueOnce({ task: reverted, list_version: 3 });
  const move = vi
    .spyOn(api, "move")
    .mockRejectedValueOnce(
      new api.Refusal(409, "move-conflict", {
        task: changed,
        from_list_version: 2,
        to_list_version: null,
      }),
    )
    .mockResolvedValueOnce({
      task: { ...reverted, scheduled_date: null, revision: 4 },
      from_list_version: 4,
      to_list_version: null,
    });
  vi.spyOn(api, "read").mockResolvedValue(snapshot(changed, 2));
  const finish = show();
  fireEvent.change(selectStatus(), { target: { value: "done" } });
  fireEvent.click(screen.getByRole("button", { name: "日付を外す" }));
  expect(patch).not.toHaveBeenCalled();
  save();
  await screen.findByText("日付以外の変更は保存済みです");
  await screen.findByText(/最新の内容：.*ステータス：完了/);
  expect(patch).toHaveBeenNthCalledWith(1, initial, { status: "done" });
  expect(move).toHaveBeenNthCalledWith(1, changed, null, 2, null);
  expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
  acceptLatest();
  expect(selectStatus().value).toBe("done");
  fireEvent.change(selectStatus(), { target: { value: "todo" } });
  expect(patch).toHaveBeenCalledTimes(1);
  save();
  await waitFor(() => expect(move).toHaveBeenCalledTimes(2));
  expect(patch).toHaveBeenNthCalledWith(2, changed, { status: "todo" });
  expect(move).toHaveBeenNthCalledWith(2, reverted, null, 3, null);
  await waitFor(() =>
    expect(finish).toHaveBeenLastCalledWith(
      expect.objectContaining({ locked: null, destination: { day: null } }),
    ),
  );
});

it.each([false, true])(
  "conflict refresh preserves status unless explicitly edited (edit=%s)",
  async (edit) => {
    const latest: Task = { ...initial, status: "in_progress", revision: 2 };
    const reply: Task = {
      ...latest,
      title: "変更したタイトル",
      status: edit ? "done" : latest.status,
      revision: 3,
    };
    const patch = vi
      .spyOn(api, "patch")
      .mockRejectedValueOnce(new api.Refusal(409, "revision-conflict", latest))
      .mockResolvedValueOnce({ task: reply, list_version: 3 });
    vi.spyOn(api, "read").mockResolvedValue(snapshot(latest, 2));
    const move = vi.spyOn(api, "move").mockRejectedValue(new Error("unexpected move"));
    const finish = show();
    expect(selectStatus().value).toBe("todo");
    fireEvent.change(screen.getByRole("textbox", { name: "タイトル" }), {
      target: { value: "変更したタイトル" },
    });
    save();
    await screen.findByText(/最新の内容：.*ステータス：実行中/);
    expect(patch).toHaveBeenNthCalledWith(1, initial, { title: "変更したタイトル" });
    const blocked = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    fireEvent.click(blocked);
    expect(patch).toHaveBeenCalledTimes(1);
    acceptLatest();
    expect(selectStatus().value).toBe("in_progress");
    expect(screen.getByDisplayValue("変更したタイトル")).toBeTruthy();
    if (edit) fireEvent.change(selectStatus(), { target: { value: "done" } });
    expect(patch).toHaveBeenCalledTimes(1);
    save();
    await waitFor(() =>
      expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({ locked: null })),
    );
    const fields = edit
      ? { title: "変更したタイトル", status: "done" }
      : { title: "変更したタイトル" };
    expect(patch).toHaveBeenNthCalledWith(2, latest, fields);
    expect(move).not.toHaveBeenCalled();
  },
);

it("holds an explicit selection while displaying a competing latest status", async () => {
  const latest: Task = { ...initial, status: "deferred", revision: 2 };
  const patch = vi
    .spyOn(api, "patch")
    .mockRejectedValueOnce(new api.Refusal(409, "revision-conflict", latest))
    .mockResolvedValueOnce({ task: { ...latest, status: "done", revision: 3 }, list_version: 3 });
  vi.spyOn(api, "read").mockResolvedValue(snapshot(latest, 2));
  show();
  fireEvent.change(selectStatus(), { target: { value: "done" } });
  save();
  await screen.findByText(/最新の内容：.*ステータス：延期/);
  expect(selectStatus().value).toBe("done");
  acceptLatest();
  expect(selectStatus().value).toBe("done");
  save();
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
  expect(patch).toHaveBeenNthCalledWith(2, latest, { status: "done" });
});
