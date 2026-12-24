import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useUnsavedChanges } from "../frame/unsaved-changes-context";
import {
  clampGeometry,
  getInitialFloatingGeometry,
  getInitialMinimizedPosition,
  getMinimizedRect,
} from "./geometry";
import { loadPersistedWindow, savePersistedWindow } from "./storage";
import {
  findFrontmostWindow,
  type HostSize,
  type OpenWindowOptions,
  type PendingCloseRequest,
  type PersistedWindowState,
  toWindowDirtyId,
  toWindowKey,
  type WindowForm,
  type WindowGeometry,
  type WindowInstance,
  type WindowKey,
  type WindowPosition,
  type WindowSaveHandler,
} from "./types";

const WIDE_MEDIA_QUERY = "(min-width: 768px)";
const FALLBACK_HOST_SIZE: HostSize = { width: 1024, height: 720 };

function getInitialIsNarrow(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return !window.matchMedia(WIDE_MEDIA_QUERY).matches;
}

function toPersistedState(win: WindowInstance): PersistedWindowState {
  return {
    form: win.form,
    geometry: win.geometry,
    displayState: win.displayState,
    restoreDisplayState: win.restoreDisplayState,
    ...(win.minimizedPosition ? { minimizedPosition: win.minimizedPosition } : {}),
  };
}

export interface CloseWindowOptions {
  readonly restoreFocus?: boolean;
}

export interface WindowsContextValue {
  readonly windows: readonly WindowInstance[];
  readonly isNarrow: boolean;
  readonly hostSize: HostSize;
  readonly pendingClose: PendingCloseRequest | null;
  open(options: OpenWindowOptions): WindowKey;
  close(key: WindowKey, options?: CloseWindowOptions): void;
  requestClose(key: WindowKey, onAfterClose?: () => void): void;
  switchForm(key: WindowKey, nextForm: WindowForm): void;
  bringToFront(key: WindowKey): void;
  minimize(key: WindowKey): void;
  restore(key: WindowKey): void;
  toggleMaximize(key: WindowKey): void;
  setGeometry(key: WindowKey, geometry: WindowGeometry): void;
  setMinimizedPosition(key: WindowKey, position: WindowPosition): void;
  registerSaveHandler(key: WindowKey, handler: WindowSaveHandler | null): () => void;
  setHostSize(size: HostSize): void;
  cancelPendingClose(): void;
  discardAndClosePending(): void;
  saveAndClosePending(): Promise<boolean>;
}

const WindowsContext = createContext<WindowsContextValue | null>(null);

export interface WindowsProviderProps {
  readonly children: ReactNode;
}

/**
 * §9 両形ウィンドウ共通基盤の状態管理 Provider。
 * UnsavedChangesProvider の内側に配置する。
 */
