import type {
  PersistedWindowState,
  RestorableDisplayState,
  WindowDisplayState,
  WindowForm,
  WindowGeometry,
  WindowKey,
  WindowPosition,
} from "./types";

export const WINDOWS_STORAGE_KEY = "ai-chat-app:windows:v1";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWindowForm(value: unknown): value is WindowForm {
  return value === "drawer" || value === "floating";
}

function isWindowDisplayState(value: unknown): value is WindowDisplayState {
  return value === "normal" || value === "minimized" || value === "maximized";
}

function isRestorableDisplayState(value: unknown): value is RestorableDisplayState {
  return value === "normal" || value === "maximized";
}

function isValidGeometry(value: unknown): value is WindowGeometry {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.x === "number" &&
    Number.isFinite(value.x) &&
    typeof value.y === "number" &&
    Number.isFinite(value.y) &&
    typeof value.width === "number" &&
    Number.isFinite(value.width) &&
    value.width > 0 &&
    typeof value.height === "number" &&
    Number.isFinite(value.height) &&
    value.height > 0
  );
}

function isValidPosition(value: unknown): value is WindowPosition {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.x === "number" &&
    Number.isFinite(value.x) &&
    typeof value.y === "number" &&
    Number.isFinite(value.y)
  );
}

function parsePersistedEntry(raw: unknown): PersistedWindowState | null {
  if (!isPlainRecord(raw)) return null;
  if (!isWindowForm(raw.form)) return null;
  if (!isValidGeometry(raw.geometry)) return null;
  if (!isWindowDisplayState(raw.displayState)) return null;

  const restoreDisplayState = isRestorableDisplayState(raw.restoreDisplayState)
    ? raw.restoreDisplayState
    : undefined;
  const minimizedPosition = isValidPosition(raw.minimizedPosition)
    ? { x: raw.minimizedPosition.x, y: raw.minimizedPosition.y }
    : undefined;

  return {
    form: raw.form,
    geometry: {
      x: raw.geometry.x,
      y: raw.geometry.y,
      width: raw.geometry.width,
      height: raw.geometry.height,
    },
    displayState: raw.displayState,
    ...(restoreDisplayState ? { restoreDisplayState } : {}),
    ...(minimizedPosition ? { minimizedPosition } : {}),
  };
}

function resolveStorage(storage?: Storage): Storage | null {
  if (storage) return storage;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * localStorage から全対象の表示形・形状を読み込む。
 * 破損・型不正のデータは無効として除外する。
 */
export function loadPersistedWindows(storage?: Storage): Record<string, PersistedWindowState> {
  const targetStorage = resolveStorage(storage);
  if (!targetStorage) return {};

  try {
    const raw = targetStorage.getItem(WINDOWS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return {};

    const result: Record<string, PersistedWindowState> = {};
    for (const [key, entry] of Object.entries(parsed)) {
      const valid = parsePersistedEntry(entry);
      if (valid) {
        result[key] = valid;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * 指定対象キーの保存済み表示形・形状を取得する。なければ null。
 */
export function loadPersistedWindow(
  key: WindowKey,
  storage?: Storage,
): PersistedWindowState | null {
  const all = loadPersistedWindows(storage);
  return all[key] ?? null;
}

/**
 * 指定対象キーの表示形・形状を localStorage へ保存する。
 */
export function savePersistedWindow(
  key: WindowKey,
  state: PersistedWindowState,
  storage?: Storage,
): void {
  const targetStorage = resolveStorage(storage);
  if (!targetStorage) return;

  const valid = parsePersistedEntry(state);
  if (!valid) return;

  try {
    const current = loadPersistedWindows(targetStorage);
    const next: Record<string, PersistedWindowState> = {
      ...current,
      [key]: valid,
    };
    targetStorage.setItem(WINDOWS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ストレージ容量超過・プライベートモード等の例外は黙殺し画面操作を止めない
  }
}
