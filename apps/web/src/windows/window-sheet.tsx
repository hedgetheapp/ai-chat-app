import { Button } from "../components/ui/button";
import type { WindowInstance } from "./types";

export const SHEET_PANEL_Z_INDEX = 100_002;

export const SHEET_PANEL_CLASS =
  "pointer-events-auto fixed inset-0 flex flex-col bg-surface text-foreground";

export interface WindowSheetHeaderProps {
  readonly win: WindowInstance;
  readonly onRequestClose: () => void;
}

// 閉じるボタンの名前は各呼出し元の aria-label に一度だけ置く。
export function WindowCloseIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

/**
 * 狭幅（768px 未満）全画面シート。階層の戻るは割り当てない（v4 §2.7）。
 */
export function WindowSheetHeader({ win, onRequestClose }: WindowSheetHeaderProps) {
  return (
    <div
      data-testid={`window-sheet-header-${win.key}`}
      className="flex min-h-[var(--window-titlebar-height)] shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1"
    >
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{win.title}</h2>
      <Button
        variant="ghost"
        size="sm"
        aria-label="閉じる"
        data-testid={`window-close-${win.key}`}
        onClick={onRequestClose}
        className="min-h-[var(--size-touch-target-min)] min-w-[var(--size-touch-target-min)] shrink-0 px-2"
      >
        <WindowCloseIcon />
      </Button>
    </div>
  );
}
