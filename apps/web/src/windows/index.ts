export { CloseConfirmDialog, type CloseConfirmDialogProps } from "./close-confirm-dialog";
export {
  DemoJobContent,
  type DemoJobContentProps,
  DemoNoteContent,
  type DemoNoteContentProps,
} from "./demo-content";
export {
  FLOATING_PANEL_CLASS,
  FloatingResizeHandles,
  type FloatingResizeHandlesProps,
  FloatingWindowHeader,
  type FloatingWindowHeaderProps,
  getFloatingPanelStyle,
} from "./floating-window";
export {
  clampGeometry,
  computeDefaultFloatingWidth,
  getInitialFloatingGeometry,
  getInitialMinimizedPosition,
  getMaximizedGeometry,
  getMinimizedRect,
  isHostSmallerThanMin,
  moveGeometry,
  resizeGeometry,
  WINDOW_DRAWER_WIDTH,
  WINDOW_FLOATING_DEFAULT_WIDTH_MAX,
  WINDOW_FLOATING_DEFAULT_WIDTH_MIN,
  WINDOW_FLOATING_DEFAULT_WIDTH_VW_RATIO,
  WINDOW_FLOATING_MIN_HEIGHT,
  WINDOW_FLOATING_MIN_WIDTH,
  WINDOW_MINIMIZED_HEIGHT,
  WINDOW_MINIMIZED_WIDTH,
  WINDOW_TITLEBAR_HEIGHT,
  WINDOW_VIEWPORT_MARGIN,
} from "./geometry";
export {
  loadPersistedWindow,
  loadPersistedWindows,
  savePersistedWindow,
  WINDOWS_STORAGE_KEY,
} from "./storage";
export {
  type EffectiveWindowForm,
  findFrontmostWindow,
  type HostSize,
  type OpenWindowOptions,
  type PendingCloseRequest,
  type PersistedWindowState,
  type ResizeDirection,
  type RestorableDisplayState,
  toWindowDirtyId,
  toWindowKey,
  type WindowContentProps,
  type WindowDisplayState,
  type WindowForm,
  type WindowGeometry,
  type WindowInstance,
  type WindowKey,
  type WindowPosition,
  type WindowSaveHandler,
  type WindowTarget,
  type WindowTargetKind,
} from "./types";
export {
  DRAWER_BACKDROP_Z_INDEX,
  DRAWER_PANEL_CLASS,
  DRAWER_PANEL_Z_INDEX,
  WindowDrawerBackdrop,
  WindowDrawerHeader,
  type WindowDrawerHeaderProps,
} from "./window-drawer";
export { WindowHost } from "./window-host";
export {
  SHEET_PANEL_CLASS,
  SHEET_PANEL_Z_INDEX,
  WindowSheetHeader,
  type WindowSheetHeaderProps,
} from "./window-sheet";
export {
  type CloseWindowOptions,
  useWindows,
  type WindowsContextValue,
  WindowsProvider,
  type WindowsProviderProps,
} from "./windows-context";
