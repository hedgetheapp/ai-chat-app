// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyProfile, type Member } from "./members-api";
import { MembersScreen } from "./members-screen";
import type { ProviderItem } from "./types";

// Use the real S5 screen and real MemberForm (including the hidden file input).
// Freeze the surrounding service state; no writes, router or network are needed.
const f = vi.hoisted(() => ({
  engine: {},
  rows: [] as Member[],
  providers: [] as ProviderItem[],
  readMember: vi.fn(),
  saveMember: vi.fn(),
  assignments: vi.fn(),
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
  member: f.readMember,
  saveMember: f.saveMember,
  useSnapshot: () => ({
    data: { list: f.rows, connections: f.providers, assignments: [], q: "", archived: false },
    loading: false,
    at: 0,
    refresh: f.refresh,
  }),
  useSessionStop: () => ({ observe: f.observe }),
  useWrite: () => ({ busy: f.busy, error: f.error, setError: f.setError, run: f.run }),
}));

vi.mock("./switch-provider-dialog", () => ({
  SwitchProviderDialog: ({ success }: { success: () => void }) => (
    <button type="button" onClick={success}>
      差し替え完了
    </button>
  ),
}));
vi.mock("./project-members-api", async (original) => ({
  ...(await original<typeof import("./project-members-api")>()),
  allAssignments: f.assignments,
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
  f.rows = [];
  f.providers = [];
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

describe("S5 close after a write", () => {
  it.each(["create", "edit", "model", "stale", "reduced", "child"] as const)(
    "finishes the %s path without discarding, then restores focus",
    async (mode) => {
      reduced = mode === "reduced";
      const provider: ProviderItem = {
        id: "p",
        provider_key: "p",
        display_name: "接続",
        adapter_type: "test",
        is_enabled: 1,
        supports_model_selection: 1,
        supports_effort_selection: 0,
        supports_custom_prompt: 0,
        supports_usage_reporting: 0,
        supports_server_session: 0,
        supports_file_injection: 0,
        supports_streaming: 0,
        observed_model_only: 0,
        capabilities_meta_json: null,
        updated_at: "2026-12-01",
        member_count: 0,
        models: [
          {
            model_slug: "m",
            display_name: "M",
            allowed_efforts_json: null,
            is_enabled: 1,
            is_default: 1,
            sort_order: 0,
          },
        ],
        jobs: { queued: 0, running: 0 },
      };
      const row: Member = {
        ...emptyProfile,
        id: "one",
        name: "既存",
        provider_id: "p",
        provider_display_name: "接続",
        updated_at: "2026-12-01",
        is_archived: 0,
        effective_settings: { model: null, effort: null, custom_prompt: null, adjustments: [] },
        rpg_level: null,
        rpg_exp: null,
        rpg_frame_tier: null,
        total_active_sec: null,
        completed_tasks_count: null,
        created_docs_count: null,
      };
      f.providers = [provider];
      f.rows = mode === "create" ? [] : [row];
      f.readMember.mockResolvedValue(mode === "stale" ? { ...row, updated_at: "later" } : row);
      f.saveMember.mockResolvedValue(row);
      f.assignments.mockResolvedValue([]);
      f.run.mockImplementation(async (operation, onError) => {
        try {
          await operation(new AbortController().signal);
        } catch (error) {
          onError(error);
        }
      });
      const discard = vi.spyOn(window, "confirm").mockReturnValue(false);
      render(<MembersScreen />);
      const opener = screen.getByRole("button", {
        name: mode === "create" ? /新規メンバー/ : "編集 ›",
      });
      await act(async () => {
        fireEvent.click(opener);
      });
      const dialog = screen.getByRole("dialog") as HTMLDialogElement;
      if (mode === "child") {
        fireEvent.click(within(dialog).getByRole("button", { name: "接続先を差し替える" }));
        expect(dialog.open).toBe(false);
        expect(animations.map((a) => a.options.duration)).toEqual([180]);
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "差し替え完了" }));
        });
        expect(dialog.isConnected).toBe(false);
        expect(animations.map((a) => a.options.duration)).toEqual([180]);
        expect(f.refresh).toHaveBeenCalledTimes(1);
        expect(discard).not.toHaveBeenCalled();
        return;
      }
      fireEvent.change(within(dialog).getByRole("textbox", { name: "名前" }), {
        target: { value: "変更" },
      });
      if (mode === "create")
        fireEvent.change(within(dialog).getByRole("combobox", { name: "接続先" }), {
          target: { value: "p" },
        });
      if (mode === "model")
        fireEvent.change(within(dialog).getByRole("combobox", { name: "既定モデル" }), {
          target: { value: "m" },
        });
      const submit = within(dialog).getByRole("button", {
        name: mode === "create" ? "作成する" : "保存する",
      });
      expect(submit).toBeEnabled();
      await act(async () => {
        fireEvent.click(submit);
      });
      expect(f.saveMember).toHaveBeenCalledTimes(mode === "stale" ? 0 : 1);
      if (mode === "stale") expect(f.refresh).not.toHaveBeenCalled();
      else expect(f.refresh).toHaveBeenCalledTimes(1);
      if (mode === "model") expect(f.assignments).toHaveBeenCalledTimes(1);
      expect(discard).not.toHaveBeenCalled();
      if (!reduced) {
        expect(animations.map((a) => a.options.duration)).toEqual([180, 140]);
        expect(dialog.open).toBe(true);
        expect(closeCalls).not.toHaveBeenCalled();
        await act(async () => {
          animations[1]!.finish();
        });
      } else expect(animations).toHaveLength(0);
      if (mode === "stale") expect(f.refresh.mock.calls).toEqual([[true]]);
      expect(closeCalls.mock.calls).toEqual([[true]]);
      expect(dialog.isConnected).toBe(false);
      expect(document.activeElement).toBe(opener);
    },
  );
});
