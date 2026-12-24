import { type ReactNode, useRef } from "react";
import { createPortal } from "react-dom";
import { useModalDialog } from "../components/ui/use-modal-dialog";
export function Modal({
  title,
  onClose,
  children,
  locked,
  fresh,
  proposalArrived,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  locked: boolean;
  fresh: boolean;
  proposalArrived: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  useModalDialog({
    open: true,
    containerRef: box,
    onClose: () => {
      if (!locked && !box.current?.querySelector("[data-task-calendar]")) onClose();
    },
  });
  return createPortal(
    <div className="t25-sheet-backdrop fixed inset-0 z-50 grid bg-background/80">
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
        {children}
        <button type="button" className="t25-control mt-3" disabled={locked} onClick={onClose}>
          閉じる
        </button>
      </div>
    </div>,
    document.body,
  );
}
