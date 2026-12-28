// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentDetail } from "./document-detail-screen";
import { type Detail, detail, write } from "./documents-api";

const trace = vi.hoisted(() => ({
  dirty: vi.fn(),
  projects: [{ id: "p", status: "active", name: "P" }],
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="#fixture">{children}</a>,
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
  useParams: () => ({}),
}));
vi.mock("../frame", () => ({
  useProjects: () => ({ projects: trace.projects, isLoading: false, error: null }),
}));
vi.mock("../frame/unsaved-changes-context", () => ({
  useRegisterUnsavedChanges: trace.dirty,
  useUnsavedChanges: () => ({ dirtyIds: new Set() }),
}));
vi.mock("../windows", () => ({ useWindows: () => ({ windows: [] }) }));
vi.mock("../components/time", () => ({ FullDateTime: () => null }));
vi.mock("../tasks/api", () => ({
  Refusal: class extends Error {
    status: number;
    code: string;
    constructor(status: number) {
      super("fixture");
      this.status = status;
      this.code = "fixture";
    }
  },
}));
vi.mock("./documents-api", () => ({
  detail: vi.fn(),
  write: vi.fn(),
  docPath: (id: string) => "documents/" + id,
  authorText: () => "fixture",
  formatNoteDateTime: () => "fixture",
  kindNames: { project_note: "一般ノート" },
  statusNames: { draft: "下書き" },
  changes: (b: Detail, t: string, c: string) => ({
    ...(b.title !== t && { title: t }),
    ...(b.content_md !== c && { content_md: c }),
  }),
}));
vi.mock("./document-actions", () => ({
  Actions: ({ readonly }: { readonly: boolean }) => (
    <button type="button" disabled={readonly}>
      fixture既存メタ操作
    </button>
  ),
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("./document-create-form", () => ({
  CreateForm: () => null,
  useDocumentLeave: () => ({ ask: (f: () => void) => f(), dialog: null }),
}));
vi.mock("./document-editor", () => ({
  Editor: ({
    title,
    body,
    update,
    readOnly,
  }: {
    title: string;
    body: string;
    update: (t: string, b: string) => void;
    readOnly: boolean;
  }) => (
    <textarea
      aria-label="fixture本文"
      readOnly={readOnly}
      value={body}
      onChange={(e) => update(title, e.target.value)}
    />
  ),
}));
vi.mock("./document-markdown", () => ({
  DocumentMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));
vi.mock("./related-tasks", () => ({ RelatedTasks: () => null }));
vi.mock("./revision-state", () => ({ approvalNotices: new Map() }));
vi.mock("./use-open-note", () => ({ useOpenNote: () => vi.fn() }));
// No service request. Model the existing Resource read/adopt boundary, including
// delayed completion and cancellation; no claim is made about actual Resource integration.
vi.mock("./resource", async () => {
  const { useState, useEffect } = await import("react");
  return {
    Feedback: () => null,
    useResource: (load: (s: AbortSignal) => Promise<Detail>) => {
      const [state, set] = useState<{ value: Detail | null; loading: boolean; error: unknown }>({
        value: null,
        loading: true,
        error: null,
      });
      useEffect(() => {
        const ctl = new AbortController();
        set((s) => ({ ...s, loading: true, error: null }));
        void load(ctl.signal).then(
          (value) => {
            if (!ctl.signal.aborted) set({ value, loading: false, error: null });
          },
          (error) => {
            if (!ctl.signal.aborted) set((s) => ({ ...s, loading: false, error }));
          },
        );
        return () => ctl.abort();
      }, [load]);
      return {
        ...state,
        refresh: async () => null,
        adopt: (value: Detail) => set({ value, loading: false, error: null }),
      };
    },
  };
});
const doc: Detail = {
  id: "n",
  project_id: "p",
  doc_kind: "project_note",
  doc_status: "draft",
  title: "CURRENT TITLE",
  content_md: "CURRENT BODY",
  revision: 7,
  updated_at: "2026-01-01T00:00:00Z",
  created_at: "2026-01-01T00:00:00Z",
  is_favorite: 0,
  is_pinned_context: 0,
  base_document_id: null,
  base_document_revision: null,
  author: {
    type: "user",
    member_id: null,
    display_name: null,
    model_snapshot: null,
    effort_snapshot: null,
  },
  base_document: null,
  successor_document_id: null,
  latest_canonical_document_id: null,
};
const show = (conversation: string) => (
  <DocumentDetail
    id={doc.id}
    chrome="panel"
    surface="panel"
    readScope={{
      conversation,
      project: "p",
      minimumRevision: 7,
      revision: 7,
      displayAllowed: true,
    }}
  />
);
const body = () =>
  screen.findByRole("textbox", { name: "fixture本文" }) as Promise<HTMLTextAreaElement>;
beforeEach(() => {
  vi.mocked(detail).mockReset().mockResolvedValue(doc);
  vi.mocked(write).mockReset();
  trace.dirty.mockClear();
});
afterEach(cleanup);

describe("same scoped panel after its owner unmounts", () => {
  it("restores an unsent edit after a fresh read and resumes the existing autosave once", async () => {
    const view = render(show("r1-normal"));
    fireEvent.change(await body(), { target: { value: "retained" } });
    view.unmount();
    expect(write).not.toHaveBeenCalled();
    vi.mocked(write).mockResolvedValue({ ...doc, revision: 8, content_md: "retained" });
    render(show("r1-normal"));
    expect((await body()).value).toBe("retained");
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1), { timeout: 2500 });
    expect(write).toHaveBeenCalledWith(
      "documents/n",
      "PATCH",
      {
        expected_revision: 7,
        content_md: "retained",
      },
      "n",
    );
  });
  it("keeps an in-flight edit unknown; another mount cannot consume its late success or retry", async () => {
    let finish!: (saved: Detail) => void;
    vi.mocked(write).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const view = render(show("r1-uncertain"));
    fireEvent.change(await body(), { target: { value: "in flight" } });
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1), { timeout: 2500 });
    view.unmount();
    render(show("r1-uncertain"));
    expect((await body()).value).toBe("in flight");
    expect(screen.getByText("保存結果未確認")).toBeTruthy();
    await act(async () => finish({ ...doc, revision: 8, content_md: "in flight" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1050));
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(screen.getByText("保存結果未確認")).toBeTruthy();
    expect((await body()).value).toBe("in flight");
  });
});
