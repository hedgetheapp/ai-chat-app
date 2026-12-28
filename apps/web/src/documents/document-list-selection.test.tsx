import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AnchorHTMLAttributes } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentList, type NoteSelectionIntent } from "./document-list-screen";
import type { Doc } from "./documents-api";

const fixture = vi.hoisted(() => ({
  hash: "",
  rows: [] as Doc[],
  loading: false,
  error: null as Error | null,
  navigate: vi.fn(),
  refresh: vi.fn(),
  sourceClick: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    search: _search,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & {
    to: string;
    params?: Record<string, string>;
    search?: unknown;
  }) => <a {...props} href={to.replace("$documentId", params?.documentId ?? "")} />,
  useNavigate: () => fixture.navigate,
  useLocation: ({ select }: { select: (x: { hash: string }) => string }) =>
    select({ hash: fixture.hash }),
  useSearch: () => ({}),
}));
vi.mock("./resource", () => ({
  Feedback: () => null,
  useResource: () => ({
    value: fixture.rows,
    loading: fixture.loading,
    error: fixture.error,
    refresh: fixture.refresh,
  }),
}));
vi.mock("./documents-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./documents-api")>();
  return {
    ...actual,
    createDocumentListUpdates: () => ({
      listen: () => () => undefined,
      read: (read: () => unknown) => read(),
    }),
  };
});
vi.mock("./note-move", () => ({
  useNoteSource: () => () => ({ onClick: fixture.sourceClick }),
}));
vi.mock("./note-move-core", () => ({
  ordinary: (doc: Doc, scope: { id: string; project: string | null }) =>
    doc.id === scope.id &&
    doc.project_id === scope.project &&
    doc.doc_kind === (scope.project === null ? "standalone" : "project_note") &&
    (doc.doc_status === "draft" || doc.doc_status === "canonical"),
}));
vi.mock("./document-create-form", () => ({ CreateForm: () => null }));

function row(id: string, favorite: 0 | 1, updated: string): Doc {
  return {
    id,
    project_id: "fixture-project",
    doc_kind: "project_note",
    doc_status: "canonical",
    title: id,
    content_md: "",
    revision: 7,
    is_favorite: favorite,
    is_pinned_context: 0,
    created_at: updated,
    updated_at: updated,
    base_document_id: null,
    base_document_revision: null,
    author: {
      type: "user",
      member_id: null,
      display_name: null,
      model_snapshot: null,
      effort_snapshot: null,
    },
  };
}
beforeEach(() => {
  fixture.hash = "";
  fixture.loading = false;
  fixture.error = null;
  fixture.navigate.mockReset();
  fixture.sourceClick.mockReset();
  fixture.rows = [
    row("later-unpinned", 0, "2026-12-27T00:00:00Z"),
    row("pinned-old", 1, "2026-12-25T00:00:00Z"),
    row("pinned-b", 1, "2026-12-26T00:00:00Z"),
    row("pinned-a", 1, "2026-12-26T00:00:00Z"),
  ];
});
afterEach(cleanup);

function selection(selectedId: string | null = null) {
  return { selectedId, onSelect: vi.fn<(intent: NoteSelectionIntent) => void>() };
}
function anchor(container: HTMLElement, id: string): HTMLAnchorElement {
  const result = container.querySelector(`a[data-doc="${id}"]`);
  if (!(result instanceof HTMLAnchorElement)) throw new Error("missing selection fixture");
  return result;
}

describe("DocumentList selection intentions (artificial list/router/source fixtures)", () => {
  it("offers the first ordinary row in the actual visible ordering once", () => {
    const mode = selection();
    const { rerender } = render(<DocumentList project="fixture-project" selection={mode} />);
    expect(mode.onSelect.mock.calls).toEqual([
      [{ id: "pinned-a", project: "fixture-project", revision: 7, reason: "initial" }],
    ]);
    rerender(<DocumentList project="fixture-project" selection={{ ...mode }} />);
    expect(mode.onSelect).toHaveBeenCalledTimes(1);
  });
  it("plain row click offers the selected ID without following the detail Link", () => {
    const mode = selection("pinned-a");
    const { container, rerender } = render(
      <DocumentList project="fixture-project" selection={mode} />,
    );
    expect(anchor(container, "pinned-a").getAttribute("data-note-selected")).toBe("true");
    expect(fireEvent.click(anchor(container, "pinned-b"))).toBe(false);
    expect(fixture.sourceClick).toHaveBeenCalledTimes(1);
    expect(mode.onSelect.mock.calls).toEqual([
      [{ id: "pinned-b", project: "fixture-project", revision: 7, reason: "row" }],
    ]);
    expect(fixture.navigate).not.toHaveBeenCalled();
    rerender(
      <DocumentList project="fixture-project" selection={{ ...mode, selectedId: "pinned-b" }} />,
    );
    expect(anchor(container, "pinned-a").hasAttribute("data-note-selected")).toBe(false);
    expect(anchor(container, "pinned-b").getAttribute("data-note-selected")).toBe("true");
  });
  it("offers the matching hash only once; a different unmatched hash is not an initial selection", () => {
    fixture.hash = "document-pinned-b";
    const mode = selection();
    const { rerender } = render(<DocumentList project="fixture-project" selection={mode} />);
    expect(mode.onSelect.mock.calls).toEqual([
      [{ id: "pinned-b", project: "fixture-project", revision: 7, reason: "hash" }],
    ]);
    fixture.rows = fixture.rows.map((doc) => ({ ...doc }));
    rerender(<DocumentList project="fixture-project" selection={{ ...mode }} />);
    fixture.hash = "document-missing";
    rerender(<DocumentList project="fixture-project" selection={{ ...mode }} />);
    expect(mode.onSelect).toHaveBeenCalledTimes(1);
    expect(fixture.navigate).not.toHaveBeenCalled();
  });
  it("does not offer stale loading/failed-list rows through the click path", () => {
    fixture.loading = true;
    const mode = selection();
    const { container, rerender } = render(
      <DocumentList project="fixture-project" selection={mode} />,
    );
    expect(fireEvent.click(anchor(container, "pinned-a"))).toBe(false);
    fixture.loading = false;
    fixture.error = new Error("unknown list");
    rerender(<DocumentList project="fixture-project" selection={mode} />);
    expect(fireEvent.click(anchor(container, "pinned-a"))).toBe(false);
    expect(mode.onSelect).not.toHaveBeenCalled();
  });
  it("respects cancellation by the existing source handler", () => {
    const mode = selection("pinned-a");
    fixture.sourceClick.mockImplementation((event: Event) => event.preventDefault());
    const { container } = render(<DocumentList project="fixture-project" selection={mode} />);
    fireEvent.click(anchor(container, "pinned-b"));
    expect(mode.onSelect).not.toHaveBeenCalled();
  });
  it("retains the original standalone Link and hash navigation without selection mode", () => {
    fixture.hash = "document-pinned-b";
    const { container } = render(<DocumentList project="fixture-project" />);
    expect(anchor(container, "pinned-a").getAttribute("href")).toBe("/documents/pinned-a");
    expect(anchor(container, "pinned-a").hasAttribute("data-note-selected")).toBe(false);
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/documents/$documentId",
      params: { documentId: "pinned-b" },
      search: {},
      replace: true,
    });
    expect(screen.queryByRole("button", { name: "ノート一覧を閉じる" })).toBeNull();
  });
});
