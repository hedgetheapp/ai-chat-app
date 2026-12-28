import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RolesScreen } from "./roles-screen";

// Layout only: exercise the production snapshot, write, parsing and hold logic.
// All HTTP responses are fixtures. No router, real settings service or writes.
vi.mock("./settings-shell", () => ({
  SettingsShell: ({
    headerAction,
    children,
  }: {
    headerAction?: ReactNode;
    children: ReactNode;
  }) => (
    <>
      {headerAction}
      {children}
    </>
  ),
}));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockRoles(read: () => Promise<Response>, create?: () => Promise<Response>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url, "https://unit.test").pathname;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (path === "/api/v1/roles" && method === "GET") return read();
    if (path === "/api/v1/roles" && method === "POST" && create) return create();
    throw new Error("Unexpected mock request: " + method + " " + path);
  });
}

const reloadName = "最新の一覧を取得";
const resumeName = /最新一覧を確認したので編集再開/;
const emptyList = "登録済みの役割はありません。";

describe("RolesScreen: 再取得の入口", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("正常な一覧が表示された後は再取得ボタンを表示しない", async () => {
    mockRoles(async () => json({ roles: [] }));
    render(<RolesScreen />);
    expect(await screen.findByText(emptyList)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: reloadName })).not.toBeInTheDocument();
  });

  it("一覧の取得エラーでは再試行でき、正常に回復するとボタンは消える", async () => {
    const read = vi.fn(async () => json({ roles: [] })).mockResolvedValueOnce(json({}, 503));
    mockRoles(read);
    render(<RolesScreen />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    const reload = screen.getByRole("button", { name: reloadName });
    expect(reload).toBeEnabled();
    fireEvent.click(reload);
    expect(await screen.findByText(emptyList)).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: reloadName })).not.toBeInTheDocument();
  });

  it("書き込みの応答不明では再取得と観測を経て本人が編集再開するまで保留する", async () => {
    let resolveRead!: (response: Response) => void;
    const nextRead = new Promise<Response>((resolve) => {
      resolveRead = resolve;
    });
    const read = vi
      .fn(async () => json({ roles: [] }))
      .mockResolvedValueOnce(json({ roles: [] }))
      .mockImplementationOnce(() => nextRead);
    const create = vi.fn(async (): Promise<Response> => {
      throw new TypeError("network error");
    });
    mockRoles(read, create);
    render(<RolesScreen />);
    await screen.findByText(emptyList);
    fireEvent.click(screen.getByRole("button", { name: "+ 新規追加" }));
    fireEvent.change(screen.getByLabelText("役割名（必須）"), { target: { value: "確認用" } });
    fireEvent.click(screen.getByRole("button", { name: "作成する" }));

    const resume = await screen.findByRole("button", { name: resumeName });
    expect(resume).toBeDisabled();
    const reload = screen.getByRole("button", { name: reloadName });
    expect(reload).toBeEnabled();
    fireEvent.click(reload);
    expect(await screen.findByRole("button", { name: "取得中…" })).toBeDisabled();
    expect(resume).toBeDisabled();
    resolveRead(json({ roles: [] }));
    await waitFor(() => expect(resume).toBeEnabled());
    expect(screen.getByRole("button", { name: reloadName })).toBeEnabled();
    fireEvent.click(resume);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: resumeName })).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole("button", { name: reloadName })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ 新規追加" })).toBeEnabled();
    expect(read).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(1);
  });
});
