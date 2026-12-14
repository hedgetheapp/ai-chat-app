import { Button } from "../components/ui/button";
import type { WindowInstance } from "./types";

export const SHEET_PANEL_Z_INDEX = 100_002;

export const SHEET_PANEL_CLASS =
  "pointer-events-auto fixed inset-0 flex flex-col bg-surface text-foreground";

export interface WindowSheetHeaderProps {
  readonly win: WindowInstance;
  readonly onRequestClose: () => void;
}

/**
 * 狭幅（768px 未満）全画面シートのヘッダ部。
 * シートでは表示形切替を置かず、戻る／閉じるでシートを閉じる（骨格 §9）。
 */
export function WindowSheetHeader({ win, onRequestClose }: WindowSheetHeaderProps) {
  return (
    <div
      data-testid={`window-sheet-header-${win.key}`}
      className="flex min-h-[var(--window-titlebar-height)] shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1"
    >
      <Button
        variant="ghost"
        size="sm"
        aria-label="戻る"
        data-testid={`window-sheet-back-${win.key}`}
        onClick={onRequestClose}
        className="min-h-[var(--size-touch-target-min)] shrink-0 px-2 text-sm"
      >
        戻る
      </Button>
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{win.title}</h2>
      <Button
        variant="ghost"
        size="sm"
        aria-label="閉じる"
        data-testid={`window-close-${win.key}`}
        onClick={onRequestClose}
        className="min-h-[var(--size-touch-target-min)] shrink-0 px-2 text-sm"
      >
        閉じる
      </Button>
    </div>
  );
}
