import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import "./job-detail-shell.css";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import { cn } from "../lib/utils";
import { CloseConfirmDialog } from "./close-confirm-dialog";
import {
  FLOATING_PANEL_CLASS,
  FloatingResizeHandles,
  FloatingWindowHeader,
  getFloatingPanelStyle,
} from "./floating-window";
import {
  type EffectiveWindowForm,
  findFrontmostWindow,
  type HostSize,
  toWindowDirtyId,
  type WindowContentProps,
  type WindowInstance,
  type WindowKey,
  type WindowSaveHandler,
} from "./types";
import {
  DRAWER_PANEL_CLASS,
  DRAWER_PANEL_Z_INDEX,
  WindowDrawerBackdrop,
  WindowDrawerHeader,
} from "./window-drawer";
import { SHEET_PANEL_CLASS, SHEET_PANEL_Z_INDEX, WindowSheetHeader } from "./window-sheet";
import { useWindows } from "./windows-context";

export const S13_WIDE = "(min-width: 960px)";
function watchS13Width(notify: () => void) {
  const media = window.matchMedia?.(S13_WIDE);
  media?.addEventListener("change", notify);
  return () => media?.removeEventListener("change", notify);
}
function getS13Narrow() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    !window.matchMedia(S13_WIDE).matches
  );
}

type ShellForm = EffectiveWindowForm | "hidden";

interface WindowShellProps {
  readonly win: WindowInstance;
  readonly canonicalDrawer?: boolean;
  readonly shellForm: ShellForm;
  readonly hostSize: HostSize;
  readonly isConfirmOpen: boolean;
  readonly isEscapeBlockedByIme: () => boolean;
  readonly registerPanelRef: (key: WindowKey, el: HTMLDivElement | null) => void;
  readonly onSwitchForm: (key: WindowKey, form: "drawer" | "floating") => void;
  readonly onBringToFront: (key: WindowKey) => void;
  readonly onMinimize: (key: WindowKey) => void;
  readonly onRestore: (key: WindowKey) => void;
  readonly onToggleMaximize: (key: WindowKey) => void;
  readonly onRequestClose: (key: WindowKey) => void;
  readonly onChangeGeometry: (key: WindowKey, geometry: WindowInstance["geometry"]) => void;
  readonly onChangeMinimizedPosition: (
    key: WindowKey,
    position: NonNullable<WindowInstance["minimizedPosition"]>,
  ) => void;
  readonly onRegisterSaveHandler: (key: WindowKey, handler: WindowSaveHandler | null) => () => void;
}

/**
 * 1対象につき1つだけマウントされる共通シェル。
 * drawer / floating / sheet / minimized / hidden の切替でコンテンツ側 DOM と React 状態を維持する。
 */
