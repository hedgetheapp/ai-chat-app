import { useEffect, useState, useSyncExternalStore } from "react";
import { linked } from "./api";
import { linkCountVersion, subscribeLinkCounts } from "./link-count";
import { projectName } from "./presentation";
import { tasks } from "./store";
import { type Option, type Status, statuses, type Task } from "./types";

const tones = {
  todo: "idle",
  in_progress: "working",
  done: "complete",
  deferred: "awaiting",
  cancelled: "idle",
} as const;
export function TaskRow({
  row,
  projects,
  disabled,
  open,
}: {
  row: Task;
  projects: readonly Option[];
  disabled: boolean;
  open: (kind: "edit" | "notes") => void;
}) {
  const [n, setN] = useState<number | null>(null);
  const version = useSyncExternalStore(subscribeLinkCounts, () => linkCountVersion(row.id));
  // biome-ignore lint/correctness/useExhaustiveDependencies: 行 ID と版、紐づけ結果による明示無効化で再取得する。ポーリングによる同一行参照の置換では起動しない
  useEffect(() => {
    const c = new AbortController();
    setN(null);
    void linked(row, c.signal)
      .then((xs) => {
        if (!c.signal.aborted) setN(xs.length);
      })
      .catch(() => {});
    return () => c.abort();
  }, [row.id, row.revision, version]);
  return (
    <>
      <div className="font-semibold [overflow-wrap:anywhere]">{row.title}</div>
      <div className="flex flex-wrap items-center gap-[var(--task-row-gap)] text-sm text-muted-foreground">
        <span>{projectName(projects, row.project_id)}</span>
        {row.estimated_sec !== null && <span>見積 {row.estimated_sec / 60}分</span>}
        <select
          aria-label={row.title + "のステータス"}
          className="t25-state"
          data-tone={tones[row.status]}
          disabled={disabled}
          value={row.status}
          onChange={(e) => void tasks.status(row, e.target.value as Status)}
        >
          {Object.entries(statuses).map(([key, name]) => (
            <option key={key} value={key}>
              {name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="t25-control"
          disabled={disabled}
          onClick={() => open("notes")}
        >
          関連ノート{n !== null ? " " + n + "件" : ""}
        </button>
        <button
          type="button"
          className="t25-control"
          disabled={disabled}
          onClick={() => open("edit")}
        >
          編集
        </button>
      </div>
    </>
  );
}
