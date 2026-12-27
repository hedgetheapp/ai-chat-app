import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { MembersScreen } from "./members-screen";

// The actual MembersScreen/MemberForm, request parser, useWrite, useSnapshot,
// and confirmation component run. No network/authentication or real execution.
const fixture = vi.hoisted(() => ({ engine: {} }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  useBlocker: vi.fn(),
}));
vi.mock("../frame", () => ({ useOutboxEngine: () => fixture.engine }));
vi.mock("./settings-shell", () => ({
  SettingsShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./switch-provider-dialog", () => ({ SwitchProviderDialog: () => null }));
vi.mock("../conversation/store", () => ({ conversationSessionStore: { setActiveTab: vi.fn() } }));

const stamp = "2026-12-24T00:00:00.000Z";
const changedStamp = "2026-12-24T00:00:01.000Z";
const provider = {
  id: "p",
  provider_key: "p",
  display_name: "接続",
  adapter_type: "test",
  is_enabled: 1,
  supports_model_selection: 0,
  supports_effort_selection: 0,
  supports_custom_prompt: 0,
  supports_usage_reporting: 0,
  supports_server_session: 0,
  supports_file_injection: 0,
  supports_streaming: 0,
  observed_model_only: 0,
  updated_at: stamp,
  member_count: 1,
  models: [],
  jobs: { queued: 0, running: 0 },
};

function stubService(initial: "rose" | undefined, initialAvatar?: string | null) {
  let color: "rose" | null | undefined = initial;
  let avatar: string | null | undefined = initialAvatar;
  let name = "Seat B";
  let version = stamp;
  const writes: Record<string, unknown>[] = [];
  const current = () => ({
    id: "B",
    name,
    role_title: "",
    icon_preset_id: null,
    provider_id: "p",
    provider_display_name: "接続",
    default_model: null,
    default_effort: null,
    default_custom_prompt: null,
    is_archived: 0,
    updated_at: version,
    effective_settings: { model: null, effort: null, custom_prompt: null, adjustments: [] },
    ...(color === undefined ? {} : { theme_color: color }),
    ...(avatar === undefined ? {} : { avatar_image_data: avatar }),
  });

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      if (typeof input !== "string") throw new Error("Unexpected request input");
      if (input.startsWith("/api/v1/projects?")) return Response.json({ projects: [] });
      if (input === "/api/v1/providers") return Response.json({ providers: [provider] });
      if (input.startsWith("/api/v1/members?")) return Response.json({ members: [current()] });
      if (input === "/api/v1/members/B") {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          writes.push(body);
          if (writes.length === 1 && initial === "rose") {
            // Ambiguous first response: 200 with no persisted theme field.
            color = undefined;
          } else {
            if (body.theme_color === null) color = null;
            if ("avatar_image_data" in body)
              avatar = typeof body.avatar_image_data === "string" ? body.avatar_image_data : null;
            if (typeof body.name === "string") name = body.name;
          }
          version = changedStamp;
        }
        return Response.json(current());
      }
      throw new Error("Unexpected URL in isolated test: " + input);
    }),
  );
  return {
    writes,
    readColor: (value: "rose" | null | undefined) => {
      color = value;
    },
  };
}

