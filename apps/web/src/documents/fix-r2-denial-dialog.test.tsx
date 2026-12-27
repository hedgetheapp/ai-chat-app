import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Refusal } from "../tasks/api";
import type { Detail } from "./documents-api";
import { NotesWorkspace } from "./notes-workspace";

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
let scope = { project: "p", conversation: "", locked: false };
let sequence = 0;
let docs: Detail[];
beforeEach(() => {
  vi.resetAllMocks();
  scope = { ...scope, conversation: `r2-denied-${++sequence}` };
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

it("keeps 403 content secret and lets the owner cancel or explicitly discard without another PATCH", async () => {
  api.write.mockRejectedValue(new Refusal(403, "forbidden", null));
  render(<NotesWorkspace scope={scope} />);
  fireEvent.change(await screen.findByDisplayValue("Alpha"), {
    target: { value: "Alpha secret draft" },
  });
  expect(screen.getByText("Alpha body")).toBeTruthy();
  fireEvent.click(row("Beta"));
  fireEvent.click(await screen.findByRole("button", { name: "保存して閉じる" }));
  await screen.findByText("このノートは閲覧できません");
  expect(screen.queryByDisplayValue("Alpha secret draft")).toBeNull();
  expect(screen.queryByText("Alpha body")).toBeNull();
  expect(screen.queryByText("Alpha")).toBeNull();
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).not.toMatch(/Alpha|Beta/);
  fireEvent.click(within(dialog).getByRole("button", { name: "キャンセル" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByDisplayValue("Beta")).toBeNull();
  // Cancel kept ownership: selecting again still needs a decision.
  fireEvent.click(row("Beta"));
  fireEvent.click(await screen.findByRole("button", { name: "破棄して閉じる" }));
  await screen.findByDisplayValue("Beta");
  expect(api.write).toHaveBeenCalledTimes(1);
});

it("keeps the route decision available while the whole row proof is withdrawn", async () => {
  render(<NotesWorkspace scope={scope} />);
  fireEvent.change(await screen.findByDisplayValue("Alpha"), { target: { value: "Alpha local" } });
  const release = holdNextList();
  act(() => {
    updated("a");
  });
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  let decision: boolean | Promise<boolean> = false;
  act(() => {
    decision = router.block();
  });
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).not.toMatch(/Alpha/);
  expect(screen.queryByDisplayValue("Alpha local")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "キャンセル" }));
  expect(await decision).toBe(true);
  await release();
  await screen.findByDisplayValue("Alpha local");
  expect(api.write).not.toHaveBeenCalled();
});

it("resolves a denied route discard and does not restore explicitly discarded text on the same-scope remount", async () => {
  api.write.mockRejectedValue(new Refusal(403, "forbidden", null));
  const v = render(<NotesWorkspace scope={scope} />);
  fireEvent.change(await screen.findByDisplayValue("Alpha"), {
    target: { value: "Alpha discarded" },
  });
  await screen.findByText("このノートは閲覧できません", {}, { timeout: 2500 });
  let decision: boolean | Promise<boolean> = true;
  act(() => {
    decision = router.block();
  });
  fireEvent.click(await screen.findByRole("button", { name: "破棄して閉じる" }));
  expect(await decision).toBe(false);
  v.unmount();
  render(<NotesWorkspace scope={scope} />);
  await screen.findByDisplayValue("Alpha");
  expect(screen.queryByDisplayValue("Alpha discarded")).toBeNull();
  expect(api.write).toHaveBeenCalledTimes(1);
});
