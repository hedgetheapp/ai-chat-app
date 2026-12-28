import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelEditorControl } from "../documents/document-detail-screen";
import { type Doc, listing, visible } from "../documents/documents-api";
import { CompanionNotes } from "./companion-notes";
import { VisitedSurface } from "./thread-panels";
import type { NoteScope } from "./thread-workspace";

vi.mock("../documents/documents-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../documents/documents-api")>()),
  listing: vi.fn(),
}));
vi.mock("../documents/document-detail-screen", () => ({
  DocumentDetail: ({
    id,
    readScope,
    registerPanelControl,
  }: {
    id: string;
    readScope: { revision: number; displayAllowed?: boolean };
    registerPanelControl?: (id: string, control: PanelEditorControl | null) => void;
  }) => {
    // Fixture only: a local input represents the mounting lifetime, not a real note editor.
    const [typed, setTyped] = useState("");
    useLayoutEffect(() => {
      const clear = () => typed === "";
      registerPanelControl?.(id, { canReplace: clear, canMove: clear, movable: clear() });
    });
    useLayoutEffect(() => () => registerPanelControl?.(id, null), [id, registerPanelControl]);
    return readScope.displayAllowed === false ? null : (
      <>
        <output data-testid="detail">
          {id}:{readScope.revision}
        </output>
        <input
          aria-label="隔離fixture入力"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      </>
    );
  },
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
      <VisitedSurface visible={active}>
        <CompanionNotes scope={A} choices={ids} visible={active} onOpenCreateArea={noOp} />
      </VisitedSurface>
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
  it("未選択の更新も一覧を再読し、選択中の詳細とアンマウントを分離", async () => {
    list.mockResolvedValue([row("n", "N", "2020-01-02T00:00:00Z", "pa")]);
    const v = render(options(A, new Map()));
    await screen.findByTestId("detail");
    const n = list.mock.calls.length;
    changed("another");
    await waitFor(() => expect(list.mock.calls.length).toBe(n + 1));
    await waitFor(() => expect(screen.getByTestId("detail").textContent).toBe("n:0"));
    changed("n");
    await waitFor(() => expect(screen.getByTestId("detail").textContent).toBe("n:1"));
    expect(list.mock.calls.length).toBe(n + 2);
    v.unmount();
    changed("n");
    expect(list.mock.calls.length).toBe(n + 2);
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
  it("中央と同じピン優先/更新日時/id順・独立印・タイトル検索", async () => {
    const docs: Doc[] = [
      row("c", "C", "2026-01-03T00:00:00Z", "pa"),
      { ...row("b", "B", "2026-01-01T00:00:00Z", "pa"), is_favorite: 1 },
      { ...row("a", "A", "2026-01-01T00:00:00Z", "pa"), is_favorite: 1, is_pinned_context: 1 },
    ];
    list.mockResolvedValue(docs);
    render(options(A, new Map()));
    await screen.findByTestId("detail");
    fireEvent.click(button("ノート一覧を開く"));
    const ordered = [...document.querySelectorAll(".u21-row-title > span")].map(
      (e) => e.textContent,
    );
    expect(ordered).toEqual(visible(docs, { archived: false, query: "" }).map((r) => r.title));
    expect(
      within(screen.getByRole("button", { name: /^A/ })).getByLabelText("ピン留め"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("button", { name: /^A/ })).getByLabelText("AI参照"),
    ).toBeTruthy();
    expect(
      within(screen.getByRole("button", { name: /^B/ })).queryByLabelText("AI参照"),
    ).toBeNull();
  });
  it("未選択題の更新は一覧検索へ届くが現在の詳細に再読番号を割り当てない", async () => {
    let docs = [
      row("n", "現在", "2026-01-02T00:00:00Z", "pa"),
      row("m", "以前", "2026-01-01T00:00:00Z", "pa"),
    ];
    list.mockImplementation(async () => docs);
    render(options(A, new Map()));
    await screen.findByTestId("detail");
    const [first, second] = docs;
    if (!first || !second) throw new Error("fixture rows are required");
    docs = [first, { ...second, title: "新しい題", revision: 2, is_favorite: 1 }];
    changed("m");
    fireEvent.click(button("ノート一覧を開く"));
    await screen.findByRole("button", { name: /新しい題/ });
    expect(screen.queryByRole("button", { name: /以前/ })).toBeNull();
    expect(screen.getByTestId("detail").textContent).toBe("n:0");
  });
  it("タブ往復で訪問済みfixture DOMと入力を保持し、再一覧しない", async () => {
    list.mockResolvedValue([row("n", "N", "2026-01-01T00:00:00Z", "pa")]);
    render(<NotesTabHost ids={new Map()} />);
    expect(list).not.toHaveBeenCalled();
    fireEvent.click(button("ノート"));
    const input = (await screen.findByRole("textbox", {
      name: "隔離fixture入力",
    })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "途中" } });
    const count = list.mock.calls.length;
    fireEvent.click(button("ノート"));
    expect(screen.queryByRole("textbox", { name: "隔離fixture入力" })).toBeNull();
    fireEvent.click(button("ノート"));
    expect(screen.getByRole("textbox", { name: "隔離fixture入力" })).toBe(input);
    expect(input.value).toBe("途中");
    expect(list.mock.calls.length).toBe(count);
  });
  it("更新再読の失敗時には古い選択詳細と一覧題を表示しない", async () => {
    list
      .mockResolvedValueOnce([row("n", "PRIVATE", "2026-01-01T00:00:00Z", "pa")])
      .mockRejectedValueOnce(Error("offline"));
    render(options(A, new Map()));
    await screen.findByTestId("detail");
    changed("n");
    await screen.findByText("ノート一覧を確認できません");
    expect(screen.queryByText("PRIVATE")).toBeNull();
    expect(screen.queryByTestId("detail")).toBeNull();
  });
  it("入力保留の間は一覧の別ノートを選んでも現在のfixtureを解放しない", async () => {
    list.mockResolvedValue([
      row("n", "現在", "2026-01-02T00:00:00Z", "pa"),
      row("m", "別", "2026-01-01T00:00:00Z", "pa"),
    ]);
    render(options(A, new Map()));
    const input = (await screen.findByRole("textbox", {
      name: "隔離fixture入力",
    })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "未保存" } });
    fireEvent.click(button("ノート一覧を開く"));
    fireEvent.click(screen.getByRole("button", { name: /^別/ }));
    expect(screen.getByTestId("detail").textContent).toBe("n:0");
    expect(input.value).toBe("未保存");
    expect(screen.getByText(/保存・入力の確認/)).toBeTruthy();
  });
});
