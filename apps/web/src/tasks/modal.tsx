import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useModalDialog } from "../components/ui/use-modal-dialog";
export function Modal({
  title,
  editSheet = false,
  onClose,
  children,
  locked,
  fresh,
  proposalArrived,
}: {
  title: string;
  editSheet?: boolean;
  onClose: () => void;
  children: ReactNode;
  locked: boolean;
  fresh: boolean;
  proposalArrived: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [leaving, setLeaving] = useState(false);
  const requestClose = () => {
    if (locked || leaving) return;
    if (!editSheet || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) onClose();
    else setLeaving(true);
  };
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!leaving) return;
    const id = window.setTimeout(() => onCloseRef.current(), 140);
    return () => window.clearTimeout(id);
  }, [leaving]);
  useModalDialog({
    open: true,
    containerRef: box,
    onClose: () => {
      if (!locked && !box.current?.querySelector("[data-task-calendar]")) requestClose();
    },
  });
  return createPortal(
    <div
      data-edit-sheet={editSheet || undefined}
      data-leaving={leaving || undefined}
      className="t25-sheet-backdrop fixed inset-0 z-50 grid bg-background/80"
    >
      <div
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="t25-dialog t25-sheet bg-surface text-foreground rounded-[var(--radius-lg)] border border-border p-4 shadow-lg"
        ref={box}
      >
        <h2 className="text-lg font-semibold">{title}</h2>
        <div aria-live="polite">
          {fresh && <p>新しい一覧があります</p>}
          {proposalArrived && <p>整理案が届きました。会話で確認できます</p>}
        </div>
        {editSheet ? <div inert={leaving}>{children}</div> : children}
        <button
          type="button"
          className="t25-control mt-3"
          disabled={locked || leaving}
          onClick={requestClose}
        >
          閉じる
        </button>
      </div>
    </div>,
    document.body,
  );
}
