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
  scope = { ...scope, conversation: `r2-selection-${++sequence}` };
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

async function savedAndWaiting() {
  const view = render(<NotesWorkspace scope={scope} />);
  fireEvent.change(await screen.findByDisplayValue("Alpha"), { target: { value: "Alpha saved" } });
  fireEvent.click(row("Beta"));
  const release = holdNextList();
  fireEvent.click(await screen.findByRole("button", { name: "保存して閉じる" }));
  await waitFor(() => expect(api.write).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("link", { name: /Beta/ })).toBeNull();
  expect(screen.queryByDisplayValue("Beta")).toBeNull();
  return { release, view };
}
it("commits the original selection only after a fresh list confirms B, with exactly one save and one landing", async () => {
  const { release } = await savedAndWaiting();
  await release();
  const landing = await screen.findByDisplayValue("Beta");
  expect(row("Beta").getAttribute("aria-current")).toBe("true");
  act(() => {
    updated("a");
  });
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(row("Beta").getAttribute("aria-current")).toBe("true"));
  expect(screen.getByDisplayValue("Beta")).toBe(landing);
  expect(api.detail.mock.calls.filter(([id]) => id === "b")).toHaveLength(1);
  expect(api.write).toHaveBeenCalledTimes(1);
});

it("does not resurrect a selection after B is missing from the first complete snapshot", async () => {
  const { release } = await savedAndWaiting();
  const b = doc("b", "Beta");
  docs = docs.filter((d) => d.id !== "b");
  await release();
  await screen.findByDisplayValue("Alpha saved");
  expect(row("Alpha saved").getAttribute("aria-current")).toBe("true");
  docs.push(b);
  act(() => {
    updated("b");
  });
  await screen.findByRole("link", { name: /Beta/ });
  expect(row("Alpha saved").getAttribute("aria-current")).toBe("true");
  expect(api.detail.mock.calls.filter(([id]) => id === "b")).toHaveLength(0);
  expect(api.write).toHaveBeenCalledTimes(1);
});

it("lets the user cancel a wait, without reversing or resending the save", async () => {
  const { release } = await savedAndWaiting();
  fireEvent.click(await screen.findByRole("button", { name: "ノートの切替を取り消す" }));
  await release();
  await screen.findByDisplayValue("Alpha saved");
  expect(row("Alpha saved").getAttribute("aria-current")).toBe("true");
  expect(api.write).toHaveBeenCalledTimes(1);
});

for (const reason of ["lock", "hidden", "revision below floor"] as const) {
  it(`permanently cancels the pending choice on ${reason}`, async () => {
    const { release, view } = await savedAndWaiting();
    if (reason === "lock") {
      view.rerender(<NotesWorkspace scope={{ ...scope, locked: true }} />);
      view.rerender(<NotesWorkspace scope={scope} />);
    } else if (reason === "hidden") {
      view.rerender(<NotesWorkspace scope={scope} visible={false} />);
      view.rerender(<NotesWorkspace scope={scope} />);
    } else {
      docs[1] = { ...doc("b", "Beta"), revision: 4 };
    }
    await release();
    await screen.findByDisplayValue("Alpha saved");
    expect(row("Alpha saved").getAttribute("aria-current")).toBe("true");
    docs[1] = { ...doc("b", "Beta"), revision: 7 };
    act(() => {
      updated("b");
    });
    await screen.findByRole("link", { name: /Beta/ });
    expect(row("Alpha saved").getAttribute("aria-current")).toBe("true");
    expect(api.detail.mock.calls.filter(([id]) => id === "b")).toHaveLength(0);
    expect(api.write).toHaveBeenCalledTimes(1);
  });
}