// Local to this suite: jsdom does not implement the native top-layer methods.
const dialogProto = HTMLDialogElement.prototype;
const methods = ["showModal", "close"] as const;
const descriptors = methods.map((key) => Object.getOwnPropertyDescriptor(dialogProto, key));
beforeAll(() => {
  for (const key of methods) {
    Object.defineProperty(dialogProto, key, {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.toggleAttribute("open", key === "showModal");
      },
    });
  }
});
afterAll(() => {
  methods.forEach((key, i) => {
    const old = descriptors[i];
    if (old) Object.defineProperty(dialogProto, key, old);
    else Reflect.deleteProperty(dialogProto, key);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fixture.engine = {};
});

async function openEditor() {
  render(<MembersScreen />);
  // Integration: G8 added the " ›" affordance to the member row action.
  const edit = await screen.findByRole("button", { name: "編集 ›" });
  await waitFor(() => expect(edit).toBeEnabled());
  fireEvent.click(edit);
  return screen.getByRole("button", { name: "保存する" });
}

async function confirmLatest() {
  fireEvent.click(screen.getByRole("button", { name: "最新状態を確認する" }));
  const apply = await screen.findByRole("button", { name: "確認した対象の状態を反映" });
  await waitFor(() => expect(apply).toBeEnabled());
  fireEvent.click(apply);
}

for (const laterValue of [null, "rose"] as const) {
  it(`R3: ambiguous reset keeps the null intent until explicit later value ${String(laterValue)}`, async () => {
    const service = stubService("rose");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const save = await openEditor();
    fireEvent.click(screen.getByRole("radio", { name: /自動/ }));
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await screen.findByRole("button", { name: "最新状態を確認する" });
    expect(service.writes).toEqual([{ theme_color: null }]);
    expect(save).toBeDisabled();

    await confirmLatest(); // GET and matching list omit color, not null.
    await screen.findByText("自動へ戻す変更は未確認です。再送せず、最新状態を再確認してください。");
    expect(screen.getByRole("radio", { name: /自動/ })).toBeChecked();
    expect(screen.getByRole("button", { name: "保存する" })).toBeDisabled();
    expect(service.writes).toHaveLength(1);

    service.readColor(laterValue);
    await confirmLatest();
    if (laterValue === null) {
      await screen.findByText("現在は希望した状態です。再送はしていません。");
      expect(screen.queryByRole("button", { name: "保存する" })).toBeNull();
      expect(service.writes).toHaveLength(1);
    } else {
      await waitFor(() => expect(screen.getByRole("button", { name: "保存する" })).toBeEnabled());
      expect(screen.getByRole("radio", { name: /自動/ })).toBeChecked();
      expect(service.writes).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "保存する" }));
      await screen.findByText("メンバーを保存しました");
      expect(service.writes).toEqual([{ theme_color: null }, { theme_color: null }]);
    }
  });
}

it("R3: legacy color-omitting response plus name-only edit sends no invented color", async () => {
  const service = stubService(undefined);
  const save = await openEditor();
  expect(save).toBeDisabled();
  expect(screen.getByRole("radio", { name: /自動/ })).toBeChecked();
  // Temporarily selecting a color then choosing automatic restores the original unknown.
  fireEvent.click(screen.getByRole("radio", { name: "ローズ" }));
  fireEvent.click(screen.getByRole("radio", { name: /自動/ }));
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByRole("textbox", { name: "名前" }), { target: { value: "Renamed" } });
  fireEvent.click(save);
  await screen.findByText("メンバーを保存しました");
  expect(service.writes).toEqual([{ name: "Renamed" }]);
});

function stubDeferredAvatarDecode() {
  const pending = new Map<string, () => void>();
  const urlByFile = new WeakMap<File, string>();
  const dataUrlBySrc = new Map<string, string>();
  let drawnSrc = "";
  let nextId = 0;

  const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn((file: Blob) => {
      const url = `blob:avatar-${++nextId}`;
      if (file instanceof File) {
        urlByFile.set(file, url);
        dataUrlBySrc.set(url, `data:image/webp;base64,${btoa(file.name)}`);
      }
      return url;
    }),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  const restoreUrl = () => {
    if (originalCreate) Object.defineProperty(URL, "createObjectURL", originalCreate);
    else Reflect.deleteProperty(URL, "createObjectURL");
    if (originalRevoke) Object.defineProperty(URL, "revokeObjectURL", originalRevoke);
    else Reflect.deleteProperty(URL, "revokeObjectURL");
  };

  vi.stubGlobal(
    "Image",
    class MockImage {
      src = "";
      naturalWidth = 256;
      naturalHeight = 256;
      decode() {
        return new Promise<void>((resolve) => {
          pending.set(this.src, resolve);
        });
      }
    },
  );

  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () =>
      ({
        drawImage: (img: { src: string }) => {
          drawnSrc = img.src;
        },
      }) as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(
    () => dataUrlBySrc.get(drawnSrc) ?? "data:image/webp;base64,AAAA",
  );

  return {
    restore: restoreUrl,
    selectFile(file: File) {
      const input = document.querySelector('input[type="file"]');
      if (!(input instanceof HTMLInputElement)) throw new Error("Missing avatar file input");
      fireEvent.change(input, { target: { files: [file] } });
      const url = urlByFile.get(file);
      if (!url) throw new Error("Missing object URL for selected file");
      return {
        dataUrl: dataUrlBySrc.get(url) ?? "",
        resolve: async () => {
          await waitFor(() => expect(pending.has(url)).toBe(true));
          await act(async () => {
            pending.get(url)?.();
            await Promise.resolve();
            await Promise.resolve();
          });
        },
      };
    },
  };
}

function avatarImage() {
  return document.querySelector(".s5-avatar img") as HTMLImageElement | null;
}

