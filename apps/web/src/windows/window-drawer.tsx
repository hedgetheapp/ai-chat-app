import { Button } from "../components/ui/button";
import type { WindowInstance } from "./types";
import { WindowCloseIcon } from "./window-sheet";

export const DRAWER_BACKDROP_Z_INDEX = 100_000;
export const DRAWER_PANEL_Z_INDEX = 100_001;

export const DRAWER_PANEL_CLASS =
  "pointer-events-auto absolute inset-y-0 right-0 flex w-[min(var(--job-detail-width),100%)] flex-col border-l border-border-strong bg-surface text-foreground";

/**
 * 右ドロワー表示中に背面の pointer 操作を塞ぐ透明遮蔽層（骨格 §9）。
 */
export function WindowDrawerBackdrop() {
  return (
    <div
      aria-hidden="true"
      data-testid="window-drawer-backdrop"
      style={{ zIndex: DRAWER_BACKDROP_Z_INDEX }}
      onPointerDown={(event) => {
        event.stopPropagation();
      }}
      className="pointer-events-auto absolute inset-0 bg-transparent"
    />
  );
}

export interface WindowDrawerHeaderProps {
  readonly win: WindowInstance;
  readonly onSwitchToFloating: () => void;
  readonly onRequestClose: () => void;
}

/**
 * 右ドロワーのヘッダ部（フローティング切替＋閉じる）。
 */
export function WindowDrawerHeader({
  win,
  onSwitchToFloating,
  onRequestClose,
}: WindowDrawerHeaderProps) {
  return (
    <div
      data-testid={`window-drawer-header-${win.key}`}
      className="flex h-[var(--window-titlebar-height)] shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-3"
    >
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{win.title}</h2>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          data-testid={`window-switch-floating-${win.key}`}
          onClick={onSwitchToFloating}
          className="px-2 text-xs"
        >
          フローティングで開く
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-label="閉じる"
          data-testid={`window-close-${win.key}`}
          onClick={onRequestClose}
          className="px-2 text-xs"
        >
          <WindowCloseIcon />
        </Button>
      </div>
    </div>
  );
}
