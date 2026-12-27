// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
vi.mock("./related-tasks", () => ({
  RelatedTasks: () => <button type="button">既存タスクを紐づける</button>,
}));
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

describe("the move destination is the final scoped central editor", () => {
  it("proves the staged destination before adoption and registers central unsaved state without S20", async () => {
    const ready = vi.fn(),
      refuse = vi.fn(),
      close = vi.fn();
    const target = {
      t: "move-token",
      draftSlot: {},
      project: "project",
      minimumRevision: 5,
      ready,
      refuse,
      close,
    };
    const scope = { ...readScope, conversation: "r1-adopt", generation: target.t };
    let resolve!: (value: Detail) => void;
    fixture.detail.mockImplementation(
      () =>
        new Promise<Detail>((r) => {
          resolve = r;
        }),
    );
    const view = (adopted: boolean) => (
      <DocumentDetail
        id="note"
        surface="central"
        readScope={{ ...scope, staged: !adopted, active: adopted }}
        moveTarget={{ ...target, adopted }}
      />
    );
    const mount = render(view(false));
    expect(screen.queryByText("ノートの所属を確認できません")).toBeNull();
    expect(ready).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
    resolve(ordinary());
    await waitFor(() => expect(ready).toHaveBeenCalledWith(target.t));
    expect(refuse).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
    mount.rerender(view(true));
    const input = await screen.findByRole("textbox", { name: "タイトル" });
    expect((input as HTMLInputElement).readOnly).toBe(false);
    fireEvent.change(input, { target: { value: "central edit" } });
    expect(fixture.dirty).toHaveBeenCalledWith('central:["r1-adopt","project","note"]', true);
    expect(screen.queryByText(/このノートに紐づくタスク/)).toBeNull();
    expect(screen.queryByRole("button", { name: /既存タスクを紐づける/ })).toBeNull();
    expect(fixture.detail).toHaveBeenCalledTimes(1);
  });
  it("refuses a stale fetched revision without revealing an editor or signaling ready", async () => {
    fixture.detail.mockResolvedValue({ ...ordinary(), revision: 4 });
    const ready = vi.fn(),
      refuse = vi.fn();
    render(
      <DocumentDetail
        id="note"
        surface="central"
        readScope={{
          ...readScope,
          conversation: "r1-low",
          generation: "low",
          active: false,
          staged: true,
        }}
        moveTarget={{
          project: "project",
          t: "low",
          minimumRevision: 5,
          adopted: false,
          draftSlot: {},
          ready,
          refuse,
          close: vi.fn(),
        }}
      />,
    );
    await waitFor(() => expect(refuse).toHaveBeenCalledWith("low"));
    expect(ready).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(fixture.write).not.toHaveBeenCalled();
  });
});
