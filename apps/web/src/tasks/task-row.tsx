import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { PROJECT_ICON_PRESETS } from "../frame/project-icon-presets";
import { linked } from "./api";
import { linkCountVersion, subscribeLinkCounts } from "./link-count";
import { NoteChip } from "./note-chip";
import { projectName } from "./presentation";
import { tasks } from "./store";
import { type DocumentInfo, type Option, statuses, type Task } from "./types";

const symbols = { todo: "○", in_progress: "◐", done: "✓", deferred: "◷", cancelled: "⊘" } as const;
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
  const [refs, setRefs] = useState<{
    id: string;
    revision: number;
    version: number;
    docs: DocumentInfo[] | null;
  }>();
  const version = useSyncExternalStore(subscribeLinkCounts, () => linkCountVersion(row.id));
  // biome-ignore lint/correctness/useExhaustiveDependencies: Query reads only row.id and invalidates by revision/link version.
  useEffect(() => {
    const c = new AbortController();
    const finish = (docs: DocumentInfo[] | null) => {
      if (!c.signal.aborted) setRefs({ id: row.id, revision: row.revision, version, docs });
    };
    void linked(row, c.signal).then(finish, () => finish(null));
    return () => c.abort();
  }, [row.id, row.revision, version]);
  const info =
    refs?.id === row.id && refs.revision === row.revision && refs.version === version
      ? refs
      : undefined;
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const cancel = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(
    () => () => {
      if (press.current) window.clearTimeout(press.current.timer);
    },
    [],
  );
  const next =
    row.status === "todo"
      ? "in_progress"
      : row.status === "in_progress"
        ? "done"
        : row.status === "done"
          ? "todo"
          : null;
  const project = projects.find((p) => p.id === row.project_id);
  const preset = project && "icon_preset_id" in project ? project.icon_preset_id : null;
  const color = project
    ? (PROJECT_ICON_PRESETS.find((p) => p.id === preset) ?? PROJECT_ICON_PRESETS[0])?.color
    : undefined;
  return (
    <>
      <button
        type="button"
        className="t25-status-cycle"
        disabled={disabled || !next}
        aria-label={
          row.title +
          "：" +
          statuses[row.status] +
          (next ? " → " + statuses[next] : "（編集で変更）")
        }
        onClick={() => {
          if (next) void tasks.status(row, next);
        }}
      >
        {symbols[row.status]}
      </button>
      <div className="t25-row-content">
        <button
          type="button"
          className="t25-edit-hit"
          disabled={disabled}
          aria-label={row.title + "を編集、" + statuses[row.status]}
          onClick={() => open("edit")}
          onPointerDown={(e) => {
            cancel();
            if (e.button !== 0 || !e.isPrimary) return;
            press.current = {
              x: e.clientX,
              y: e.clientY,
              timer: window.setTimeout(() => {
                press.current = null;
                open("edit");
              }, 520),
            };
          }}
          onPointerMove={(e) => {
            if (
              press.current &&
              Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > 8
            )
              cancel();
          }}
          onPointerUp={cancel}
          onPointerCancel={cancel}
          onPointerLeave={cancel}
          onBlur={cancel}
        >
          <span>
            <strong>{row.title}</strong>
            <small className="t25-row-meta">
              <span
                className="t25-project-dot"
                aria-hidden="true"
                style={{ backgroundColor: color }}
              />
              {projectName(projects, row.project_id)}{" "}
              <span className="t25-status-pill">{statuses[row.status]}</span>
            </small>
          </span>
        </button>
        {info?.docs?.map((doc) => (
          <NoteChip key={doc.id} doc={doc} />
        ))}
        {info?.docs === null && <small>関連ノートを取得できません</small>}
      </div>
    </>
  );
}
