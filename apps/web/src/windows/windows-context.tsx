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

function findTopmostWindow(windows: readonly WindowInstance[]): WindowInstance | null {
  let top: WindowInstance | null = null;
  for (const win of windows) {
    if (!top || win.zIndex > top.zIndex) {
      top = win;
    }
  }
  return top;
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
  const windowsRef = useRef<readonly WindowInstance[]>(windows);
  windowsRef.current = windows;

  const [isNarrow, setIsNarrow] = useState<boolean>(getInitialIsNarrow);
  const isNarrowRef = useRef<boolean>(isNarrow);
  isNarrowRef.current = isNarrow;

  const [hostSize, setHostSizeState] = useState<HostSize>({ width: 0, height: 0 });
  const hostSizeRef = useRef<HostSize>(hostSize);
  hostSizeRef.current = hostSize;

  const [pendingClose, setPendingClose] = useState<PendingCloseRequest | null>(null);
  const pendingCloseRef = useRef<PendingCloseRequest | null>(pendingClose);
  pendingCloseRef.current = pendingClose;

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

  const close = useCallback((key: WindowKey, options?: CloseWindowOptions) => {
    const target = windowsRef.current.find((w) => w.key === key);
    if (!target) return;

    const shouldRestoreFocus = options?.restoreFocus !== false;
    const opener = target.openerElement;

    setWindows((prev) => prev.filter((w) => w.key !== key));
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
  }, []);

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

      setPendingClose({
        key,
        title: target.title,
        hasSaveHandler: saveHandlersRef.current.has(key),
        onAfterClose,
      });
    },
    [close],
  );

  const bringToFront = useCallback(
    (key: WindowKey) => {
      setWindows((prev) => {
        const target = prev.find((w) => w.key === key);
        if (!target) return prev;
        const nextZ = allocateZIndex();
        return prev.map((w) => (w.key === key ? { ...w, zIndex: nextZ } : w));
      });
    },
    [allocateZIndex],
  );

  const open = useCallback(
    (options: OpenWindowOptions): WindowKey => {
      const key = toWindowKey(options.target);
      const openerElement =
        options.triggerElement !== undefined
          ? options.triggerElement
          : typeof document !== "undefined" && document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;

      const existing = windowsRef.current.find((w) => w.key === key);
      if (existing) {
        const focusAndRestoreExisting = () => {
          const nextZ = allocateZIndex();
          setWindows((prev) =>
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
          const top = findTopmostWindow(windowsRef.current);
          if (top && top.key !== key) {
            requestClose(top.key, focusAndRestoreExisting);
            return key;
          }
        }

        focusAndRestoreExisting();
        return key;
      }

      const persisted = loadPersistedWindow(key);
      const effectiveHost = getEffectiveHostSize();
      const form: WindowForm = persisted?.form ?? options.initialForm ?? "drawer";
      const displayState = persisted?.displayState ?? "normal";
      const restoreDisplayState =
        persisted?.restoreDisplayState ?? (displayState === "maximized" ? "maximized" : "normal");

      const baseGeometry = persisted?.geometry
        ? hostSizeRef.current.width > 0 && hostSizeRef.current.height > 0
          ? clampGeometry(persisted.geometry, hostSizeRef.current)
          : persisted.geometry
        : getInitialFloatingGeometry(effectiveHost);

      const minimizedPosition = persisted?.minimizedPosition
        ? (() => {
            const rect = getMinimizedRect(persisted.minimizedPosition, effectiveHost);
            return { x: rect.x, y: rect.y };
          })()
        : null;

      const insertWindow = () => {
        const nextZ = allocateZIndex();
        const instance: WindowInstance = {
          key,
          target: options.target,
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
        setWindows((prev) => {
          if (prev.some((w) => w.key === key)) {
            return prev.map((w) => (w.key === key ? instance : w));
          }
          return [...prev, instance];
        });
        savePersistedWindow(key, toPersistedState(instance));
      };

      if (isNarrowRef.current) {
        const top = findTopmostWindow(windowsRef.current);
        if (top && top.key !== key) {
          requestClose(top.key, insertWindow);
          return key;
        }
        insertWindow();
        return key;
      }

      if (form === "drawer") {
        const existingDrawer = windowsRef.current.find((w) => w.form === "drawer" && w.key !== key);
        if (existingDrawer) {
          requestClose(existingDrawer.key, insertWindow);
          return key;
        }
      }

      insertWindow();
      return key;
    },
    [allocateZIndex, getEffectiveHostSize, requestClose],
  );

  const switchForm = useCallback(
    (key: WindowKey, nextForm: WindowForm) => {
      const target = windowsRef.current.find((w) => w.key === key);
      if (!target || target.form === nextForm) return;

      const applySwitch = () => {
        const nextZ = allocateZIndex();
        const currentHost = hostSizeRef.current;
        setWindows((prev) =>
          prev.map((w) => {
            if (w.key !== key) return w;
            const clampedGeometry =
              currentHost.width > 0 && currentHost.height > 0
                ? clampGeometry(w.geometry, currentHost)
                : w.geometry;
            const nextDisplayState =
              nextForm === "floating" && w.displayState === "minimized"
                ? w.restoreDisplayState
                : w.displayState;
            const updated: WindowInstance = {
              ...w,
              form: nextForm,
              geometry: clampedGeometry,
              displayState: nextDisplayState,
              zIndex: nextZ,
            };
            savePersistedWindow(key, toPersistedState(updated));
            return updated;
          }),
        );
      };

      if (nextForm === "drawer") {
        const existingDrawer = windowsRef.current.find((w) => w.form === "drawer" && w.key !== key);
        if (existingDrawer) {
          requestClose(existingDrawer.key, applySwitch);
          return;
        }
      }

      applySwitch();
    },
    [allocateZIndex, requestClose],
  );

  const minimize = useCallback(
    (key: WindowKey) => {
      const effectiveHost = getEffectiveHostSize();
      setWindows((prev) =>
        prev.map((w) => {
          if (w.key !== key || w.displayState === "minimized") return w;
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
    [getEffectiveHostSize],
  );

  const restore = useCallback(
    (key: WindowKey) => {
      const nextZ = allocateZIndex();
      setWindows((prev) =>
        prev.map((w) => {
          if (w.key !== key) return w;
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
    [allocateZIndex],
  );

  const toggleMaximize = useCallback(
    (key: WindowKey) => {
      const nextZ = allocateZIndex();
      setWindows((prev) =>
        prev.map((w) => {
          if (w.key !== key) return w;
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
    [allocateZIndex],
  );

  const setGeometry = useCallback((key: WindowKey, geometry: WindowGeometry) => {
    const currentHost = hostSizeRef.current;
    const clamped =
      currentHost.width > 0 && currentHost.height > 0
        ? clampGeometry(geometry, currentHost)
        : geometry;

    setWindows((prev) =>
      prev.map((w) => {
        if (w.key !== key) return w;
        const updated: WindowInstance = {
          ...w,
          geometry: clamped,
        };
        savePersistedWindow(key, toPersistedState(updated));
        return updated;
      }),
    );
  }, []);

  const setMinimizedPosition = useCallback(
    (key: WindowKey, position: WindowPosition) => {
      const effectiveHost = getEffectiveHostSize();
      const rect = getMinimizedRect(position, effectiveHost);
      const nextPos: WindowPosition = { x: rect.x, y: rect.y };

      setWindows((prev) =>
        prev.map((w) => {
          if (w.key !== key) return w;
          const updated: WindowInstance = {
            ...w,
            minimizedPosition: nextPos,
          };
          savePersistedWindow(key, toPersistedState(updated));
          return updated;
        }),
      );
    },
    [getEffectiveHostSize],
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

    setHostSizeState(rounded);

    if (rounded.width <= 0 || rounded.height <= 0) {
      return;
    }

    setWindows((prev) => {
      if (prev.length === 0) return prev;
      let changed = false;
      const next = prev.map((w) => {
        const clampedGeo = clampGeometry(w.geometry, rounded);
        const nextMinPos = w.minimizedPosition
          ? (() => {
              const r = getMinimizedRect(w.minimizedPosition, rounded);
              return { x: r.x, y: r.y };
            })()
          : null;

        const geoChanged =
          clampedGeo.x !== w.geometry.x ||
          clampedGeo.y !== w.geometry.y ||
          clampedGeo.width !== w.geometry.width ||
          clampedGeo.height !== w.geometry.height;
        const minChanged =
          nextMinPos !== null &&
          w.minimizedPosition !== null &&
          (nextMinPos.x !== w.minimizedPosition.x || nextMinPos.y !== w.minimizedPosition.y);

        if (!geoChanged && !minChanged) {
          return w;
        }
        changed = true;
        return {
          ...w,
          geometry: clampedGeo,
          minimizedPosition: nextMinPos,
        };
      });
      return changed ? next : prev;
    });
  }, []);

  const cancelPendingClose = useCallback(() => {
    setPendingClose(null);
  }, []);

  const discardAndClosePending = useCallback(() => {
    const pending = pendingCloseRef.current;
    if (!pending) return;
    setPendingClose(null);
    close(pending.key, { restoreFocus: !pending.onAfterClose });
    pending.onAfterClose?.();
  }, [close]);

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
      setPendingClose(null);
      close(pending.key, { restoreFocus: !pending.onAfterClose });
      pending.onAfterClose?.();
      return true;
    } catch {
      return false;
    }
  }, [close]);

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
