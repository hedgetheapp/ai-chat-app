import { useRef } from "react";
import { Button } from "../components/ui/button";
import { useModalDialog } from "../components/ui/use-modal-dialog";

export interface OutboxConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly message: string;
  readonly extraNotice?: string | null;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly busy?: boolean;
  readonly confirmDisabled?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly testId?: string;
}

/**
 * S21 送信箱の確認ダイアログ（取り消し・acceptance_unknown 時の修正再送確認）。
 * useModalDialog で初期フォーカス・Tab 循環・Escape 終了・フォーカス復帰を担保する。
 */
export function OutboxConfirmDialog({
  open,
  title,
  message,
  extraNotice,
  confirmLabel,
  cancelLabel = "キャンセル",
  busy = false,
  confirmDisabled = false,
  onConfirm,
  onCancel,
  testId = "outbox-confirm-dialog",
}: OutboxConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useModalDialog({
    open,
    containerRef: dialogRef,
    onClose: () => {
      if (!busy) onCancel();
    },
  });

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/40 p-4"
      role="presentation"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="outbox-confirm-dialog-title"
        data-testid={testId}
        className="w-full max-w-[var(--settings-dialog-max-width)] rounded-[var(--radius-lg)] border border-border-strong bg-surface p-5 text-foreground shadow-md"
      >
        <h2 id="outbox-confirm-dialog-title" className="text-base font-semibold text-foreground">
          {title}
        </h2>
        <p className="mt-2 whitespace-pre-wrap text-sm text-foreground">{message}</p>
        {extraNotice ? (
          <p className="mt-2 whitespace-pre-wrap rounded-[var(--radius-sm)] border border-border-strong bg-background px-3 py-2 text-sm text-foreground">
            {extraNotice}
          </p>
        ) : null}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            className="min-h-[var(--size-touch-target-min)]"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </Button>
          <Button
            variant="default"
            size="sm"
            className="min-h-[var(--size-touch-target-min)]"
            disabled={busy || confirmDisabled}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