function WindowShell({
  win,
  canonicalDrawer = false,
  shellForm,
  hostSize,
  isConfirmOpen,
  isEscapeBlockedByIme,
  registerPanelRef,
  onSwitchForm,
  onBringToFront,
  onMinimize,
  onRestore,
  onToggleMaximize,
  onRequestClose,
  onChangeGeometry,
  onChangeMinimizedPosition,
  onRegisterSaveHandler,
}: WindowShellProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef<number>(0);

  const isModal = shellForm === "drawer" || shellForm === "sheet";
  const isFloating = shellForm === "floating";
  const isHidden = shellForm === "hidden";
  const isMinimized = isFloating && win.displayState === "minimized";
  const isContentHidden = isHidden || isMinimized;

  const isS13 = win.presentation === "single-job-detail";
  const isS13Modal = isS13 && isModal;
  // zIndex is the provider's activation generation, including re-opening the same key.
  const [closingAt, setClosingAt] = useState<number | null>(null);
  const closing = isS13Modal && !isConfirmOpen && closingAt === win.zIndex;
  useLayoutEffect(() => {
    if (!closing) {
      setClosingAt(null);
      return;
    }
    const timer = setTimeout(() => {
      setClosingAt(null);
      onRequestClose(win.key);
    }, 140);
    return () => clearTimeout(timer);
  }, [closing, onRequestClose, win.key]);

  const setPanelElement = useCallback(
    (el: HTMLDivElement | null) => {
      panelRef.current = el;
      registerPanelRef(win.key, el);
    },
    [registerPanelRef, win.key],
  );

  // 最小化・狭幅非表示の前後でスクロール位置を保持する
  useLayoutEffect(() => {
    const el = contentScrollRef.current;
    if (!el) return;
    if (!isContentHidden) {
      el.scrollTop = savedScrollTopRef.current;
    }
  }, [isContentHidden]);

  const handleContentScroll = useCallback(() => {
    if (!isContentHidden && contentScrollRef.current) {
      savedScrollTopRef.current = contentScrollRef.current.scrollTop;
    }
  }, [isContentHidden]);

  const handleRequestClose = useCallback(() => {
    if (!isS13Modal) {
      onRequestClose(win.key);
      return;
    }
    if (isConfirmOpen || closing) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      onRequestClose(win.key);
      return;
    }
    setClosingAt(win.zIndex);
  }, [isS13Modal, isConfirmOpen, closing, onRequestClose, win.key, win.zIndex]);

  const handleModalClose = useCallback(() => {
    if (isConfirmOpen || isEscapeBlockedByIme()) {
      return;
    }
    handleRequestClose();
  }, [isConfirmOpen, isEscapeBlockedByIme, handleRequestClose]);

  useModalDialog({
    open: isModal && !isConfirmOpen,
    containerRef: panelRef,
    onClose: handleModalClose,
  });

  const handleRegisterSaveHandler = useCallback(
    (handler: WindowSaveHandler | null) => onRegisterSaveHandler(win.key, handler),
    [onRegisterSaveHandler, win.key],
  );

  const effectiveFormForContent: EffectiveWindowForm =
    shellForm === "hidden" ? win.form : shellForm;

  const contentProps = useMemo<WindowContentProps>(
    () => ({
      windowKey: win.key,
      target: win.target,
      dirtyId: toWindowDirtyId(win.key),
      form: effectiveFormForContent,
      requestClose: handleRequestClose,
      registerSaveHandler: handleRegisterSaveHandler,
    }),
    [win.key, win.target, effectiveFormForContent, handleRequestClose, handleRegisterSaveHandler],
  );

  let panelClassName: string;
  let panelStyle: CSSProperties | undefined;

  if (shellForm === "hidden") {
    panelClassName = "hidden";
    panelStyle = undefined;
  } else if (isS13Modal) {
    panelClassName = cn(
      "s13-window-panel flex flex-col overflow-hidden bg-surface text-foreground",
      shellForm === "drawer" &&
        "w-[min(100%,var(--job-detail-width,440px))] border-l border-border-strong",
    );
  } else if (shellForm === "drawer") {
    panelClassName = DRAWER_PANEL_CLASS;
    panelStyle = canonicalDrawer
      ? {
          zIndex: DRAWER_PANEL_Z_INDEX,
          width: "min(100%, var(--job-detail-width))",
          maxWidth: "var(--job-detail-width)",
        }
      : { zIndex: DRAWER_PANEL_Z_INDEX };
  } else if (shellForm === "sheet") {
    panelClassName = SHEET_PANEL_CLASS;
    panelStyle = { zIndex: SHEET_PANEL_Z_INDEX };
  } else {
    panelClassName = FLOATING_PANEL_CLASS;
    panelStyle = getFloatingPanelStyle(win, hostSize);
  }

  return (
    <div
      data-window-key={win.key}
      data-window-form={shellForm}
      data-window-display-state={win.displayState}
      aria-hidden={isHidden ? "true" : undefined}
      data-s13-closing={isS13Modal ? closing : undefined}
      className={isHidden ? "hidden" : isS13Modal ? "s13-window-layer" : "contents"}
    >
      {isS13Modal ? (
        // Pointer alternative to the focusable close button; not a second tab stop.
        <div
          key="backdrop"
          aria-hidden="true"
          className="s13-window-screen"
          data-testid="s13-window-screen"
          onPointerDown={(event) => event.preventDefault()}
          onClick={handleRequestClose}
        />
      ) : shellForm === "drawer" ? (
        <WindowDrawerBackdrop key="backdrop" />
      ) : null}
      <div
        key="panel"
        ref={setPanelElement}
        tabIndex={-1}
        role="dialog"
        aria-modal={isModal ? "true" : "false"}
        aria-label={win.title}
        data-testid={`window-panel-${win.key}`}
        data-frame-detail={canonicalDrawer && shellForm === "drawer" ? "" : undefined}
        style={panelStyle}
        onPointerDown={() => {
          if (isFloating) {
            onBringToFront(win.key);
          }
        }}
        onFocus={() => {
          if (isFloating) {
            onBringToFront(win.key);
          }
        }}
        className={panelClassName}
      >
        {win.presentation === "single-job-detail" && !isHidden ? (
          <header className="flex min-h-[44px] shrink-0 items-center justify-between gap-2 border-b border-border px-3">
            <h2 className="truncate text-sm font-semibold">{win.title}</h2>
            <button
              type="button"
              className="min-h-[44px] min-w-[44px]"
              aria-label="閉じる"
              data-testid={`window-close-${win.key}`}
              onClick={handleRequestClose}
            >
              ×
            </button>
          </header>
        ) : shellForm === "drawer" ? (
          <WindowDrawerHeader
            win={win}
            onSwitchToFloating={() => onSwitchForm(win.key, "floating")}
            onRequestClose={handleRequestClose}
          />
        ) : shellForm === "sheet" ? (
          <WindowSheetHeader win={win} onRequestClose={handleRequestClose} />
        ) : shellForm === "floating" ? (
          <FloatingWindowHeader
            win={win}
            hostSize={hostSize}
            onSwitchToDrawer={() => onSwitchForm(win.key, "drawer")}
            onMinimize={() => onMinimize(win.key)}
            onRestore={() => onRestore(win.key)}
            onToggleMaximize={() => onToggleMaximize(win.key)}
            onRequestClose={handleRequestClose}
            onBringToFront={() => onBringToFront(win.key)}
            onChangeGeometry={(geo) => onChangeGeometry(win.key, geo)}
            onChangeMinimizedPosition={(pos) => onChangeMinimizedPosition(win.key, pos)}
          />
        ) : null}

        <div
          key="content"
          inert={closing || undefined}
          ref={contentScrollRef}
          onScroll={handleContentScroll}
          data-testid={`window-content-${win.key}`}
          className={cn(isContentHidden ? "hidden" : "min-h-0 flex-1 overflow-auto")}
        >
          {win.renderContent(contentProps)}
        </div>

        {shellForm === "floating" ? (
          <FloatingResizeHandles
            win={win}
            hostSize={hostSize}
            onBringToFront={() => onBringToFront(win.key)}
            onChangeGeometry={(geo) => onChangeGeometry(win.key, geo)}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * v2 フレームの右カラム（操作領域）内に絶対配置するウィンドウ層。
 * ホストのリサイズ監視、IME/フォーカス連動 Esc、未保存閉鎖確認ダイアログを束ねる。
 */
export function WindowHost({
  canonicalDrawer = false,
}: {
  readonly canonicalDrawer?: boolean;
} = {}) {
  const {
    windows,
    isNarrow,
    hostSize,
    pendingClose,
    requestClose,
    switchForm,
    bringToFront,
    minimize,
    restore,
    toggleMaximize,
    setGeometry,
    setMinimizedPosition,
    registerSaveHandler,
    setHostSize,
    cancelPendingClose,
    discardAndClosePending,
    saveAndClosePending,
  } = useWindows();

  const s13Narrow = useSyncExternalStore(watchS13Width, getS13Narrow, () => false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [overlayRoot, setOverlayRoot] = useState<HTMLElement | null>(null);
  const setHost = useCallback((node: HTMLDivElement | null) => {
    hostRef.current = node;
    if (node) setOverlayRoot(node.closest<HTMLElement>(".v2-app") ?? node.ownerDocument.body);
  }, []);
  const panelRefsMap = useRef<Map<WindowKey, HTMLDivElement>>(new Map());
  const isComposingRef = useRef(false);
  const lastEscapeWasComposingRef = useRef(false);

  const registerPanelRef = useCallback((key: WindowKey, el: HTMLDivElement | null) => {
    if (el) {
      panelRefsMap.current.set(key, el);
    } else {
      panelRefsMap.current.delete(key);
    }
  }, []);

  // 操作領域のサイズ監視（ResizeObserver）
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      setHostSize({ width: rect.width, height: rect.height });
    };

    updateSize();

    if (typeof ResizeObserver === "undefined") {
      return;
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      setHostSize({
        width: entry.contentRect.width,
        height: entry.contentRect.height,
      });
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [setHostSize]);

  // IME 変換状態の監視（capture 段階で Escape の変換中フラグを捕捉）
  useEffect(() => {
    const handleCompositionStart = () => {
      isComposingRef.current = true;
    };
    const handleCompositionEnd = () => {
      isComposingRef.current = false;
    };
    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        lastEscapeWasComposingRef.current =
          event.isComposing || event.keyCode === 229 || isComposingRef.current;
      } else {
        lastEscapeWasComposingRef.current = false;
      }
    };

    document.addEventListener("compositionstart", handleCompositionStart, true);
    document.addEventListener("compositionend", handleCompositionEnd, true);
    document.addEventListener("keydown", handleCaptureKeyDown, true);
    return () => {
      document.removeEventListener("compositionstart", handleCompositionStart, true);
      document.removeEventListener("compositionend", handleCompositionEnd, true);
      document.removeEventListener("keydown", handleCaptureKeyDown, true);
    };
  }, []);

  const isEscapeBlockedByIme = useCallback(() => {
    return isComposingRef.current || lastEscapeWasComposingRef.current;
  }, []);

  // フローティングウィンドウ向け Esc ハンドラ（ドロワー／シート／確認ダイアログ／IME を優先）
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.isComposing || event.keyCode === 229 || isComposingRef.current) return;
      if (pendingClose !== null) return;
      if (isNarrow) return;

      const hasDrawer = windows.some((w) => w.form === "drawer");
      if (hasDrawer) return;

      let topFloating: WindowInstance | null = null;
      for (const win of windows) {
        if (win.form !== "floating") continue;
        if (!topFloating || win.zIndex > topFloating.zIndex) {
          topFloating = win;
        }
      }
      if (!topFloating) return;

      const panelEl = panelRefsMap.current.get(topFloating.key);
      const active = document.activeElement;
      if (!panelEl || !active || !panelEl.contains(active)) {
        return;
      }

      event.preventDefault();
      requestClose(topFloating.key);
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [windows, isNarrow, pendingClose, requestClose]);

  const topWindowKey = findFrontmostWindow(windows)?.key ?? null;
  const topDrawerKey = canonicalDrawer
    ? (findFrontmostWindow(windows.filter((w) => w.form === "drawer"))?.key ?? null)
    : null;

  const confirm = (
    <CloseConfirmDialog
      request={pendingClose}
      onCancel={cancelPendingClose}
      onDiscard={discardAndClosePending}
      onSaveAndClose={saveAndClosePending}
    />
  );
  const hasS13 = windows.some((win) => win.presentation === "single-job-detail");

  return (
    <>
      <div
        ref={setHost}
        data-testid="window-host"
        className="pointer-events-none absolute inset-0 z-40 overflow-hidden"
      >
        {windows.map((win) => {
          const shellForm: ShellForm =
            isNarrow || (win.presentation === "single-job-detail" && s13Narrow)
              ? win.key === topWindowKey
                ? "sheet"
                : "hidden"
              : canonicalDrawer && win.form === "drawer" && win.key !== topDrawerKey
                ? "hidden"
                : win.form;

          const shell = (
            <WindowShell
              key={win.key}
              win={win}
              canonicalDrawer={canonicalDrawer}
              shellForm={shellForm}
              hostSize={hostSize}
              isConfirmOpen={pendingClose !== null}
              isEscapeBlockedByIme={isEscapeBlockedByIme}
              registerPanelRef={registerPanelRef}
              onSwitchForm={switchForm}
              onBringToFront={bringToFront}
              onMinimize={minimize}
              onRestore={restore}
              onToggleMaximize={toggleMaximize}
              onRequestClose={requestClose}
              onChangeGeometry={setGeometry}
              onChangeMinimizedPosition={setMinimizedPosition}
              onRegisterSaveHandler={registerSaveHandler}
            />
          );
          // Escape only the center host's clipping/stacking; never move generic shells.
          return win.presentation === "single-job-detail"
            ? overlayRoot && createPortal(shell, overlayRoot, win.key)
            : shell;
        })}
      </div>

      {hasS13 && pendingClose && overlayRoot ? createPortal(confirm, overlayRoot) : confirm}
    </>
  );
}
