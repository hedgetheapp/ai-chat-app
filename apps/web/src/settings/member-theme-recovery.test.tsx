import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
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

function stubService(initial: "rose" | undefined) {
  let color: "rose" | null | undefined = initial;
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
