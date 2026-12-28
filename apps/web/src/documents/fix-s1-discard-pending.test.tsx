import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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
  scope = { ...scope, conversation: `s1-discard-${++sequence}` };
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
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const row = (title: string) => screen.getByRole("link", { name: new RegExp(title) });
const announce = (id: string) =>
  window.dispatchEvent(new CustomEvent("notes:document-updated", { detail: { id } }));
const readsOfB = () => api.detail.mock.calls.filter(([id]) => id === "b");
const observe = (condition: () => void) => vi.waitFor(condition, { interval: 5, timeout: 500 });
const passDeadline = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(901);
  });
};
async function discardWhileBReloads() {
  render(<NotesWorkspace scope={scope} />);
  const title = await screen.findByDisplayValue("Alpha");
  vi.useFakeTimers();
  const t0 = Date.now();
  fireEvent.change(title, { target: { value: "Alpha abandoned" } });
  fireEvent.click(row("Beta"));
  const discard = screen.getByRole("button", { name: "破棄して閉じる" });
  let release!: (rows: Detail[]) => void;
  const read = new Promise<Detail[]>((resolve) => {
    release = resolve;
  });
  // Hold every list read up to release, including a possible queued refresh.
  api.list.mockImplementation(() => read);
  docs[1] = { ...doc("b", "Beta"), revision: 6 };
  await act(async () => {
    announce("b");
    await vi.advanceTimersByTimeAsync(0);
  });
  await observe(() => expect(api.list).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("link", { name: /Beta/ })).toBeNull();
  expect(screen.getByDisplayValue("Alpha abandoned")).toBeTruthy();
  expect(Date.now() - t0).toBeLessThan(900);
  expect(api.write).not.toHaveBeenCalled();
  fireEvent.click(discard);
  return async () => {
    const list = () => docs.map((d) => ({ ...d }));
    api.list.mockImplementation(async () => list());
    await act(async () => release(list()));
  };
}
it("never PATCHes discarded A past 900ms and opens verified B exactly once", async () => {
  const release = await discardWhileBReloads();
  await passDeadline();
  expect(api.write).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue("Alpha")).toBeTruthy();
  expect(readsOfB()).toHaveLength(0);
  await release();
  const landing = screen.getByDisplayValue("Beta");
  expect(row("Beta").getAttribute("aria-current")).toBe("true");
  // A further unrelated list proof must not replay this continuation.
  const lists = api.list.mock.calls.length;
  await act(async () => {
    announce("a");
    await vi.advanceTimersByTimeAsync(0);
  });
  await observe(() => expect(api.list).toHaveBeenCalledTimes(lists + 1));
  await observe(() => expect(row("Beta").getAttribute("aria-current")).toBe("true"));
  expect(screen.getByDisplayValue("Beta")).toBe(landing);
  expect(readsOfB()).toHaveLength(1);
  expect(api.write).not.toHaveBeenCalled();
});

it("protects later A input and never resumes even after that input autosaves", async () => {
  const release = await discardWhileBReloads();
  fireEvent.change(screen.getByDisplayValue("Alpha"), { target: { value: "Alpha new" } });
  expect(screen.queryByRole("button", { name: "ノートの切替を取り消す" })).toBeNull();
  expect(screen.getByDisplayValue("Alpha new")).toBeTruthy();
  await passDeadline();
  expect(api.write).toHaveBeenCalledTimes(1);
  expect(api.write).toHaveBeenCalledWith(
    expect.any(String),
    "PATCH",
    expect.objectContaining({ title: "Alpha new" }),
    "a",
  );
  await release();
  await observe(() => expect(row("Alpha new").getAttribute("aria-current")).toBe("true"));
  // The editor's own re-read settles a tick after the row state; flush it before
  // asserting on the editor's display value (integration-side sequencing fix).
  await act(async () => {});
  expect(screen.getByDisplayValue("Alpha new")).toBeTruthy();
  expect(readsOfB()).toHaveLength(0);
  expect(api.write).toHaveBeenCalledTimes(1);
});

for (const reason of ["B missing", "B below floor", "cancelled"] as const) {
  it(`keeps A selected and never PATCHes its discarded input when ${reason}`, async () => {
    const release = await discardWhileBReloads();
    if (reason === "B missing") docs = docs.filter((d) => d.id !== "b");
    if (reason === "B below floor") docs[1] = { ...doc("b", "Beta"), revision: 4 };
    if (reason === "cancelled")
      fireEvent.click(screen.getByRole("button", { name: "ノートの切替を取り消す" }));
    await release();
    await passDeadline();
    expect(row("Alpha").getAttribute("aria-current")).toBe("true");
    expect(screen.getByDisplayValue("Alpha")).toBeTruthy();
    expect(readsOfB()).toHaveLength(0);
    // Reappearance/recovery of B in a later read does not reactivate the choice.
    const lists = api.list.mock.calls.length;
    docs = [doc("a", "Alpha"), { ...doc("b", "Beta"), revision: 7 }];
    await act(async () => {
      announce("b");
      await vi.advanceTimersByTimeAsync(0);
    });
    await observe(() => expect(api.list).toHaveBeenCalledTimes(lists + 1));
    await observe(() => expect(row("Beta")).toBeTruthy());
    expect(row("Alpha").getAttribute("aria-current")).toBe("true");
    expect(readsOfB()).toHaveLength(0);
    expect(api.write).not.toHaveBeenCalled();
  });
}
