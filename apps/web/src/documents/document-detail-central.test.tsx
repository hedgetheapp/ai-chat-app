import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentDetail } from "./document-detail-screen";
import type { Detail } from "./documents-api";

const fixture = vi.hoisted(() => ({ detail: vi.fn(), dirty: vi.fn(), write: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  Link: () => null,
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
  useParams: () => ({}),
}));
vi.mock("../frame", () => ({
  useProjects: () => ({
    projects: [{ id: "project", status: "active", name: "Project" }],
    isLoading: false,
    error: null,
  }),
}));
vi.mock("../frame/unsaved-changes-context", () => ({
  useUnsavedChanges: () => ({ dirtyIds: new Set() }),
  useRegisterUnsavedChanges: (...args: unknown[]) => fixture.dirty(...args),
}));
vi.mock("../windows", () => ({ useWindows: () => ({ windows: [] }) }));
vi.mock("./use-open-note", () => ({ useOpenNote: () => vi.fn() }));
vi.mock("./document-actions", () => ({ Actions: () => <p>試験メタ操作</p>, Dialog: () => null }));
vi.mock("./document-create-form", () => ({
  CreateForm: () => null,
  useDocumentLeave: () => ({ ask: vi.fn(), dialog: null }),
}));
vi.mock("./document-editor", () => ({ Editor: () => <p>試験編集本文</p> }));
vi.mock("./document-markdown", () => ({ DocumentMarkdown: () => null }));
vi.mock("./related-tasks", () => ({ RelatedTasks: () => null }));
vi.mock("./note-move", () => ({ NoteGrip: () => null, useNoteSource: () => vi.fn() }));
vi.mock("./note-move-core", () => ({
  ordinary: (d: Detail, s: { id: string; project: string | null }) =>
    d.id === s.id &&
    d.project_id === s.project &&
    d.doc_kind === (s.project === null ? "standalone" : "project_note") &&
    (d.doc_status === "canonical" || d.doc_status === "draft"),
}));
vi.mock("./documents-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./documents-api")>()),
  detail: fixture.detail,
  write: fixture.write,
}));
vi.mock("./resource", () => ({
  Feedback: () => null,
  useResource: (load: (signal: AbortSignal) => Promise<Detail>) => {
    const [data, set] = useState<{ value?: Detail; error?: Error; loading: boolean }>({
      loading: true,
    });
    useEffect(() => {
      const ctrl = new AbortController();
      set({ loading: true });
      void load(ctrl.signal).then(
        (value) => {
          if (!ctrl.signal.aborted) set({ loading: false, value });
        },
        (error) => {
          if (!ctrl.signal.aborted) set({ loading: false, error });
        },
      );
      return () => ctrl.abort();
    }, [load]);
    return { ...data, refresh: vi.fn(), adopt: vi.fn() };
  },
}));
function ordinary(): Detail {
  return {
    id: "note",
    project_id: "project",
    doc_kind: "project_note",
    doc_status: "draft",
    title: "fixture-title",
    content_md: "fixture-content",
    revision: 5,
    is_pinned_context: 0,
    is_favorite: 0,
    created_at: "2026-12-27T00:00:00Z",
    updated_at: "2026-12-27T00:00:00Z",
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
  };
}
const readScope = {
  project: "project",
  conversation: "conversation",
  revision: 1,
  minimumRevision: 5,
  generation: "1",
  displayAllowed: true,
  active: true,
};
beforeEach(() => {
  fixture.detail.mockReset();
  fixture.dirty.mockReset();
  fixture.write.mockReset();
});
afterEach(cleanup);

describe("central DetailView scope gate, artificial detail and dependencies", () => {
  it("uses the central namespace and exposes the editor only after matching proof", async () => {
    fixture.detail.mockResolvedValue(ordinary());
    render(<DocumentDetail id="note" surface="central" readScope={readScope} />);
    await waitFor(() => expect(screen.getByText("試験編集本文")).toBeTruthy());
    expect(fixture.dirty).toHaveBeenCalledWith('central:["conversation","project","note"]', false);
    expect(fixture.write).not.toHaveBeenCalled();
  });
  for (const [name, diff] of [
    ["other member scope", { project_id: "another-project" }],
    ["nonordinary", { doc_kind: "project_primary" }],
    ["below version floor", { revision: 4 }],
  ] as const) {
    it("does not render editing content or actions: " + name, async () => {
      fixture.detail.mockResolvedValue({ ...ordinary(), ...diff });
      render(<DocumentDetail id="note" surface="central" readScope={readScope} />);
      await waitFor(() => expect(screen.getByText("ノートの内容を確認できません")).toBeTruthy());
      expect(screen.queryByText("試験編集本文")).toBeNull();
      expect(screen.queryByText("試験メタ操作")).toBeNull();
      expect(screen.queryByDisplayValue("fixture-title")).toBeNull();
      expect(fixture.write).not.toHaveBeenCalled();
    });
  }
  it("withdraws verified content immediately when its list proof is withdrawn", async () => {
    fixture.detail.mockResolvedValue(ordinary());
    const { rerender } = render(
      <DocumentDetail id="note" surface="central" readScope={readScope} />,
    );
    await waitFor(() => expect(screen.getByText("試験編集本文")).toBeTruthy());
    rerender(
      <DocumentDetail
        id="note"
        surface="central"
        readScope={{ ...readScope, displayAllowed: false }}
      />,
    );
    expect(screen.queryByText("試験編集本文")).toBeNull();
    expect(screen.queryByText("試験メタ操作")).toBeNull();
    expect(fixture.write).not.toHaveBeenCalled();
  });
});
