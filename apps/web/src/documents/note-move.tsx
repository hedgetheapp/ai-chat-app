import { createContext, type DragEvent, useContext, useLayoutEffect, useRef } from "react";

export type Pane = "center" | "panel";
export type NoteRef = { id: string; project: string | null };
export type Source = NoteRef & {
  pane: Pane;
  valid: () => boolean;
  permit: (next: () => void) => void;
  release: () => void;
};
export const noteMime = "application/x-u21-local-handle";
type Move = {
  project: string | null;
  opposite: Pane | null;
  begin: (s: Source, e: DragEvent) => void;
  end: () => void;
  over: (p: Pane, e: DragEvent) => void;
  drop: (p: Pane, e: DragEvent) => void;
};
export const NoteMove = createContext<Move | null>(null);
export function useNoteSource() {
  const ctx = useContext(NoteMove);
  // Props and membership are checked at drop and again after async reads, not just at dragstart.
  const guard = useRef(new Map<string, Source>()),
    next = new Map<string, Source>();
  useLayoutEffect(() => {
    guard.current = next;
    return () => {
      guard.current = new Map();
    };
  });
  return (s: Source) => {
    if (!ctx || s.project !== ctx.project || !s.valid()) return undefined;
    const key = JSON.stringify([s.pane, s.project, s.id]);
    next.set(key, s);
    return {
      draggable: true,
      onDragStart: (e: DragEvent) => {
        if (!e.isTrusted || !guard.current.get(key)?.valid()) {
          e.preventDefault();
          return;
        }
        ctx.begin(
          {
            ...s,
            valid: () => !!guard.current.get(key)?.valid(),
            permit: (fn) => guard.current.get(key)?.permit(fn),
            release: () => guard.current.get(key)?.release(),
          },
          e,
        );
      },
      onDragEnd: ctx.end,
    };
  };
}
export function NoteGrip({ attrs }: { attrs: ReturnType<ReturnType<typeof useNoteSource>> }) {
  return attrs ? (
    <span
      {...attrs}
      className="u21-note-grip"
      role="img"
      aria-label="ノートを別ペインへドラッグ"
      title="ノートを別ペインへドラッグ"
    >
      ⠿
    </span>
  ) : null;
}
export function DropHint({ pane }: { pane: Pane }) {
  const c = useContext(NoteMove);
  return c?.opposite === pane ? (
    <div aria-hidden="true" className="u21-drop-hint">
      <span>{pane === "panel" ? "右パネルで開く" : "中央で広く開く"}</span>
    </div>
  ) : null;
}
