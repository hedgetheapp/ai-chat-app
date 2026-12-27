import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Detail } from "./documents-api";
import { NotesWorkspace } from "./notes-workspace";

// Use the real list, editor surface, resource, leave guard and close dialog.
// Stub the transport and unrelated application chrome, not the behavior under test.
const api = vi.hoisted(() => ({ list: vi.fn(), detail: vi.fn(), write: vi.fn() }));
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
  useBlocker: () => {},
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
vi.mock("./document-editor", () => ({ Editor: () => null }));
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
let scope = { project: "p", conversation: "", locked: false };
let sequence = 0;
let docs: Detail[];
beforeEach(() => {
  vi.resetAllMocks();
  scope = { ...scope, conversation: `r2-composition-${++sequence}` };
  docs = [doc("a", "Alpha"), doc("b", "Beta")];
  api.list.mockImplementation(async () => docs.map((d) => ({ ...d })));
  api.detail.mockImplementation(async (id: string) => {
    const found = docs.find((d) => d.id === id);
    if (!found) throw new Error("No fixture document");
    return { ...found };
  });
  api.write.mockImplementation(
    async (
      _path: string,
      _method: string,
      data: { title?: string; content_md?: string },
      id: string,
    ) => {
      const i = docs.findIndex((d) => d.id === id);
      const prior = docs[i];
      if (!prior) throw new Error("No fixture document");
      docs[i] = { ...prior, ...data, revision: prior.revision + 1 };
      return { ...docs[i] };
    },
  );
});
afterEach(cleanup);
const updated = (id: string) =>
  window.dispatchEvent(new CustomEvent("notes:document-updated", { detail: { id } }));
const row = (title: string) => screen.getByRole("link", { name: new RegExp(title) });
function holdNextList() {
  let release!: (rows: Detail[]) => void;
  const read = new Promise<Detail[]>((resolve) => {
    release = resolve;
  });
  api.list.mockReturnValueOnce(read);
  return async () => {
    await act(async () => release(docs.map((d) => ({ ...d }))));
  };
}

it("keeps the same active IME node during and after another note's update", async () => {
  render(<NotesWorkspace scope={scope} />);
  const input = await screen.findByRole("textbox", { name: "タイトル" });
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "Alpha変換" } });
  docs[1] = { ...doc("b", "Beta"), revision: 6 };
  const release = holdNextList();
  act(() => {
    updated("b");
  });
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  expect(screen.getByDisplayValue("Alpha変換")).toBe(input);
  await release();
  await screen.findByRole("link", { name: /Beta/ });
  expect(screen.getByDisplayValue("Alpha変換")).toBe(input);
  // The debounce must not write the still-unconfirmed input.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 1000));
  });
  expect(api.write).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  await waitFor(() => expect(api.write).toHaveBeenCalledTimes(1), { timeout: 2500 });
  expect(api.write.mock.calls[0]).toEqual([
    "documents/a",
    "PATCH",
    { expected_revision: 5, title: "Alpha変換" },
    "a",
  ]);
});

it("retires an interrupted A composition on A's own revision change without dropping or sending its draft", async () => {
  render(<NotesWorkspace scope={scope} />);
  const original = await screen.findByDisplayValue("Alpha");
  fireEvent.compositionStart(original);
  fireEvent.change(original, { target: { value: "Alpha未確定" } });
  docs[0] = { ...doc("a", "Alpha"), revision: 6 };
  const release = holdNextList();
  act(() => {
    updated("a");
  });
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  expect(original.isConnected).toBe(false);
  await release();
  expect(await screen.findByDisplayValue("Alpha未確定")).not.toBe(original);
  // No synthetic end on a dead node. A new choice must still reach the guard.
  fireEvent.click(row("Beta"));
  fireEvent.click(await screen.findByRole("button", { name: "破棄して閉じる" }));
  await screen.findByDisplayValue("Beta");
  expect(api.write).not.toHaveBeenCalled();
});

it("withdraws even an unaffected editor if the targeted refresh fails to verify membership", async () => {
  render(<NotesWorkspace scope={scope} />);
  const input = await screen.findByDisplayValue("Alpha");
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "A withheld" } });
  api.list.mockRejectedValueOnce(new Error("no verified list"));
  act(() => {
    updated("b");
  });
  await waitFor(() => expect(input.isConnected).toBe(false));
  expect(screen.queryByDisplayValue("A withheld")).toBeNull();
  expect(api.write).not.toHaveBeenCalled();
});
