import { describe, expect, it } from "vitest";
import { groupedMove, taskGroups } from "./grouping";
import { ordered } from "./store";
import { pendingCount } from "./task-chat-panel";

const rows = [
  { id: "a", status: "todo" },
  { id: "x", status: "done" },
  { id: "b", status: "in_progress" },
  { id: "y", status: "done" },
  { id: "c", status: "deferred" },
  { id: "d", status: "cancelled" },
] as const;
describe("S15", () => {
  it("does not drop deferred or cancelled, or rewrite their persisted status", () => {
    expect(taskGroups(rows).map((g) => g.rows.map((r) => r.id))).toEqual([
      ["a", "b", "c", "d"],
      ["x", "y"],
    ]);
  });
  it("translates group moves to adjacent full-list neighbours but cannot cross group boundaries", () => {
    const move = groupedMove(rows, "c", 0);
    expect(move?.position).toEqual({ before_task_id: null, after_task_id: "a" });
    expect(move && ordered(rows, move)?.map((r) => r.id)).toEqual(["c", "a", "x", "b", "y", "d"]);
    const down = groupedMove(rows, "a", 1);
    expect(down?.position).toEqual({ before_task_id: "b", after_task_id: "y" });
    expect(groupedMove(rows, "x", 2)).toBeNull();
    expect(groupedMove(rows, "x", 0)).toBeNull();
  });
  it("never turns incomplete knowledge into zero, counts only distinct confirmed IDs", () => {
    expect(pendingCount(null)).toBeNull();
    expect(pendingCount({ complete: true, ids: [] })).toBe(0);
    expect(pendingCount({ complete: true, ids: ["x", "x", "y"] })).toBe(2);
    expect(pendingCount({ complete: true, ids: [""] })).toBeNull();
  });
});
