import { describe, expect, it } from "vitest";
import {
  loadPersistedWindow,
  loadPersistedWindows,
  savePersistedWindow,
  WINDOWS_STORAGE_KEY,
} from "./storage";
import type { PersistedWindowState } from "./types";

function createMemoryStorage(initial?: Record<string, string>): Storage {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("windows/storage", () => {
  it("round-trips form, geometry, and display states (normal / minimized / maximized)", () => {
    const storage = createMemoryStorage();

    const normalState: PersistedWindowState = {
      form: "floating",
      geometry: { x: 120, y: 40, width: 520, height: 480 },
      displayState: "normal",
      restoreDisplayState: "normal",
    };
    const minimizedState: PersistedWindowState = {
      form: "floating",
      geometry: { x: 80, y: 60, width: 460, height: 400 },
      displayState: "minimized",
      restoreDisplayState: "maximized",
      minimizedPosition: { x: 300, y: 20 },
    };
    const maximizedDrawerState: PersistedWindowState = {
      form: "drawer",
      geometry: { x: 400, y: 12, width: 480, height: 700 },
      displayState: "maximized",
      restoreDisplayState: "maximized",
    };

    savePersistedWindow("job:j-1", normalState, storage);
    savePersistedWindow("note:n-1", minimizedState, storage);
    savePersistedWindow("conversation:c-1", maximizedDrawerState, storage);

    expect(loadPersistedWindow("job:j-1", storage)).toEqual(normalState);
    expect(loadPersistedWindow("note:n-1", storage)).toEqual(minimizedState);
    expect(loadPersistedWindow("conversation:c-1", storage)).toEqual(maximizedDrawerState);
    expect(loadPersistedWindow("job:unknown", storage)).toBeNull();

    const all = loadPersistedWindows(storage);
    expect(Object.keys(all).sort()).toEqual(["conversation:c-1", "job:j-1", "note:n-1"]);
  });

  it("falls back to empty/default on corrupted JSON or non-object root values", () => {
    for (const raw of ["{corrupted json", "null", "[]", "123", '"hello"', "true"]) {
      const storage = createMemoryStorage({ [WINDOWS_STORAGE_KEY]: raw });
      expect(loadPersistedWindows(storage)).toEqual({});
      expect(loadPersistedWindow("job:j-1", storage)).toBeNull();
    }
  });

  it("drops malformed or type-invalid entries while keeping valid sibling entries", () => {
    const validEntry: PersistedWindowState = {
      form: "floating",
      geometry: { x: 12, y: 12, width: 420, height: 500 },
      displayState: "normal",
    };

    const storage = createMemoryStorage({
      [WINDOWS_STORAGE_KEY]: JSON.stringify({
        "job:valid": validEntry,
        "job:bad-form": {
          form: "sheet",
          geometry: { x: 12, y: 12, width: 420, height: 500 },
          displayState: "normal",
        },
        "job:bad-width": {
          form: "floating",
          geometry: { x: 12, y: 12, width: 0, height: 500 },
          displayState: "normal",
        },
        "job:bad-height": {
          form: "floating",
          geometry: { x: 12, y: 12, width: 420, height: -10 },
          displayState: "normal",
        },
        "job:bad-coords": {
          form: "floating",
          geometry: { x: "12", y: 12, width: 420, height: 500 },
          displayState: "normal",
        },
        "job:bad-display-state": {
          form: "drawer",
          geometry: { x: 12, y: 12, width: 420, height: 500 },
          displayState: "fullscreen",
        },
        "job:not-object": "broken",
        "job:bad-optional": {
          form: "floating",
          geometry: { x: 24, y: 24, width: 440, height: 360 },
          displayState: "minimized",
          restoreDisplayState: "minimized",
          minimizedPosition: { x: "bad", y: 10 },
        },
      }),
    });

    const loaded = loadPersistedWindows(storage);
    expect(loaded).toEqual({
      "job:valid": validEntry,
      "job:bad-optional": {
        form: "floating",
        geometry: { x: 24, y: 24, width: 440, height: 360 },
        displayState: "minimized",
      },
    });
    expect(loadPersistedWindow("job:bad-form", storage)).toBeNull();
    expect(loadPersistedWindow("job:bad-width", storage)).toBeNull();
  });

  it("ignores invalid state passed to savePersistedWindow and handles storage errors gracefully", () => {
    const storage = createMemoryStorage();
    savePersistedWindow(
      "job:invalid",
      {
        form: "floating",
        geometry: { x: Number.NaN, y: 0, width: 400, height: 300 },
        displayState: "normal",
      },
      storage,
    );
    expect(loadPersistedWindow("job:invalid", storage)).toBeNull();

    const throwingStorage: Storage = {
      length: 0,
      clear: () => {},
      getItem: () => {
        throw new Error("SecurityError");
      },
      key: () => null,
      removeItem: () => {},
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(loadPersistedWindows(throwingStorage)).toEqual({});
    expect(() =>
      savePersistedWindow(
        "job:j-1",
        {
          form: "drawer",
          geometry: { x: 12, y: 12, width: 420, height: 400 },
          displayState: "normal",
        },
        throwingStorage,
      ),
    ).not.toThrow();
  });
});
