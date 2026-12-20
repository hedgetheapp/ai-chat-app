import { type CSSProperties, type PointerEvent as ReactPointerEvent, useRef } from "react";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import {
  clampGeometry,
  getInitialMinimizedPosition,
  getMaximizedGeometry,
  getMinimizedRect,
  isHostSmallerThanMin,
  moveGeometry,
  resizeGeometry,
} from "./geometry";
import type {
  HostSize,
  ResizeDirection,
  WindowGeometry,
  WindowInstance,
  WindowPosition,
} from "./types";
import { WindowCloseIcon } from "./window-sheet";

const DRAG_CLICK_THRESHOLD_PX = 4;

export const FLOATING_PANEL_CLASS =
  "pointer-events-auto absolute flex flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border-strong bg-surface text-foreground shadow-[0_8px_24px_color-mix(in_srgb,var(--color-foreground)_12%,transparent)] transition-none";

export function getFloatingPanelStyle(win: WindowInstance, hostSize: HostSize): CSSProperties {
  const effectiveHost: HostSize =
    hostSize.width > 0 && hostSize.height > 0 ? hostSize : { width: 1024, height: 720 };

  if (win.displayState === "minimized") {
    const pos = win.minimizedPosition ?? getInitialMinimizedPosition(win.geometry, effectiveHost);
    const rect = getMinimizedRect(pos, effectiveHost);
    return {
      left: `${rect.x}px`,
      top: `${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      zIndex: win.zIndex,
    };
  }

  if (win.displayState === "maximized") {
    const rect = getMaximizedGeometry(effectiveHost);
    return {
      left: `${rect.x}px`,
      top: `${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      zIndex: win.zIndex,
    };
  }

  const rect = clampGeometry(win.geometry, effectiveHost);

  return {
    left: `${rect.x}px`,
    top: `${rect.y}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    zIndex: win.zIndex,
  };
}

function trySetPointerCapture(target: Element, pointerId: number): void {
  try {
    target.setPointerCapture(pointerId);
  } catch {
    // 合成イベント等で pointerId が無効な環境でも処理を継続する
  }
}

function tryReleasePointerCapture(target: Element, pointerId: number): void {
  try {
    if (target.hasPointerCapture(pointerId)) {
      target.releasePointerCapture(pointerId);
    }
  } catch {
    // 同上
  }
}

export interface FloatingWindowHeaderProps {
  readonly win: WindowInstance;
  readonly hostSize: HostSize;
  readonly onSwitchToDrawer: () => void;
  readonly onMinimize: () => void;
  readonly onRestore: () => void;
  readonly onToggleMaximize: () => void;
  readonly onRequestClose: () => void;
  readonly onBringToFront: () => void;
  readonly onChangeGeometry: (geometry: WindowGeometry) => void;
  readonly onChangeMinimizedPosition: (position: WindowPosition) => void;
}

/**
 * フローティングウィンドウのタイトルバーおよび最小化バー。
 * ドラッグ移動は Pointer Events + setPointerCapture で 0ms 追従する（DESIGN.md §5.1）。
 */
export function FloatingWindowHeader({
  win,
  hostSize,
  onSwitchToDrawer,
  onMinimize,
  onRestore,
  onToggleMaximize,
  onRequestClose,
  onBringToFront,
  onChangeGeometry,
  onChangeMinimizedPosition,
}: FloatingWindowHeaderProps) {
  const effectiveHost: HostSize =
    hostSize.width > 0 && hostSize.height > 0 ? hostSize : { width: 1024, height: 720 };

  const dragRef = useRef<{
    readonly pointerId: number;
    readonly startClientX: number;
    readonly startClientY: number;
    readonly startGeometry: WindowGeometry;
    readonly startMinimizedPos: WindowPosition;
    readonly startedOnTitleButton: boolean;
    readonly captureTarget: Element;
    moved: boolean;
  } | null>(null);
  const suppressNextTitleClickRef = useRef(false);

  const isMinimized = win.displayState === "minimized";
  const isMaximized = win.displayState === "maximized";
  const isCompactHost = isHostSmallerThanMin(effectiveHost);
  const canDragNormal = !isMaximized && !isCompactHost;

  const handleTitlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    onBringToFront();

    const targetEl = event.target instanceof Element ? event.target : null;
    if (isMinimized) {
      if (targetEl?.closest("[data-drag-exclude]")) {
        return;
      }
    } else if (targetEl?.closest("button")) {
      return;
    }

    if (!isMinimized && !canDragNormal) {
      return;
    }

    const initialMinPos =
      win.minimizedPosition ?? getInitialMinimizedPosition(win.geometry, effectiveHost);
    const visualMinRect = getMinimizedRect(initialMinPos, effectiveHost);
    const titleButtonEl = isMinimized
      ? (targetEl?.closest("[data-minimized-title-button]") ?? null)
      : null;
    const startedOnTitleButton = titleButtonEl !== null;
    const captureTarget = titleButtonEl ?? event.currentTarget;

    suppressNextTitleClickRef.current = false;

    dragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startGeometry: clampGeometry(win.geometry, effectiveHost),
      startMinimizedPos: { x: visualMinRect.x, y: visualMinRect.y },
      startedOnTitleButton,
      captureTarget,
      moved: false,
    };

    trySetPointerCapture(captureTarget, event.pointerId);
  };

  const handleTitlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    const deltaX = event.clientX - drag.startClientX;
    const deltaY = event.clientY - drag.startClientY;

    if (!drag.moved && Math.hypot(deltaX, deltaY) >= DRAG_CLICK_THRESHOLD_PX) {
      drag.moved = true;
    }

    if (isMinimized) {
      if (drag.moved) {
        onChangeMinimizedPosition({
          x: drag.startMinimizedPos.x + deltaX,
          y: drag.startMinimizedPos.y + deltaY,
        });
      }
      return;
    }

    onChangeGeometry(moveGeometry(drag.startGeometry, deltaX, deltaY, effectiveHost));
  };

  const handleTitlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    tryReleasePointerCapture(drag.captureTarget, event.pointerId);
    const wasMoved = drag.moved;
    const startedOnTitleButton = drag.startedOnTitleButton;
    dragRef.current = null;

    if (isMinimized) {
      if (wasMoved && startedOnTitleButton) {
        suppressNextTitleClickRef.current = true;
        setTimeout(() => {
          suppressNextTitleClickRef.current = false;
        }, 0);
      } else if (!wasMoved && !startedOnTitleButton) {
        onRestore();
      }
    }
  };

  const handleTitlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    tryReleasePointerCapture(drag.captureTarget, event.pointerId);
    dragRef.current = null;
  };

  const handleMinimizedTitleClick = () => {
    if (suppressNextTitleClickRef.current) {
      suppressNextTitleClickRef.current = false;
      return;
    }
    onRestore();
  };

  if (isMinimized) {
    return (
      <div
        data-testid={`window-minimized-bar-${win.key}`}
        onPointerDown={handleTitlePointerDown}
        onPointerMove={handleTitlePointerMove}
        onPointerUp={handleTitlePointerUp}
        onPointerCancel={handleTitlePointerCancel}
        className="flex h-full w-full cursor-grab select-none items-center justify-between gap-2 px-3 active:cursor-grabbing"
      >
        <button
          type="button"
          data-testid={`window-restore-${win.key}`}
          data-minimized-title-button="true"
          onClick={handleMinimizedTitleClick}
          className="min-w-0 flex-1 truncate text-left text-sm font-semibold text-foreground"
        >
          {win.title}
        </button>
        <Button
          variant="ghost"
          size="sm"
          aria-label="閉じる"
          data-testid={`window-close-${win.key}`}
          data-drag-exclude="true"
          onClick={onRequestClose}
          className="shrink-0 px-2"
        >
          <WindowCloseIcon />
        </Button>
      </div>
    );
  }

  return (
    <div
      data-testid={`window-titlebar-${win.key}`}
      onPointerDown={handleTitlePointerDown}
      onPointerMove={handleTitlePointerMove}
      onPointerUp={handleTitlePointerUp}
      onPointerCancel={handleTitlePointerCancel}
      className={cn(
        "flex h-[var(--window-titlebar-height)] shrink-0 select-none items-center justify-between gap-2 border-b border-border bg-surface px-3",
        canDragNormal ? "cursor-grab active:cursor-grabbing" : "cursor-default",
      )}
    >
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{win.title}</h2>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          data-testid={`window-switch-drawer-${win.key}`}
          onClick={onSwitchToDrawer}
          className="px-2 text-xs"
        >
          ドロワーで開く
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-label="最小化"
          data-testid={`window-minimize-${win.key}`}
          onClick={onMinimize}
          className="px-2 text-xs"
        >
          最小化
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-label={isMaximized ? "元のサイズに戻す" : "最大化"}
          data-testid={`window-maximize-${win.key}`}
          onClick={onToggleMaximize}
          className="px-2 text-xs"
        >
          {isMaximized ? "元に戻す" : "最大化"}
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

interface ResizeHandleSpec {
  readonly direction: ResizeDirection;
  readonly className: string;
}

const RESIZE_HANDLES: readonly ResizeHandleSpec[] = [
  { direction: "n", className: "inset-x-2 top-0 h-1.5 cursor-ns-resize" },
  { direction: "s", className: "inset-x-2 bottom-0 h-1.5 cursor-ns-resize" },
  { direction: "e", className: "inset-y-2 right-0 w-1.5 cursor-ew-resize" },
  { direction: "w", className: "inset-y-2 left-0 w-1.5 cursor-ew-resize" },
  { direction: "nw", className: "left-0 top-0 size-3 cursor-nwse-resize" },
  { direction: "ne", className: "right-0 top-0 size-3 cursor-nesw-resize" },
  { direction: "sw", className: "bottom-0 left-0 size-3 cursor-nesw-resize" },
  { direction: "se", className: "bottom-0 right-0 size-3 cursor-nwse-resize" },
];

export interface FloatingResizeHandlesProps {
  readonly win: WindowInstance;
  readonly hostSize: HostSize;
  readonly onBringToFront: () => void;
  readonly onChangeGeometry: (geometry: WindowGeometry) => void;
}

/**
 * 8方向リサイズハンドル（通常状態のフローティングウィンドウのみ表示）。
 */
export function FloatingResizeHandles({
  win,
  hostSize,
  onBringToFront,
  onChangeGeometry,
}: FloatingResizeHandlesProps) {
  const effectiveHost: HostSize =
    hostSize.width > 0 && hostSize.height > 0 ? hostSize : { width: 1024, height: 720 };

  const resizeRef = useRef<{
    readonly pointerId: number;
    readonly direction: ResizeDirection;
    readonly startClientX: number;
    readonly startClientY: number;
    readonly startGeometry: WindowGeometry;
  } | null>(null);

  if (win.displayState !== "normal" || isHostSmallerThanMin(effectiveHost)) {
    return null;
  }

  const handlePointerDown =
    (direction: ResizeDirection) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      onBringToFront();

      resizeRef.current = {
        pointerId: event.pointerId,
        direction,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startGeometry: win.geometry,
      };
      trySetPointerCapture(event.currentTarget, event.pointerId);
    };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = resizeRef.current;
    if (!state || state.pointerId !== event.pointerId) return;

    const deltaX = event.clientX - state.startClientX;
    const deltaY = event.clientY - state.startClientY;
    onChangeGeometry(
      resizeGeometry(state.startGeometry, state.direction, deltaX, deltaY, effectiveHost),
    );
  };

  const handlePointerUpOrCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = resizeRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    tryReleasePointerCapture(event.currentTarget, event.pointerId);
    resizeRef.current = null;
  };

  return (
    <>
      {RESIZE_HANDLES.map(({ direction, className }) => (
        <div
          key={direction}
          role="presentation"
          data-resize-handle={direction}
          data-testid={`window-resize-${direction}-${win.key}`}
          onPointerDown={handlePointerDown(direction)}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUpOrCancel}
          onPointerCancel={handlePointerUpOrCancel}
          className={cn("absolute z-10 touch-none", className)}
        />
      ))}
    </>
  );
}
