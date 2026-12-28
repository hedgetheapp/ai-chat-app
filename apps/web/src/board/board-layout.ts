import type { OutboxEntry } from "../lib/outbox/types";
import type { Board, Column, Group } from "./types";

export const pageSize = 20;
export const lanes = [
  { title: "確認", groups: ["awaiting_action", "failed"] },
  { title: "実行中", groups: ["working", "waiting"] },
] as const;
export type Lane = (typeof lanes)[number];

export function columnsFor(board: Board, member: string | null) {
  return member === null ? board.columns : board.columns.filter((c) => c.member_id === member);
}

export function hasRows(col: Column, group: Group) {
  const b = col.groups[group];
  return b.total_count > 0 || b.cards.length > 0 || b.has_more || b.omitted_count > 0;
}

export function showLane(lane: Lane, columns: Column[], local: ReadonlyMap<string, OutboxEntry[]>) {
  return columns.some((c) =>
    lane.groups.some((g) => hasRows(c, g) || (g === "waiting" && !!local.get(c.member_id)?.length)),
  );
}

export function activity(col: Column, held: boolean) {
  if (held) return "状態未確認";
  if (hasRows(col, "working")) return "実行中";
  if (hasRows(col, "awaiting_action") || hasRows(col, "failed")) return "確認あり";
  if (hasRows(col, "waiting")) return "待機中";
  return "稼働中のカードなし";
}

export function linkedTask(hash?: string) {
  const match = /^#?linked-task:([^:]+):([^:]+)$/.exec(hash ?? "");
  if (!match?.[1] || !match[2]) return null;
  try {
    return { member: decodeURIComponent(match[1]), key: decodeURIComponent(match[2]) };
  } catch {
    return null;
  }
}
