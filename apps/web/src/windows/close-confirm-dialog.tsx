import { useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import type { PendingCloseRequest } from "./types";

export interface CloseConfirmDialogProps {
  readonly request: PendingCloseRequest | null;
  readonly onCancel: () => void;
  readonly onDiscard: () => void;
  readonly onSaveAndClose: () => Promise<boolean>;
}

/**
 * 未保存編集の閉鎖確認ダイアログ（骨格 §9、documents §3）。
 * 常にウィンドウ群より上に表示する。
 */
export function CloseConfirmDialog({
  request,
  onCancel,
  onDiscard,
  onSaveAndClose,
}: CloseConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  const open = request !== null;

  useEffect(() => {
    if (!open) {
      setSaving(false);
      setSaveFailed(false);
    }
  }, [open]);

  useModalDialog({
    open,
    containerRef: dialogRef,
    onClose: () => {
      if (!saving) {
        onCancel();
      }
    },
  });

  if (!request) {
    return null;
  }

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setSaveFailed(false);
    const ok = await onSaveAndClose();
    if (!ok) {
      setSaving(false);
      setSaveFailed(true);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-foreground/40 p-4"
      role="presentation"
      data-testid="window-close-confirm-overlay"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="window-close-confirm-title"
        data-testid="window-close-confirm-dialog"
        className="w-full max-w-[var(--settings-dialog-max-width)] rounded-[var(--radius-lg)] border border-border-strong bg-surface p-5 text-foreground shadow-md"
      >
        <h2 id="window-close-confirm-title" className="text-base font-semibold text-foreground">
          未保存の変更があります
        </h2>
        <p className="mt-2 text-sm text-foreground">
          「{request.title}」には未保存の変更があります。閉じると変更内容が失われます。
        </p>
        {saveFailed ? (
          <p
            role="alert"
            data-testid="window-close-confirm-error"
            className="mt-2 text-sm text-[var(--color-state-failed-foreground)]"
          >
            保存に失敗しました。内容を保持したまま開いています。
          </p>
        ) : null}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={saving}
            data-testid="window-close-confirm-cancel"
            onClick={onCancel}
          >
            キャンセル
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={saving}
            data-testid="window-close-confirm-discard"
            onClick={onDiscard}
          >
            破棄して閉じる
          </Button>
          {request.hasSaveHandler ? (
            <Button
              variant="default"
              size="sm"
              disabled={saving}
              data-testid="window-close-confirm-save"
              onClick={() => void handleSave()}
            >
              {saving ? "保存中…" : "保存して閉じる"}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
