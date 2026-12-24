import { type Adjacent, position } from "./store";
import type { Status } from "./types";

type Row = { id: string; status: Status };
export function taskGroups<T extends Row>(rows: readonly T[]) {
  return [
    { key: "active", title: "進行中・未着手", rows: rows.filter((r) => r.status !== "done") },
    { key: "done", title: "完了", rows: rows.filter((r) => r.status === "done") },
  ] as const;
}
// UI indices belong to one group; the API accepts two adjacent IDs in the full dated list.
// Insert immediately before the target when moving up, or immediately after when moving down.
// No other item (including every item in the other group) changes relative order.
export function groupedMove<T extends Row>(
  all: readonly T[],
  key: string,
  to: number,
): Adjacent | null {
  const source = all.find((r) => r.id === key);
  if (!source || !Number.isInteger(to)) return null;
  const group = all.filter((r) => (r.status === "done") === (source.status === "done"));
  const from = group.findIndex((r) => r.id === key);
  const over = group[to];
  if (!over || from === to) return null;
  return position(
    all,
    key,
    all.findIndex((r) => r.id === over.id),
  );
}
