import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Refusal } from "../tasks/api";
import { DocumentDetail } from "./document-detail-screen";
import type { Detail } from "./documents-api";

// Use the real list, editor surface, resource, leave guard and close dialog.
// Stub the transport and unrelated application chrome, not the behavior under test.
const api = vi.hoisted(() => ({ list: vi.fn(), detail: vi.fn(), write: vi.fn() }));
const router = vi.hoisted(() => ({ block: (): boolean | Promise<boolean> => false }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to: _to,
    params: _params,
    search: _search,
    ...rest
  }: ComponentProps<"a"> & { to?: unknown; params?: unknown; search?: unknown }) => (
    <a href="/documents/test-note" {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => () => {},
  useParams: () => ({}),
  useSearch: () => ({}),
  useLocation: ({ select }: { select: (l: { hash: string }) => unknown }) => select({ hash: "" }),
  useBlocker: (options: { disabled: boolean; shouldBlockFn: () => boolean | Promise<boolean> }) => {
    if (!options.disabled) router.block = options.shouldBlockFn;
  },
}));
vi.mock("../frame", () => ({
  useProjects: () => ({
    projects: [{ id: "p", name: "Project", status: "active" }],
    isLoading: false,
    error: null,
  }),
}));
vi.mock("../frame/online-status", () => ({ useOnlineStatus: () => true }));
vi.mock("../frame/unsaved-changes-context", () => ({
  useUnsavedChanges: () => ({ dirtyIds: new Set() }),
  useRegisterUnsavedChanges: () => {},
}));
vi.mock("../windows", () => ({ useWindows: () => ({ windows: [] }) }));
vi.mock("./use-open-note", () => ({ useOpenNote: () => () => {} }));
vi.mock("./document-actions", () => ({ Actions: () => null, Dialog: () => null }));
vi.mock("./document-editor", () => ({ Editor: ({ body }: { body: string }) => <p>{body}</p> }));
vi.mock("./document-markdown", () => ({ DocumentMarkdown: () => null }));
vi.mock("./related-tasks", () => ({ RelatedTasks: () => null }));
vi.mock("./note-move", () => ({ NoteGrip: () => null, useNoteSource: () => () => ({}) }));
vi.mock("./documents-api", async (original) => ({
  ...(await original<typeof import("./documents-api")>()),
  listing: api.list,
  detail: api.detail,
  write: api.write,
}));
const doc = (id: string, title: string): Detail => ({
  id,
  title,
  project_id: "p",
  doc_kind: "project_note",
  doc_status: "draft",
  content_md: `${title} body`,
  revision: 5,
  is_favorite: 0,
  is_pinned_context: 0,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: id === "a" ? "2026-12-03T00:00:00Z" : "2026-12-02T00:00:00Z",
  base_document_id: null,
  base_document_revision: null,
  base_document: null,
  successor_document_id: null,
  latest_canonical_document_id: null,
  author: {
    type: "user",
    member_id: null,
    display_name: null,
    model_snapshot: null,
    effort_snapshot: null,
  },
});

// Frame harness: the adopted landing hides, but does not unmount, the previous center.
let n = 0;
let conversation = "";
let close = vi.fn();
let stored: Detail;
beforeEach(() => {
  vi.resetAllMocks();
  close = vi.fn();
  conversation = `s3-test-${++n}`;
  stored = doc("a", "Alpha");
  api.detail.mockImplementation(async () => ({ ...stored }));
  api.write.mockImplementation(async (_p, _m, data) => {
    stored = { ...stored, title: data.title, revision: stored.revision + 1 };
    return { ...stored };
  });
});
afterEach(cleanup);
function Frame({ token = "t1" }: { token?: string }) {
  const [landed, setLanded] = useState(true);
  const [slot] = useState({});
  return (
    <>
      <div hidden={landed}>
        <button type="button">元の中央面</button>
      </div>
      {landed && (
        <DocumentDetail
          id="a"
          surface="central"
          readScope={{
            project: "p",
            conversation,
            revision: 5,
            minimumRevision: 5,
            generation: token,
            displayAllowed: true,
            active: true,
          }}
          moveTarget={{
            t: token,
            project: "p",
            minimumRevision: 5,
            adopted: true,
            draftSlot: slot,
            ready: () => {},
            refuse: () => {},
            close: () => {
              close(token);
              setLanded(false);
            },
          }}
        />
      )}
    </>
  );
}
const button = (name: string) => screen.getByRole("button", { name });
const editAndAsk = async () => {
  const title = await screen.findByRole("textbox", { name: "タイトル" });
  fireEvent.change(title, { target: { value: "edited" } });
  fireEvent.click(button("前の中央表示に戻る"));
  await screen.findByRole("dialog");
  return title;
};
const previous = () => screen.queryByRole("button", { name: "元の中央面" });

