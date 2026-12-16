import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import { directionAt } from "./sortable-list";
import {
  canSort,
  empty,
  label,
  midnightDelay,
  needsZone,
  observed,
  ordered,
  position,
  shift,
  TaskStore,
  today,
} from "./store";
import { conflict, diff, saveExisting } from "./task-edit-dialog";
import type { Fields, Snapshot, Task } from "./types";

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Expected test input to exist");
  return value;
}
const day = "2026-12-16";
const fields: Fields = { title: "整理", project_id: null, description_md: "", estimated_sec: null };
const row: Task = {
  ...fields,
  id: "a",
  scheduled_date: day,
  owner_type: "user",
  owner_member_id: null,
  status: "todo",
  source_type: "user_manual",
  revision: 1,
  sort_order: 1,
  started_at: null,
  ended_at: null,
  actual_sec: null,
  linked_conversation_id: null,
  linked_job_id: null,
  created_at: "t",
  updated_at: "t",
};
const rows = [row, { ...row, id: "b" }, { ...row, id: "c" }];
const snap: Snapshot = { day, version: 3, rows, any: true, undated: 0 };
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe("T-25 日付と一覧", () => {
  it("Tokyo midnight never follows the local time zone", () => {
    const last = new Date("2026-12-16T14:59:59.999Z");
    expect(today(last)).toBe(day);
    expect(midnightDelay(last)).toBe(1);
    expect(today(new Date(+last + 1))).toBe(shift(day, 1));
    expect(label("2026-12-08")).toBe("2026年12月8日（火）");
    expect(shift("2024-03-01", -1)).toBe("2024-02-29");
    expect(needsZone("Asia/Tokyo")).toBe(false);
    expect(needsZone("Asia/Seoul")).toBe(true);
  });
  it("uses the owner's global signal, not an empty single date", () => {
    expect(empty({ ...snap, rows: [] })).toBe("この日のタスクはありません");
    expect(empty({ ...snap, rows: [], any: false })).toBe("タスクはまだありません");
    expect(empty({ ...snap, rows: [], undated: 1 })).toBe("日付未指定のタスクがあります");
    expect(empty({ ...snap, rows: [], day: null })).toBe("日付未指定のタスクはありません");
  });
  it("rejects invalid owner, date and ambiguous rejection", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ date: day, list_version: 0, tasks: [{ ...row, owner_type: "ai_member" }] }),
      )
      .mockResolvedValueOnce(Response.json({ date: day, list_version: 0, tasks: [] }))
      .mockResolvedValueOnce(Response.json({ error: "maybe" }, { status: 502 }));
    vi.stubGlobal("fetch", fetch);
    await expect(api.dated(day)).rejects.toThrow();
    await expect(api.dated(shift(day, 1))).rejects.toThrow();
    await expect(api.patch(row, { title: "x" })).rejects.not.toBeInstanceOf(api.Refusal);
  });
  it("drops an earlier date even if the transport ignores abort", async () => {
    let resolve: (s: Snapshot) => void = () => {
      throw new Error("Promise executor not initialized");
    };
    const slow = new Promise<Snapshot>((r) => {
      resolve = r;
    });
    const store = new TaskStore(async (d) =>
      d === day ? slow : { ...snap, day: d, version: 0, rows: [] },
    );
    store.select(day);
    const old = store.refresh();
    store.select(shift(day, 1));
    await store.refresh();
    resolve(snap);
    await old;
    expect(store.snapshot().data?.rows).toEqual([]);
    expect(store.snapshot().data?.version).toBe(0);
  });
  it("won't publish an in-flight pre-write read or a regressing post-write version", async () => {
    let resolve: (s: Snapshot) => void = () => {
      throw new Error("Promise executor not initialized");
    };
    const slow = new Promise<Snapshot>((r) => {
      resolve = r;
    });
    const getter = vi
      .fn()
      .mockResolvedValueOnce(snap)
      .mockReturnValueOnce(slow)
      .mockResolvedValueOnce({ ...snap, version: 2 })
      .mockResolvedValueOnce({ ...snap, version: 4 });
    const store = new TaskStore(getter);
    store.select(day);
    await store.refresh();
    const stale = store.refresh();
    const finish = required(store.begin());
    store.floor(day, 4);
    finish({ syncing: true });
    resolve({ ...snap, version: 99 });
    await stale;
    await Promise.resolve();
    expect(store.snapshot().data).toBe(snap);
    expect(store.snapshot().failed).toBe(true);
    await store.refresh();
    expect(store.snapshot().data?.version).toBe(4);
  });
  it("holds arrivals during edit then refreshes; disabled while locked/loading/saving/undated", async () => {
    let current = snap;
    const s = new TaskStore(async () => current);
    s.select(day);
    const first = s.refresh();
    expect(canSort(s.snapshot())).toBe(false);
    await first;
    expect(canSort(s.snapshot())).toBe(true);
    s.lock("edit");
    current = { ...snap, version: 4 };
    await s.refresh();
    expect(s.snapshot().fresh).toBe(true);
    expect(s.snapshot().data).toBe(snap);
    expect(canSort(s.snapshot())).toBe(false);
    s.unlock();
    await s.refresh();
    expect(s.snapshot().data).toBe(current);
    expect(canSort({ ...s.snapshot(), day: null })).toBe(false);
    expect(canSort({ ...s.snapshot(), saving: true })).toBe(false);
    expect(canSort({ ...s.snapshot(), data: { ...snap, rows: [row] } })).toBe(false);
  });
  it("uses adjacent ids with null ends and no-op", () => {
    const top = required(position(rows, "c", 0)),
      end = required(position(rows, "a", 2));
    expect(top.position).toEqual({ before_task_id: null, after_task_id: "a" });
    expect(end.position).toEqual({ before_task_id: "c", after_task_id: null });
    expect(ordered(rows, top)?.map((r) => r.id)).toEqual(["c", "a", "b"]);
    expect(position(rows, "a", 0)).toBeNull();
    expect(
      ordered(rows, { id: "a", position: { before_task_id: null, after_task_id: "c" } }),
    ).toBeNull();
    expect(directionAt(0, 3, -1)).toBe(1);
    expect(directionAt(2, 3, 1)).toBe(-1);
    expect(directionAt(1, 3, 1)).toBe(1);
  });
  it("409 discards optimism; no-op never posts", async () => {
    const send = vi
      .spyOn(api, "reorder")
      .mockRejectedValue(new api.Refusal(409, "stale_state", {}));
    const store = new TaskStore(async () => snap);
    store.select(day);
    await store.refresh();
    await store.sort({ id: "a", position: { before_task_id: null, after_task_id: "b" } });
    expect(send).not.toHaveBeenCalled();
    const save = store.sort(required(position(rows, "a", 2)));
    expect(store.snapshot().optimistic?.at(-1)?.id).toBe("a");
    await save;
    expect(store.snapshot().optimistic).toBeNull();
    expect(store.snapshot().message).toContain("最新の一覧で位置");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("requires a new revision, exactly one version and full intended order", () => {
    const intent = {
      kind: "sort" as const,
      id: "a",
      version: 3,
      revision: 1,
      order: ["b", "c", "a"],
    };
    const changed = { ...snap, version: 4, rows: [...rows.slice(1), { ...row, revision: 2 }] };
    expect(observed(changed, intent)).toBe(true);
    expect(observed({ ...changed, version: 5 }, intent)).toBe(false);
    expect(observed({ ...changed, rows }, intent)).toBe(false);
  });
  it("only the confirmed effect clears a lost sort; no auto repost", async () => {
    const send = vi.spyOn(api, "reorder").mockRejectedValue(new Error("lost"));
    let value = snap;
    const store = new TaskStore(async () => value);
    store.select(day);
    await store.refresh();
    await store.sort(required(position(rows, "a", 2)));
    await store.refresh();
    expect(store.snapshot().unverified?.kind).toBe("sort");
    expect(canSort(store.snapshot())).toBe(false);
    value = { ...snap, version: 4, rows: [...rows.slice(1), { ...row, revision: 2 }] };
    await store.refresh();
    expect(store.snapshot().unverified).toBeNull();
    expect(store.snapshot().message).toContain("一覧で確認");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("no timeline transfer on aborted reads or ambiguous POST timeout", async () => {
    vi.useFakeTimers();
    try {
      const listener = vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) =>
            init.signal?.addEventListener("abort", () => reject(new Error("timeout"))),
          ),
      );
      vi.stubGlobal("fetch", listener);
      const save = expect(api.add(day, fields, "op")).rejects.toThrow("timeout");
      await vi.advanceTimersByTimeAsync(30000);
      await save;
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("distinguishes the three move conflicts", () => {
    const raw = { task: row, from_list_version: 3, to_list_version: 0 };
    expect(conflict(row, 3, 0, { ...raw, task: { ...row, revision: 2 } })).toContain("このタスク");
    expect(conflict(row, 4, 0, raw)).toContain("移動元");
    expect(conflict(row, 3, 1, raw)).toContain("移動先");
  });
  it("PATCH is committed separately and its returned version drives move", async () => {
    const next = { ...row, title: "変更", revision: 2 };
    const patch = vi.spyOn(api, "patch").mockResolvedValue({ task: next, list_version: 4 });
    const move = vi.spyOn(api, "move").mockRejectedValue(new Error("offline"));
    const partial = vi.fn();
    await expect(
      saveExisting({ row, version: 3 }, { ...fields, title: "変更" }, null, null, partial),
    ).rejects.toThrow("offline");
    expect(patch).toHaveBeenCalledWith(row, { title: "変更" });
    expect(partial).toHaveBeenCalledWith({ row: next, version: 4 });
    expect(move).toHaveBeenCalledWith(next, null, 4, null);
    expect(diff(next, { ...fields, title: "変更" })).toEqual({});
  });
});
