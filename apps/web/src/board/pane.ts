import { createContext } from "react";

// メインは null。プロジェクトは S9 が所有する ID をインラインスレッドへも渡す。
export const BoardProject = createContext<string | null>(null);

type Sync = () => Promise<boolean>;
const rows = new WeakMap<HTMLElement, Sync>();

export function bindRow(node: HTMLElement | null, sync: Sync) {
  if (node) rows.set(node, sync);
}

export function syncRow(node: HTMLElement) {
  return rows.get(node)?.();
}
