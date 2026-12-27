// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MembersScreen } from "./members-screen";

// Use the real S5 screen and real MemberForm (including the hidden file input).
// Freeze the surrounding service state; no writes, router or network are needed.
const f = vi.hoisted(() => ({
  engine: {},
  busy: false,
  error: undefined as { kind: string; message: string } | undefined,
  setError: vi.fn(),
  run: vi.fn(),
  refresh: vi.fn(),
  observe: vi.fn(),
}));
vi.mock("../frame", () => ({ useOutboxEngine: () => f.engine }));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
  useBlocker: () => undefined,
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("./settings-shell", () => ({
  SettingsShell: ({ children, headerAction }: { children: ReactNode; headerAction: ReactNode }) => (
    <>
      {headerAction}
      {children}
    </>
  ),
}));
vi.mock("./roles-api", async (original) => ({
  ...(await original<typeof import("./roles-api")>()),
  fetchRoles: async () => [],
}));
vi.mock("./members-api", async (original) => ({
  ...(await original<typeof import("./members-api")>()),
  useSnapshot: () => ({
    data: { list: [], connections: [], assignments: [], q: "", archived: false },
    loading: false,
    at: 0,
    refresh: f.refresh,
  }),
  useSessionStop: () => ({ observe: f.observe }),
  useWrite: () => ({ busy: f.busy, error: f.error, setError: f.setError, run: f.run }),
}));

const proto = HTMLDialogElement.prototype;
const properties = ["showModal", "close", "animate"] as const;
const saved = properties.map((key) => Object.getOwnPropertyDescriptor(proto, key));
const closeCalls = vi.fn();
let desktop = true,
  reduced = false;
let animations: { frames: Keyframe[]; options: KeyframeAnimationOptions; finish: () => void }[] =
  [];

async function open() {
  const view = render(<MembersScreen />);
  const opener = screen.getByRole("button", { name: /新規メンバー/ });
  await act(async () => {
    fireEvent.click(opener);
  });
  const dialog = screen.getByRole("dialog", { name: "新しいメンバーを作成" }) as HTMLDialogElement;
  return { view, opener, dialog, name: within(dialog).getByRole("textbox", { name: "名前" }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  animations = [];
  desktop = true;
  reduced = false;
  f.busy = false;
  f.error = undefined;
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches:
      q === "(min-width: 960px)" ? desktop : q === "(prefers-reduced-motion: reduce)" && reduced,
    media: q,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  Object.defineProperties(proto, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        closeCalls(this.isConnected);
        this.removeAttribute("open");
      },
    },
    animate: {
      configurable: true,
      value(frames: Keyframe[], options: KeyframeAnimationOptions) {
        let finish!: () => void;
        const finished = new Promise<void>((resolve) => {
          finish = resolve;
        });
        animations.push({ frames, options, finish });
        return { finished, cancel: vi.fn() };
      },
    },
  });
});
afterEach(() => {
  cleanup();
  properties.forEach((key, index) => {
    const old = saved[index];
    if (old) Object.defineProperty(proto, key, old);
    else Reflect.deleteProperty(proto, key);
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("S5 member editor", () => {
  it.each([true, false])(
    "waits for its actual exit before closing and restoring focus; desktop=%s",
    async (wide) => {
      desktop = wide;
      const { opener, dialog, name } = await open();
      expect(dialog.querySelector("input[type=file][hidden]")).not.toBeNull();
      expect(document.activeElement).toBe(name);
      const edge = {
        transform: wide ? "translateX(100%)" : "translateX(24px)",
        opacity: wide ? 1 : 0,
      };
      expect(animations[0]!.frames[0]).toEqual(edge);
      expect(animations[0]!.options.duration).toBe(180);
      fireEvent.click(within(dialog).getByRole("button", { name: "閉じる" }));
      expect(animations).toHaveLength(2);
      expect(animations[1]!.frames[1]).toEqual(edge);
      expect(animations[1]!.options.duration).toBe(140);
      fireEvent.click(within(dialog).getByRole("button", { name: "キャンセル" }));
      fireEvent(dialog, new Event("cancel", { cancelable: true }));
      expect(animations).toHaveLength(2);
      expect(dialog.open).toBe(true);
      expect(closeCalls).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(opener);
      await act(async () => {
        animations[1]!.finish();
      });
      expect(closeCalls.mock.calls).toEqual([[true]]);
      expect(dialog.isConnected).toBe(false);
      expect(document.activeElement).toBe(opener);
    },
  );
  it("does not animate when discard is declined; animates only after native cancel is confirmed", async () => {
    const { dialog, name } = await open();
    fireEvent.change(name, { target: { value: "unsaved" } });
    const confirm = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "キャンセル" }));
    expect(dialog.open).toBe(true);
    expect(animations).toHaveLength(1);
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(animations).toHaveLength(2);
    await act(async () => {
      animations[1]!.finish();
    });
    expect(closeCalls).toHaveBeenCalledTimes(1);
  });
  it("does not dismiss or start an exit while a write is busy", async () => {
    const { dialog, view } = await open();
    f.busy = true;
    view.rerender(<MembersScreen />);
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    fireEvent.click(within(dialog).getByRole("button", { name: "閉じる" }));
    expect(dialog.open).toBe(true);
    expect(animations).toHaveLength(1);
    expect(closeCalls).not.toHaveBeenCalled();
  });
  it("keeps an unknown creation outcome locked when an ordinary dismissal finishes", async () => {
    const { dialog, view } = await open();
    f.setError.mockClear();
    f.error = { kind: "creation", message: "結果は未確認" };
    view.rerender(<MembersScreen />);
    expect(within(dialog).getByRole("button", { name: "作成する" }).hasAttribute("disabled")).toBe(
      true,
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "閉じる" }));
    await act(async () => {
      animations[1]!.finish();
    });
    expect(f.run).not.toHaveBeenCalled();
    expect(f.setError).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /新規メンバー/ }).hasAttribute("disabled")).toBe(
      true,
    );
  });
  it("uses the same guarded exit for a press and click both on the backdrop", async () => {
    const { dialog } = await open();
    vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 0, 440, 800));
    fireEvent.click(dialog, { clientX: 100, clientY: 50 });
    expect(animations).toHaveLength(1);
    // Use MouseEvent's DOM coordinates even on jsdom versions without PointerEvent.
    fireEvent(dialog, new MouseEvent("pointerdown", { bubbles: true, clientX: 100, clientY: 50 }));
    fireEvent.click(dialog, { clientX: 100, clientY: 50 });
    expect(animations).toHaveLength(2);
    await act(async () => {
      animations[1]!.finish();
    });
    expect(closeCalls.mock.calls).toEqual([[true]]);
  });
  it("preserves a write error that first appears during an accepted exit", async () => {
    const { dialog, view } = await open();
    f.setError.mockClear();
    fireEvent.click(within(dialog).getByRole("button", { name: "閉じる" }));
    f.error = { kind: "creation", message: "結果は未確認" };
    view.rerender(<MembersScreen />);
    await act(async () => {
      animations[1]!.finish();
    });
    expect(f.setError).not.toHaveBeenCalled();
  });
  it("skips both animations for reduced motion and restores focus immediately", async () => {
    reduced = true;
    const { dialog, opener } = await open();
    fireEvent.click(within(dialog).getByRole("button", { name: "キャンセル" }));
    expect(animations).toHaveLength(0);
    expect(closeCalls.mock.calls).toEqual([[true]]);
    expect(document.activeElement).toBe(opener);
  });
});
