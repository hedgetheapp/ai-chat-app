import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Doc, listing } from "../documents/documents-api";
import { CompanionNotes } from "./companion-notes";
import type { NoteScope } from "./thread-workspace";

vi.mock("../documents/documents-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../documents/documents-api")>()),
  listing: vi.fn(),
}));
vi.mock("../documents/document-detail-screen", () => ({
  DocumentDetail: ({ id, readScope }: { id: string; readScope: { revision: number } }) => (
    <output data-testid="detail">
      {id}:{readScope.revision}
    </output>
  ),
}));
const list = vi.mocked(listing);
const row = (id: string, title: string, day: string, project: string | null): Doc => ({
  id,
  title,
  project_id: project,
  doc_kind: project === null ? "standalone" : "project_note",
  doc_status: "canonical",
  updated_at: day,
  created_at: day,
  content_md: "",
  is_favorite: 0,
  is_pinned_context: 0,
  revision: 1,
  base_document_id: null,
  base_document_revision: null,
  author: {
    type: "user",
    member_id: null,
    display_name: null,
    model_snapshot: null,
    effort_snapshot: null,
  },
});
const A: NoteScope = { conversation: "ca", project: "pa", locked: false };
const B: NoteScope = { conversation: "cb", project: "pb", locked: false };
const main: NoteScope = { conversation: "main", project: null, locked: false };
const noOp = () => {};
const options = (s: NoteScope | null, m: Map<string, string>) => (
  <CompanionNotes scope={s} choices={m} onOpenCreateArea={noOp} />
);
const changed = (id: string) =>
  act(() => {
    window.dispatchEvent(new CustomEvent("notes:document-updated", { detail: { id } }));
  });
const button = (label: string) => screen.getByRole("button", { name: label });
function NotesTabHost({ ids }: { ids: Map<string, string> }) {
  const [active, set] = useState(false);
  return (
    <>
      <button type="button" onClick={() => set(!active)}>
        ノート
      </button>
      {active && options(A, ids)}
    </>
  );
}

beforeEach(() => {
  list.mockReset();
});
afterEach(cleanup);
describe("普通ノートのコンパニオン", () => {
  it("所属未確認では取得せず、メインの明示nullだけが未所属を読む", async () => {
    list.mockResolvedValue([]);
    const ids = new Map<string, string>();
    const view = render(options(null, ids));
    expect(list).not.toHaveBeenCalled();
    view.rerender(options(main, ids));
    await screen.findByText("この所属に通常ノートはありません");
    expect(list).toHaveBeenCalledWith(null, false, expect.anything());
  });
  it("最新を開き、検索・選択・閉鎖後のフォーカス・会話ごとの再選択", async () => {
    list.mockImplementation(async (p) => [
      row("old-" + p, "旧-" + p, "2020-01-01T00:00:00Z", p),
      row("new-" + p, "新-" + p, "2020-01-02T00:00:00Z", p),
    ]);
    const ids = new Map<string, string>();
    const view = render(options(A, ids));
    expect((await screen.findByTestId("detail")).textContent).toBe("new-pa:0");
    fireEvent.click(button("ノート一覧を開く"));
    const dlg = screen.getByRole("dialog");
    fireEvent.change(within(dlg).getByRole("textbox"), { target: { value: "旧" } });
    expect(within(dlg).queryByRole("button", { name: /新-pa/ })).toBeNull();
    fireEvent.click(within(dlg).getByRole("button", { name: /旧-pa/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(button("ノート一覧を開く"));
    expect(screen.getByTestId("detail").textContent).toBe("old-pa:0");
    view.rerender(options(B, ids));
    expect((await screen.findByTestId("detail")).textContent).toBe("new-pb:0");
    view.rerender(options(A, ids));
    expect((await screen.findByTestId("detail")).textContent).toBe("old-pa:0");
  });
  it("現在のIDのイベントだけを再読し、アンマウント後は何も取得しない", async () => {
    list.mockResolvedValue([row("n", "N", "2020-01-02T00:00:00Z", "pa")]);
    const v = render(options(A, new Map()));
    await screen.findByTestId("detail");
    const n = list.mock.calls.length;
    changed("another");
    expect(list.mock.calls.length).toBe(n);
    changed("n");
    await waitFor(() => expect(screen.getByTestId("detail").textContent).toBe("n:1"));
    expect(list.mock.calls.length).toBe(n + 1);
    v.unmount();
    changed("n");
    expect(list.mock.calls.length).toBe(n + 1);
  });
  it("遅着した旧会話のデータは表示せず、取得失敗と空を別表示", async () => {
    let late!: (v: Doc[]) => void;
    list
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            late = resolve;
          }),
      )
      .mockRejectedValueOnce(Error("offline"));
    const ids = new Map<string, string>();
    const v = render(options(A, ids));
    v.rerender(options(B, ids));
    await screen.findByText("ノート一覧を確認できません");
    await act(async () => late([row("private", "private", "2020-01-01", "pa")]));
    expect(screen.queryByText("private")).toBeNull();
    expect(screen.queryByText("この所属に通常ノートはありません")).toBeNull();
  });
  it("タブが選ばれて初めて読み、Escapeでドロワーを閉じる", async () => {
    list.mockResolvedValue([]);
    const ids = new Map<string, string>();
    render(<NotesTabHost ids={ids} />);
    expect(list).not.toHaveBeenCalled();
    fireEvent.click(button("ノート"));
    await screen.findByText("この所属に通常ノートはありません");
    fireEvent.click(button("ノート一覧を開く"));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(button("ノート一覧を開く"));
  });
});
