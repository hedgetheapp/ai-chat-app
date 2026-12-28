import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  scope = { ...scope, conversation: `r2b-autosave-${++sequence}` };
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
const row = (title: string) => screen.getByRole("link", { name: new RegExp(title) });

it("leaves A for B without a second write after autosave completes inside the open dialog", async () => {
  render(<NotesWorkspace scope={scope} />);
  const title = await screen.findByDisplayValue("Alpha");

  const updated = vi.fn();
  window.addEventListener("notes:document-updated", updated);
  try {
    fireEvent.change(title, { target: { value: "Alpha saved" } });
    fireEvent.click(row("Beta"));
    expect(screen.getByRole("button", { name: "保存して閉じる" })).toBeTruthy();
    expect(api.write).not.toHaveBeenCalled();
    // This event follows the reconciled save response and draft cleanup, not dispatch.
    await waitFor(() => expect(updated).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(docs[0]?.title).toBe("Alpha saved");
  } finally {
    window.removeEventListener("notes:document-updated", updated);
  }

  fireEvent.click(screen.getByRole("button", { name: "保存して閉じる" }));
  await screen.findByDisplayValue("Beta");
  expect(row("Beta").getAttribute("aria-current")).toBe("true");
  expect(screen.queryByRole("button", { name: "保存して閉じる" })).toBeNull();
  expect(api.write).toHaveBeenCalledTimes(1);
});