it("explicitly discards only the refused landing draft and restores the previous center", async () => {
  api.write.mockRejectedValueOnce(new Refusal(403, "forbidden", null));
  render(<Frame />);
  await editAndAsk();
  fireEvent.click(button("保存して閉じる"));
  await screen.findByText("このノートは閲覧できません");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByText("Alpha body")).toBeNull();
  expect(api.write).toHaveBeenCalledTimes(1);
  expect(previous()).toBeNull();
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "破棄して閉じる" }),
  );
  await screen.findByRole("button", { name: "元の中央面" });
  expect(close.mock.calls).toEqual([["t1"]]);
  expect(api.write).toHaveBeenCalledTimes(1);
});
function holdRefresh() {
  let resolve!: (v: Detail) => void;
  api.detail.mockResolvedValueOnce({ ...stored }).mockImplementationOnce(
    () =>
      new Promise<Detail>((r) => {
        resolve = r;
      }),
  );
  return async () => {
    await act(async () => resolve({ ...stored }));
  };
}
it("finishes the outstanding save-and-close once after autosave while its GET is pending", async () => {
  const release = holdRefresh();
  render(<Frame />);
  await editAndAsk();
  await waitFor(() => expect(api.detail).toHaveBeenCalledTimes(2), { timeout: 3500 });
  expect(api.write).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(button("保存して閉じる"));
  await screen.findByRole("button", { name: "元の中央面" });
  await release();
  expect(close.mock.calls).toEqual([["t1"]]);
  expect(api.write).toHaveBeenCalledTimes(1);
});
it("can start a clean return during the post-save GET without a second write", async () => {
  const release = holdRefresh();
  render(<Frame />);
  fireEvent.change(await screen.findByRole("textbox", { name: "タイトル" }), {
    target: { value: "edited" },
  });
  await waitFor(() => expect(api.detail).toHaveBeenCalledTimes(2), { timeout: 3500 });
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(button("前の中央表示に戻る"));
  await screen.findByRole("button", { name: "元の中央面" });
  await release();
  expect(close.mock.calls).toEqual([["t1"]]);
  expect(api.write).toHaveBeenCalledTimes(1);
});
it("rejects the old discard if new input reaches the draft at the confirmation boundary", async () => {
  render(<Frame />);
  const title = await editAndAsk();
  const discard = button("破棄して閉じる");
  // The user's discard click has begun; update the owner before the React continuation runs.
  discard.addEventListener(
    "click",
    () => fireEvent.change(title, { target: { value: "new input" } }),
    { once: true, capture: true },
  );
  fireEvent.click(discard);
  expect(screen.getByDisplayValue("new input")).toBeTruthy();
  expect(close).not.toHaveBeenCalled();
  expect(previous()).toBeNull();
  expect(api.write).not.toHaveBeenCalled();
});
it("rejects the open request after substitution of the move token", async () => {
  const view = render(<Frame />);
  await editAndAsk();
  view.rerender(<Frame token="t2" />);
  await screen.findByRole("textbox", { name: "タイトル" });
  fireEvent.click(button("破棄して閉じる"));
  expect(close).not.toHaveBeenCalled();
  expect(previous()).toBeNull();
});
it("neither releases an in-flight save nor treats its unknown result as a discardable refusal", async () => {
  let reject!: (err: Error) => void;
  api.write.mockImplementationOnce(
    () =>
      new Promise((_, r) => {
        reject = r;
      }),
  );
  render(<Frame />);
  await editAndAsk();
  fireEvent.click(button("保存して閉じる"));
  expect(api.write).toHaveBeenCalledTimes(1);
  const discard = button("破棄して閉じる") as HTMLButtonElement;
  expect(discard.disabled).toBe(true);
  fireEvent.click(discard);
  expect(close).not.toHaveBeenCalled();
  await act(async () => reject(new Error("response lost")));
  await screen.findByTestId("window-close-confirm-error");
  fireEvent.click(button("破棄して閉じる"));
  expect(screen.getByText("保存結果未確認")).toBeTruthy();
  expect(screen.getByDisplayValue("edited")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(close).not.toHaveBeenCalled();
  expect(api.write).toHaveBeenCalledTimes(1);
});
it("allows a fresh discard after cancel on the refusal view without showing the note", async () => {
  api.write.mockRejectedValueOnce(new Refusal(403, "forbidden", null));
  render(<Frame />);
  await editAndAsk();
  fireEvent.click(button("保存して閉じる"));
  await screen.findByText("このノートは閲覧できません");
  fireEvent.click(button("キャンセル"));
  expect(previous()).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(button("前の中央表示に戻る"));
  fireEvent.click(button("破棄して閉じる"));
  expect(previous()).toBeTruthy();
  expect(close.mock.calls).toEqual([["t1"]]);
  expect(api.write).toHaveBeenCalledTimes(1);
});
