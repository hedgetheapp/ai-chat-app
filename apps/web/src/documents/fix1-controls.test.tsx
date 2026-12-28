/** Component regressions: real view/state hooks, mocked route boundary and document reads/writes. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DocumentList } from "./document-list-screen";
import type { Doc } from "./documents-api";
import { LinkDialog } from "./link-dialog";
import { RelatedTasks } from "./related-tasks";
import { Feedback } from "./resource";
import { RevisionReviewRoute } from "./revision-review-screen";
import { approvalNotices } from "./revision-state";

const api = vi.hoisted(() => ({
  comparison: vi.fn(),
  approve: vi.fn(),
  detail: vi.fn(),
  relatedTasks: vi.fn(),
  noteLinks: vi.fn(),
  changeLink: vi.fn(),
  navigate: vi.fn(),
  taskCandidates: vi.fn(),
  listing: vi.fn(),
  members: vi.fn(),
  createLinkedNote: vi.fn(),
  linkedRequest: vi.fn(),
}));
vi.mock("./documents-api", () => ({
  ...api,
  visible: (rows: Doc[]) => rows,
  excerpt: () => "",
  kindNames: { standalone: "未所属ノート" },
  operationId: () => "operation",
  authorText: () => "本人",
  noteAuthor: () => "本人",
  formatNoteDateTime: (iso: string) => iso,
  changes: () => ({}),
  write: vi.fn(),
  setFavorite: vi.fn(),
  createDocumentListUpdates: () => ({
    read: (load: () => unknown) => load(),
    listen: () => () => {},
  }),
  docPath: (id: string) => id,
  statusNames: { canonical: "正本", proposal: "提案", draft: "下書き", archived: "アーカイブ" },
}));
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => "document-n",
  useSearch: () => ({}),
  useParams: () => ({ documentId: "r" }),
  useNavigate: () => api.navigate,
  useBlocker: () => {},
  Link: ({ children, params }: { children: ReactNode; params?: { documentId?: string } }) => (
    <a href={params?.documentId ? "/documents/" + params.documentId : "/"}>{children}</a>
  ),
}));
vi.mock("./document-create-form", () => ({ CreateForm: () => null }));
vi.mock("./use-open-note", () => ({ useOpenNote: () => vi.fn() }));
vi.mock("../frame/projects-context", () => ({
  useProjects: () => ({ projects: [], isLoading: false, error: false }),
}));
vi.mock("../components/time", () => ({
  FullDateTime: ({ value }: { value: string }) => <time>{value}</time>,
  AbsoluteDate: () => null,
}));
vi.mock("../components/markdown", () => ({ Markdown: () => null }));
vi.mock("../tasks/api", () => ({
  members: api.members,
  Refusal: class extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      readonly current: unknown,
    ) {
      super(code);
    }
  },
}));
vi.mock("../board/open-job-detail", () => ({ useOpenJobDetail: () => vi.fn() }));
vi.mock("../tasks/link-count", () => ({ invalidateLinkCount: () => {} }));
vi.mock("../tasks/store", () => ({ tasks: { floor: () => {}, refresh: () => {} } }));
vi.mock("./document-actions", () => ({
  Dialog: ({ children, title }: { children: ReactNode; title: string }) => (
    <section role="dialog" aria-label={title}>
      {children}
    </section>
  ),
}));
const doc = (id: string, status: Doc["doc_status"] = "draft"): Doc => ({
  id,
  project_id: null,
  doc_kind: "standalone",
  title: id,
  content_md: "same",
  doc_status: status,
  is_pinned_context: 0,
  is_favorite: 0,
  revision: 1,
  created_at: "2025-11-01",
  updated_at: "2026-01-02",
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
const pair = () => ({
  proposal: {
    ...doc("r", "proposal"),
    title: "同じ",
    base_document_id: "b",
    base_document_revision: 1,
  },
  base: { ...doc("b", "canonical"), title: "同じ", is_pinned_context: 1 },
});
const task = {
  id: "task",
  title: "対象タスク",
  owner_type: "user" as const,
  owner_member_id: null,
  status: "todo" as const,
  project_id: null,
  scheduled_date: null,
  linked_job_id: null,
  revision: 1,
};
const row = () => ({ ...task, task_status: "todo", link_type: "manual" });
const btn = (name: string) => screen.getByRole("button", { name });
function connectivity(on: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, value: on });
  act(() => {
    window.dispatchEvent(new Event(on ? "online" : "offline"));
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  connectivity(true);
  api.comparison.mockResolvedValue(pair());
  api.members.mockResolvedValue([]);
  api.relatedTasks.mockResolvedValue([row()]);
  api.noteLinks.mockResolvedValue([doc("n")]);
  api.detail.mockResolvedValue(doc("n"));
  api.listing.mockResolvedValue([doc("n")]);
  api.taskCandidates.mockResolvedValue([task]);
  api.navigate.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  approvalNotices.clear();
  connectivity(true);
});
it("K1: one global state while S18 related data and picker are mounted", async () => {
  render(
    <>
      <Feedback error={null} loading={false} time="2026-01-02" retry={() => {}} />
      <RelatedTasks doc={doc("n")} consumePicker={() => {}} />
    </>,
  );
  await waitFor(() => expect(btn("既存タスクを紐づける")).toBeEnabled());
  fireEvent.click(btn("既存タスクを紐づける"));
  await screen.findByRole("dialog");
  connectivity(false);
  expect(screen.getAllByText(/オフライン。/)).toHaveLength(1);
  expect(within(screen.getByRole("dialog")).getByText(/オンライン復帰後/)).toBeVisible();
});
for (const side of ["task", "note"] as const) {
  it("M1: reread, cancel or consent to one irreversible unlink: " + side, async () => {
    if (side === "task")
      render(<LinkDialog taskId={task.id} title={task.title} initial={task} onClose={() => {}} />);
    else render(<RelatedTasks doc={doc("n")} consumePicker={() => {}} />);
    await waitFor(() => expect(btn("解除")).toBeEnabled());
    const archived = doc("n", "archived");
    api.noteLinks.mockResolvedValue([archived]);
    api.detail.mockResolvedValue(archived);
    const confirm = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    fireEvent.click(btn("解除"));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0]?.[0]).toContain(task.title);
    expect(confirm.mock.calls[0]?.[0]).toContain("再度紐づけることはできません");
    expect(api.changeLink).not.toHaveBeenCalled();
    api.changeLink.mockResolvedValue({ task, listVersion: null });
    await waitFor(() => expect(btn("解除")).toBeEnabled());
    fireEvent.click(btn("解除"));
    await waitFor(() => expect(api.changeLink).toHaveBeenCalledTimes(1));
    expect(api.changeLink).toHaveBeenCalledWith("task", "n", 1, true);
  });
}
it("I1 and I2: retry a rejected comparison without a second POST, display observed facts", async () => {
  const { Refusal } = await import("../tasks/api");
  api.approve.mockRejectedValue(new Refusal(409, "base_not_canonical", null));
  render(<RevisionReviewRoute />);
  const approve = await screen.findByRole("button", { name: "正本として承認" });
  const header = within(screen.getByRole("region", { name: "比較の情報" }));
  expect(header.getByText("2025-11-01")).toBeVisible();
  expect(screen.getByLabelText("統合差分")).toHaveTextContent(/新しい正本.*元の正本.*アーカイブ/);
  fireEvent.click(approve);
  await screen.findByText(/現在の版・状態は未確認/);
  api.comparison.mockRejectedValueOnce(new Error("unavailable"));
  fireEvent.click(btn("最新の内容を読み直す"));
  await screen.findByRole("alert");
  const snap = pair();
  api.comparison.mockResolvedValue({
    proposal: { ...snap.proposal, doc_status: "archived" },
    base: { ...snap.base, revision: 8, doc_status: "archived" },
  });
  api.detail.mockResolvedValue({
    ...snap.base,
    revision: 8,
    doc_status: "archived",
    latest_canonical_document_id: "successor",
  });
  fireEvent.click(btn("最新の内容を読み直す"));
  const successor = await screen.findByRole("link", { name: "現在の後継正本を開く" });
  expect(successor).toHaveAttribute("href", "/documents/successor");
  expect(screen.queryByRole("button", { name: "この改訂案をアーカイブする" })).toBeNull();
  expect(api.approve).toHaveBeenCalledTimes(1);
});
it("FIX2 I1: a read after refusal must not present the direct successor as current", async () => {
  const { Refusal } = await import("../tasks/api");
  api.approve.mockRejectedValue(new Refusal(409, "base_not_canonical", null));
  render(<RevisionReviewRoute />);
  const approve = await screen.findByRole("button", { name: "正本として承認" });
  fireEvent.click(approve);
  await screen.findByText(/現在の版・状態は未確認/);

  const snap = pair();
  const base = { ...snap.base, revision: 8, doc_status: "archived" };
  api.comparison.mockResolvedValue({ ...snap, base });
  api.detail.mockResolvedValue({
    ...base,
    latest_canonical_document_id: null,
    successor_document_id: "C",
  });
  fireEvent.click(btn("最新の内容を読み直す"));
  const history = await screen.findByRole("link", { name: /直接の後継を履歴として開く/ });
  expect(history).toHaveAttribute("href", "/documents/C");
  expect(history).toHaveTextContent("現在の正本ではありません");
  expect(screen.queryByRole("link", { name: "現在の後継正本を開く" })).toBeNull();
  expect(api.approve).toHaveBeenCalledTimes(1);
});

it.each(["current", "direct"] as const)(
  "FIX2 I1: inspect invalidates the links when only the %s successor changes",
  async (changed) => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const snap = pair();
    const base = { ...snap.base, revision: 8, doc_status: "archived" };
    api.comparison.mockResolvedValue({ ...snap, base });
    const first = { ...base, latest_canonical_document_id: "C", successor_document_id: "B1" };
    api.detail.mockResolvedValue(first);
    render(<RevisionReviewRoute />);
    const currentName = "現在の後継正本を開く";
    const old = await screen.findByRole("link", { name: currentName });
    expect(old).toHaveAttribute("href", "/documents/C");

    const next =
      changed === "current"
        ? { ...first, latest_canonical_document_id: "D" }
        : { ...first, successor_document_id: "B2" };
    api.detail.mockResolvedValue(next);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await screen.findByText(/現在の版・状態は未確認/);
    expect(screen.queryByRole("link", { name: currentName })).toBeNull();
    expect(screen.queryByRole("link", { name: /直接の後継を履歴として開く/ })).toBeNull();

    fireEvent.click(btn("最新の内容を読み直す"));
    const current = await screen.findByRole("link", { name: currentName });
    expect(current).toHaveAttribute("href", `/documents/${next.latest_canonical_document_id}`);
    expect(screen.getByRole("link", { name: /直接の後継を履歴として開く/ })).toHaveAttribute(
      "href",
      `/documents/${next.successor_document_id}`,
    );
    expect(api.approve).not.toHaveBeenCalled();
  },
);

it("I4 and I5: offline blocks both S19 controls; departed confirmation stays available without navigating", async () => {
  let complete: (v: Doc) => void = () => {};
  api.approve.mockReturnValue(
    new Promise<Doc>((resolve) => {
      complete = resolve;
    }),
  );
  const view = render(<RevisionReviewRoute />);
  const approve = await screen.findByRole("button", { name: "正本として承認" });
  connectivity(false);
  expect(approve).toBeDisabled();
  expect(btn("この改訂案をアーカイブする")).toBeDisabled();
  expect(screen.getByText(/オンライン復帰後/)).toBeVisible();
  connectivity(true);
  await waitFor(() => expect(approve).toBeEnabled());
  expect(api.approve).not.toHaveBeenCalled();
  fireEvent.click(approve);
  view.unmount();
  await act(async () => {
    complete(doc("r", "canonical"));
  });
  expect(approvalNotices.get("r")?.previous).toBe("b");
  expect(api.navigate).not.toHaveBeenCalled();
  expect(api.approve).toHaveBeenCalledTimes(1);
});

it("I4 and I6: offline preserves input, missing-to-manual recovery closes operation, next request is new", async () => {
  const { Refusal } = await import("../tasks/api");
  api.noteLinks.mockResolvedValue([]);
  let next = 0;
  api.linkedRequest.mockImplementation(
    (title: string, content_md: string, expected_revision: number) => ({
      title,
      content_md,
      expected_revision,
      document_id: "id-" + ++next,
    }),
  );
  api.createLinkedNote
    .mockRejectedValueOnce(new Refusal(409, "document_link_missing", null))
    .mockResolvedValueOnce({ task, listVersion: null, document: doc("fresh") });
  api.changeLink.mockImplementation(async () => {
    api.noteLinks.mockResolvedValue([doc("n")]);
    return { task, listVersion: null };
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<LinkDialog taskId="task" title={task.title} initial={task} onClose={() => {}} />);
  await waitFor(() => expect(btn("新規ノートを作成して紐づける")).toBeEnabled());
  fireEvent.click(btn("新規ノートを作成して紐づける"));
  const title = () => screen.getByLabelText("タイトル"),
    body = () => screen.getByLabelText("本文");
  fireEvent.change(title(), { target: { value: "同じ" } });
  fireEvent.change(body(), { target: { value: "本文" } });
  connectivity(false);
  expect(btn("作成して紐づける")).toBeDisabled();
  expect(screen.getByText(/オンライン復帰後/)).toBeVisible();
  connectivity(true);
  await waitFor(() => expect(btn("作成して紐づける")).toBeEnabled());
  expect(title()).toHaveValue("同じ");
  expect(api.createLinkedNote).not.toHaveBeenCalled();
  fireEvent.click(btn("作成して紐づける"));
  fireEvent.click(await screen.findByRole("button", { name: "既存ノートから確認する" }));
  fireEvent.click(await screen.findByRole("button", { name: /^n（/ }));
  fireEvent.click(btn("紐づける"));
  await waitFor(() => expect(btn("新規ノートを作成して紐づける")).toBeEnabled());
  fireEvent.click(btn("新規ノートを作成して紐づける"));
  expect(title()).toHaveValue("");
  expect(body()).toHaveValue("");
  expect(screen.queryByRole("button", { name: "既存ノートから確認する" })).toBeNull();
  fireEvent.click(btn("戻る"));
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(btn("新規ノートを作成して紐づける"));
  fireEvent.change(title(), { target: { value: "同じ" } });
  fireEvent.change(body(), { target: { value: "本文" } });
  fireEvent.click(btn("作成して紐づける"));
  await screen.findByRole("link", { name: "作成したノートを開く" });
  expect(api.createLinkedNote.mock.calls.map((c) => c[1].document_id)).toEqual(["id-1", "id-2"]);
});
it("I7: resolve a hash only against the current scope before opening S18", async () => {
  api.listing.mockResolvedValue([doc("other")]);
  const first = render(<DocumentList />);
  await screen.findByText("この所属の一覧に指定された文書はありません。");
  expect(api.navigate).not.toHaveBeenCalled();
  first.unmount();
  api.listing.mockResolvedValue([doc("n")]);
  render(<DocumentList />);
  await waitFor(() =>
    expect(api.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/documents/$documentId",
        params: { documentId: "n" },
        replace: true,
      }),
    ),
  );
});
it("E16–21: same approval gate in both views; reject cannot silently archive", async () => {
  render(<RevisionReviewRoute />);
  const approve = await screen.findByRole("button", { name: "正本として承認" });
  const preview = screen.getByRole("radio", { name: "プレビュー" });
  expect(screen.getAllByRole("radio")).toHaveLength(2);
  fireEvent.click(preview);
  expect(screen.queryByLabelText("統合差分")).toBeNull();
  expect(screen.getByLabelText("旧版リンクへの影響")).toHaveTextContent("旧版");
  expect(screen.getByRole("checkbox", { name: /新しい正本へ引き継ぐ/ })).toBeChecked();
  expect(btn("却下")).toBeDisabled();
  connectivity(false);
  expect(approve).toBeDisabled();
  expect(api.approve).not.toHaveBeenCalled();
});
it("E18: a reference disabled on the original cannot be enabled by approval", async () => {
  const value = pair();
  value.base.is_pinned_context = 0;
  api.comparison.mockResolvedValue(value);
  render(<RevisionReviewRoute />);
  const pin = await screen.findByRole("checkbox", { name: /新しい正本へ引き継ぐ/ });
  expect(pin).not.toBeChecked();
  expect(pin).toBeDisabled();
});
it("E13/E24: count comes from task rows and modal close has an accessible name", async () => {
  render(<RelatedTasks doc={doc("n")} consumePicker={() => {}} />);
  expect(
    await screen.findByRole("heading", { name: "このノートに紐づくタスク（1）" }),
  ).toBeVisible();
  await waitFor(() => expect(btn("既存タスクを紐づける")).toBeEnabled());
  fireEvent.click(btn("既存タスクを紐づける"));
  expect(
    within(await screen.findByRole("dialog")).getByRole("button", { name: "閉じる" }),
  ).toHaveTextContent("×");
});

it("E01–02: the canonical project row alone shows the AI-reference mark; author is not the updater", async () => {
  api.listing.mockResolvedValue([
    { ...doc("a", "canonical"), project_id: "p", is_pinned_context: 1 },
    // Legacy/inconsistent stored bit: this draft is not an AI-reference target.
    // Personal favorite is independent and must still be marked on this row.
    { ...doc("b", "draft"), project_id: "p", is_pinned_context: 1, is_favorite: 1 },
  ]);
  render(<DocumentList project="p" />);
  const pin = await screen.findByLabelText("AI参照");
  const row = pin.closest("li");
  expect(row).not.toBeNull();
  if (!row) throw new Error("missing row");
  expect(within(row).getByText("更新者不明")).toBeVisible();
  expect(within(row).queryByText("本人")).toBeNull();
  expect(within(row).queryByLabelText("ピン留め")).toBeNull();
  const draftRow = screen.getByText("b").closest("li");
  if (!draftRow) throw new Error("missing draft row");
  expect(within(draftRow).getByLabelText("ピン留め")).toBeVisible();
  expect(within(draftRow).queryByLabelText("AI参照")).toBeNull();
  expect(screen.getAllByLabelText("AI参照")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "ペインで開く" })).toBeNull();
});