export function WindowsProvider({ children }: WindowsProviderProps) {
  const { dirtyIds } = useUnsavedChanges();
  const dirtyIdsRef = useRef<ReadonlySet<string>>(dirtyIds);
  dirtyIdsRef.current = dirtyIds;

  const [windows, setWindows] = useState<readonly WindowInstance[]>([]);
  const windowsRef = useRef<readonly WindowInstance[]>([]);

  const applyWindows = useCallback(
    (updater: (prev: readonly WindowInstance[]) => readonly WindowInstance[]) => {
      const next = updater(windowsRef.current);
      if (next === windowsRef.current) {
        return;
      }
      windowsRef.current = next;
      setWindows(next);
    },
    [],
  );

  const [isNarrow, setIsNarrow] = useState<boolean>(getInitialIsNarrow);
  const isNarrowRef = useRef<boolean>(isNarrow);
  isNarrowRef.current = isNarrow;

  const [hostSize, setHostSizeState] = useState<HostSize>({ width: 0, height: 0 });
  const hostSizeRef = useRef<HostSize>(hostSize);
  hostSizeRef.current = hostSize;

  const [pendingClose, setPendingClose] = useState<PendingCloseRequest | null>(null);
  const pendingCloseRef = useRef<PendingCloseRequest | null>(pendingClose);
  pendingCloseRef.current = pendingClose;

  const updatePendingClose = useCallback((next: PendingCloseRequest | null) => {
    pendingCloseRef.current = next;
    setPendingClose(next);
  }, []);

  const zCounterRef = useRef(1);
  const saveHandlersRef = useRef<Map<WindowKey, WindowSaveHandler>>(new Map());

  const allocateZIndex = useCallback(() => {
    zCounterRef.current += 1;
    return zCounterRef.current;
  }, []);

  // 768px 境界（md）の監視
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mediaQuery = window.matchMedia(WIDE_MEDIA_QUERY);
    setIsNarrow(!mediaQuery.matches);

    const handleChange = (event: MediaQueryListEvent) => {
      setIsNarrow(!event.matches);
    };
    mediaQuery.addEventListener("change", handleChange);
    return () => {
      mediaQuery.removeEventListener("change", handleChange);
    };
  }, []);

  const getEffectiveHostSize = useCallback((): HostSize => {
    const current = hostSizeRef.current;
    if (current.width > 0 && current.height > 0) {
      return current;
    }
    return FALLBACK_HOST_SIZE;
  }, []);

  const close = useCallback(
    (key: WindowKey, options?: CloseWindowOptions) => {
      const target = windowsRef.current.find((w) => w.key === key);
      if (!target) return;

      const shouldRestoreFocus = options?.restoreFocus !== false;
      const opener = target.openerElement;

      applyWindows((prev) => prev.filter((w) => w.key !== key));
      saveHandlersRef.current.delete(key);

      if (shouldRestoreFocus && opener) {
        const focusOpener = () => {
          if (document.contains(opener)) {
            opener.focus();
          }
        };
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          window.requestAnimationFrame(focusOpener);
        } else {
          setTimeout(focusOpener, 0);
        }
      }
    },
    [applyWindows],
  );

  const requestClose = useCallback(
    (key: WindowKey, onAfterClose?: () => void) => {
      const target = windowsRef.current.find((w) => w.key === key);
      if (!target) {
        onAfterClose?.();
        return;
      }

      const dirtyId = toWindowDirtyId(key);
      const isDirty = dirtyIdsRef.current.has(dirtyId);

      if (!isDirty) {
        close(key, { restoreFocus: !onAfterClose });
        onAfterClose?.();
        return;
      }

      updatePendingClose({
        key,
        title: target.title,
        hasSaveHandler: saveHandlersRef.current.has(key),
        onAfterClose,
      });
    },
    [close, updatePendingClose],
  );

  const bringToFront = useCallback(
    (key: WindowKey) => {
      applyWindows((prev) => {
        const target = prev.find((w) => w.key === key);
        if (!target) return prev;
        const nextZ = allocateZIndex();
        return prev.map((w) => (w.key === key ? { ...w, zIndex: nextZ } : w));
      });
    },
    [allocateZIndex, applyWindows],
  );

  const open = useCallback(
    function openWindow(options: OpenWindowOptions): WindowKey {
      const key = toWindowKey(options.target);
      const openerElement =
        options.triggerElement !== undefined
          ? options.triggerElement
          : typeof document !== "undefined" && document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;

      const fixedJob =
        options.target.kind === "job" && options.presentation === "single-job-detail";
      const existing = windowsRef.current.find((w) => w.key === key);
      if (existing && fixedJob && existing.presentation !== "single-job-detail") {
        requestClose(key, () => openWindow(options));
        return key;
      }
      if (existing) {
        const focusAndRestoreExisting = () => {
          const nextZ = allocateZIndex();
          applyWindows((prev) =>
            prev.map((w) => {
              if (w.key !== key) return w;
              const nextDisplayState =
                w.displayState === "minimized" ? w.restoreDisplayState : w.displayState;
              const updated: WindowInstance = {
                ...w,
                title: options.title,
                renderContent: options.renderContent,
                displayState: nextDisplayState,
                zIndex: nextZ,
              };
              if (w.displayState === "minimized") {
                savePersistedWindow(key, toPersistedState(updated));
              }
              return updated;
            }),
          );
        };

        if (isNarrowRef.current) {
          const top = findFrontmostWindow(windowsRef.current);
          if (top && top.key !== key) {
            requestClose(top.key, focusAndRestoreExisting);
            return key;
          }
        }

        focusAndRestoreExisting();
        return key;
      }

      const persisted = fixedJob ? null : loadPersistedWindow(key);
      const effectiveHost = getEffectiveHostSize();
      const form: WindowForm = fixedJob
        ? "drawer"
        : (persisted?.form ?? options.initialForm ?? "drawer");
      const displayState = persisted?.displayState ?? "normal";
      const restoreDisplayState =
        persisted?.restoreDisplayState ?? (displayState === "maximized" ? "maximized" : "normal");

      const baseGeometry = persisted?.geometry ?? getInitialFloatingGeometry(effectiveHost);
      const minimizedPosition = persisted?.minimizedPosition ?? null;

      const insertWindow = () => {
        const nextZ = allocateZIndex();
        const instance: WindowInstance = {
          key,
          target: options.target,
          ...(fixedJob ? { presentation: "single-job-detail" as const } : {}),
          title: options.title,
          form,
          geometry: baseGeometry,
          displayState,
          restoreDisplayState,
          minimizedPosition,
          zIndex: nextZ,
          renderContent: options.renderContent,
          openerElement,
        };
        applyWindows((prev) => {
          if (prev.some((w) => w.key === key)) {
            return prev.map((w) => (w.key === key ? instance : w));
          }
          return [...prev, instance];
        });
        if (!fixedJob) savePersistedWindow(key, toPersistedState(instance));
      };

      const tryInsertWindow = (backgroundKeys: ReadonlySet<WindowKey>) => {
        if (isNarrowRef.current) {
          const top = findFrontmostWindow(windowsRef.current);
          if (top && top.key !== key && !backgroundKeys.has(top.key)) {
            requestClose(top.key, () => tryInsertWindow(backgroundKeys));
            return;
          }
          if (form === "drawer") {
            const existingDrawer = windowsRef.current.find(
              (w) => w.form === "drawer" && w.key !== key,
            );
            if (existingDrawer) {
              requestClose(existingDrawer.key, () => tryInsertWindow(backgroundKeys));
              return;
            }
          }
          insertWindow();
          return;
        }

        if (form === "drawer") {
          const existingDrawer = windowsRef.current.find(
            (w) => w.form === "drawer" && w.key !== key,
          );
          if (existingDrawer) {
            requestClose(existingDrawer.key, () => tryInsertWindow(backgroundKeys));
            return;
          }
        }

        insertWindow();
      };

      if (isNarrowRef.current) {
        const top = findFrontmostWindow(windowsRef.current);
        if (top && top.key !== key) {
          const backgroundKeys = new Set(
            windowsRef.current.filter((w) => w.key !== top.key).map((w) => w.key),
          );
          requestClose(top.key, () => tryInsertWindow(backgroundKeys));
          return key;
        }
        insertWindow();
        return key;
      }

      if (form === "drawer") {
        const existingDrawer = windowsRef.current.find((w) => w.form === "drawer" && w.key !== key);
        if (existingDrawer) {
          const backgroundKeys = new Set(
            windowsRef.current.filter((w) => w.key !== existingDrawer.key).map((w) => w.key),
          );
          requestClose(existingDrawer.key, () => tryInsertWindow(backgroundKeys));
          return key;
        }
      }

      insertWindow();
      return key;
    },
    [allocateZIndex, applyWindows, getEffectiveHostSize, requestClose],
  );

  const switchForm = useCallback(
    (key: WindowKey, nextForm: WindowForm) => {
      const target = windowsRef.current.find((w) => w.key === key);
      if (!target || target.presentation === "single-job-detail" || target.form === nextForm)
        return;

      const applySwitch = () => {
        const nextZ = allocateZIndex();
        applyWindows((prev) =>
          prev.map((w) => {
            if (w.key !== key) return w;
            const nextDisplayState =
              nextForm === "floating" && w.displayState === "minimized"
                ? w.restoreDisplayState
                : w.displayState;
            const updated: WindowInstance = {
              ...w,
              form: nextForm,
              displayState: nextDisplayState,
              zIndex: nextZ,
            };
            savePersistedWindow(key, toPersistedState(updated));
            return updated;
          }),
        );
      };

      const tryApplySwitch = (backgroundKeys: ReadonlySet<WindowKey>) => {
        const currentTarget = windowsRef.current.find((w) => w.key === key);
        if (!currentTarget || currentTarget.form === nextForm) return;

        if (isNarrowRef.current) {
          const top = findFrontmostWindow(windowsRef.current);
          if (top && top.key !== key && !backgroundKeys.has(top.key)) {
            requestClose(top.key, () => tryApplySwitch(backgroundKeys));
            return;
          }
        }

        if (nextForm === "drawer") {
          const existingDrawer = windowsRef.current.find(
            (w) => w.form === "drawer" && w.key !== key,
          );
          if (existingDrawer) {
            requestClose(existingDrawer.key, () => tryApplySwitch(backgroundKeys));
            return;
          }
        }

        applySwitch();
      };

      if (nextForm === "drawer") {
        const existingDrawer = windowsRef.current.find((w) => w.form === "drawer" && w.key !== key);
        if (existingDrawer) {
          const backgroundKeys = new Set(
            windowsRef.current.filter((w) => w.key !== existingDrawer.key).map((w) => w.key),
          );
          requestClose(existingDrawer.key, () => tryApplySwitch(backgroundKeys));
          return;
        }
      }

      applySwitch();
    },
    [allocateZIndex, applyWindows, requestClose],
  );

  const minimize = useCallback(
    (key: WindowKey) => {
      const effectiveHost = getEffectiveHostSize();
      applyWindows((prev) =>
        prev.map((w) => {
          if (
            w.presentation === "single-job-detail" ||
            w.key !== key ||
            w.displayState === "minimized"
          )
            return w;
          const restoreDisplayState = w.displayState === "maximized" ? "maximized" : "normal";
          const minimizedPosition =
            w.minimizedPosition ?? getInitialMinimizedPosition(w.geometry, effectiveHost);
          const rect = getMinimizedRect(minimizedPosition, effectiveHost);
          const updated: WindowInstance = {
            ...w,
            displayState: "minimized",
            restoreDisplayState,
            minimizedPosition: { x: rect.x, y: rect.y },
          };
          savePersistedWindow(key, toPersistedState(updated));
          return updated;
        }),
      );
    },
    [applyWindows, getEffectiveHostSize],
  );

  const restore = useCallback(
    (key: WindowKey) => {
      const nextZ = allocateZIndex();
      applyWindows((prev) =>
        prev.map((w) => {
          if (w.presentation === "single-job-detail" || w.key !== key) return w;
          const nextDisplayState =
            w.displayState === "minimized" ? w.restoreDisplayState : "normal";
          const updated: WindowInstance = {
            ...w,
            displayState: nextDisplayState,
            zIndex: nextZ,
          };
          savePersistedWindow(key, toPersistedState(updated));
          return updated;
        }),
      );
    },
    [allocateZIndex, applyWindows],
  );

  const toggleMaximize = useCallback(
    (key: WindowKey) => {
      const nextZ = allocateZIndex();
      applyWindows((prev) =>
        prev.map((w) => {
          if (w.presentation === "single-job-detail" || w.key !== key) return w;
          const nextDisplayState = w.displayState === "maximized" ? "normal" : "maximized";
          const updated: WindowInstance = {
            ...w,
            displayState: nextDisplayState,
            restoreDisplayState: nextDisplayState,
            zIndex: nextZ,
          };
          savePersistedWindow(key, toPersistedState(updated));
          return updated;
        }),
      );
    },
    [allocateZIndex, applyWindows],
  );

  const setGeometry = useCallback(
    (key: WindowKey, geometry: WindowGeometry) => {
      const currentHost = hostSizeRef.current;
      const clamped =
        currentHost.width > 0 && currentHost.height > 0
          ? clampGeometry(geometry, currentHost)
          : geometry;

      applyWindows((prev) =>
        prev.map((w) => {
          if (w.presentation === "single-job-detail" || w.key !== key) return w;
          const updated: WindowInstance = {
            ...w,
            geometry: clamped,
          };
          savePersistedWindow(key, toPersistedState(updated));
          return updated;
        }),
      );
    },
    [applyWindows],
  );

  const setMinimizedPosition = useCallback(
    (key: WindowKey, position: WindowPosition) => {
      const effectiveHost = getEffectiveHostSize();
      const rect = getMinimizedRect(position, effectiveHost);
      const nextPos: WindowPosition = { x: rect.x, y: rect.y };

      applyWindows((prev) =>
        prev.map((w) => {
          if (w.presentation === "single-job-detail" || w.key !== key) return w;
          const updated: WindowInstance = {
            ...w,
            minimizedPosition: nextPos,
          };
          savePersistedWindow(key, toPersistedState(updated));
          return updated;
        }),
      );
    },
    [applyWindows, getEffectiveHostSize],
  );

  const registerSaveHandler = useCallback(
    (key: WindowKey, handler: WindowSaveHandler | null): (() => void) => {
      if (handler) {
        saveHandlersRef.current.set(key, handler);
      } else {
        saveHandlersRef.current.delete(key);
      }

      return () => {
        if (saveHandlersRef.current.get(key) === handler) {
          saveHandlersRef.current.delete(key);
        }
      };
    },
    [],
  );

  const setHostSize = useCallback((size: HostSize) => {
    const rounded: HostSize = {
      width: Math.max(0, Math.round(size.width)),
      height: Math.max(0, Math.round(size.height)),
    };

    if (
      hostSizeRef.current.width === rounded.width &&
      hostSizeRef.current.height === rounded.height
    ) {
      return;
    }

    hostSizeRef.current = rounded;
    setHostSizeState(rounded);
  }, []);

  const cancelPendingClose = useCallback(() => {
    updatePendingClose(null);
  }, [updatePendingClose]);

  const discardAndClosePending = useCallback(() => {
    const pending = pendingCloseRef.current;
    if (!pending) return;
    updatePendingClose(null);
    close(pending.key, { restoreFocus: !pending.onAfterClose });
    pending.onAfterClose?.();
  }, [close, updatePendingClose]);

  const saveAndClosePending = useCallback(async (): Promise<boolean> => {
    const pending = pendingCloseRef.current;
    if (!pending) return false;
    const handler = saveHandlersRef.current.get(pending.key);
    if (!handler) return false;

    try {
      const result = await handler();
      if (result === false) {
        return false;
      }
      updatePendingClose(null);
      close(pending.key, { restoreFocus: !pending.onAfterClose });
      pending.onAfterClose?.();
      return true;
    } catch {
      return false;
    }
  }, [close, updatePendingClose]);

  const value = useMemo<WindowsContextValue>(
    () => ({
      windows,
      isNarrow,
      hostSize,
      pendingClose,
      open,
      close,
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
    }),
    [
      windows,
      isNarrow,
      hostSize,
      pendingClose,
      open,
      close,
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
    ],
  );

  return <WindowsContext.Provider value={value}>{children}</WindowsContext.Provider>;
}

export function useWindows(): WindowsContextValue {
  const ctx = useContext(WindowsContext);
  if (!ctx) {
    throw new Error("useWindows must be used inside WindowsProvider.");
  }
  return ctx;
}