it("keeps concurrent name edits when async avatar conversion completes", async () => {
  const service = stubService(undefined, null);
  const decoder = stubDeferredAvatarDecode();
  try {
    const save = await openEditor();

    const first = decoder.selectFile(new File(["img"], "first.png", { type: "image/png" }));
    fireEvent.change(screen.getByRole("textbox", { name: "名前" }), {
      target: { value: "Updated B" },
    });
    expect(screen.getByRole("textbox", { name: "名前" })).toHaveValue("Updated B");

    await first.resolve();
    await waitFor(() => expect(avatarImage()).toHaveAttribute("src", first.dataUrl));
    expect(screen.getByRole("textbox", { name: "名前" })).toHaveValue("Updated B");

    fireEvent.click(save);
    await screen.findByText("メンバーを保存しました");
    expect(service.writes).toEqual([{ name: "Updated B", avatar_image_data: first.dataUrl }]);
  } finally {
    decoder.restore();
  }
}, 15000);

it("ignores an earlier slow avatar conversion when a newer image is selected", async () => {
  stubService(undefined, null);
  const decoder = stubDeferredAvatarDecode();
  try {
    await openEditor();

    const first = decoder.selectFile(new File(["img1"], "first.png", { type: "image/png" }));
    const second = decoder.selectFile(new File(["img2"], "second.png", { type: "image/png" }));

    await second.resolve();
    await waitFor(() => expect(avatarImage()).toHaveAttribute("src", second.dataUrl));

    await first.resolve();
    expect(avatarImage()).toHaveAttribute("src", second.dataUrl);
  } finally {
    decoder.restore();
  }
}, 15000);

it("ignores an in-flight avatar conversion after the current image is deleted", async () => {
  const initialAvatar = `data:image/png;base64,${btoa("init")}`;
  stubService(undefined, initialAvatar);
  const decoder = stubDeferredAvatarDecode();
  try {
    await openEditor();
    expect(avatarImage()).toHaveAttribute("src", initialAvatar);

    const next = decoder.selectFile(new File(["img"], "next.png", { type: "image/png" }));
    fireEvent.click(screen.getByRole("button", { name: "削除" }));
    expect(avatarImage()).toBeNull();

    await next.resolve();
    expect(avatarImage()).toBeNull();
  } finally {
    decoder.restore();
  }
}, 15000);

it("blocks saving while async avatar conversion is pending and saves both name and avatar after resolve", async () => {
  const service = stubService(undefined, null);
  const decoder = stubDeferredAvatarDecode();
  try {
    const save = await openEditor();

    fireEvent.change(screen.getByRole("textbox", { name: "名前" }), {
      target: { value: "Renamed B" },
    });
    await waitFor(() => expect(save).toBeEnabled());

    const next = decoder.selectFile(new File(["img"], "next.png", { type: "image/png" }));
    expect(save).toBeDisabled();

    fireEvent.click(save);
    const form = save.closest("form");
    if (form) fireEvent.submit(form);
    expect(service.writes).toEqual([]);

    await next.resolve();
    await waitFor(() => expect(avatarImage()).toHaveAttribute("src", next.dataUrl));
    expect(save).toBeEnabled();

    fireEvent.click(save);
    await screen.findByText("メンバーを保存しました");
    expect(service.writes).toEqual([{ name: "Renamed B", avatar_image_data: next.dataUrl }]);
  } finally {
    decoder.restore();
  }
}, 15000);

it("clears pending state when deleting an existing avatar during conversion and ignores the late result", async () => {
  const initialAvatar = `data:image/png;base64,${btoa("init")}`;
  const service = stubService(undefined, initialAvatar);
  const decoder = stubDeferredAvatarDecode();
  try {
    const save = await openEditor();
    expect(avatarImage()).toHaveAttribute("src", initialAvatar);

    fireEvent.change(screen.getByRole("textbox", { name: "名前" }), {
      target: { value: "Renamed B" },
    });
    await waitFor(() => expect(save).toBeEnabled());

    const next = decoder.selectFile(new File(["img"], "next.png", { type: "image/png" }));
    expect(save).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "削除" }));
    expect(avatarImage()).toBeNull();
    expect(save).toBeEnabled();

    fireEvent.click(save);
    await screen.findByText("メンバーを保存しました");
    expect(service.writes).toEqual([{ name: "Renamed B", avatar_image_data: null }]);

    await next.resolve();
    expect(avatarImage()).toBeNull();

    const reopen = await screen.findByRole("button", { name: "編集 ›" });
    await waitFor(() => expect(reopen).toBeEnabled());
    fireEvent.click(reopen);
    expect(avatarImage()).toBeNull();
    expect(screen.getByRole("textbox", { name: "名前" })).toHaveValue("Renamed B");
  } finally {
    decoder.restore();
  }
}, 15000);
