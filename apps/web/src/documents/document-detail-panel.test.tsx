// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Refusal } from "../tasks/api";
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
const scope = {
  conversation: "c",
  project: "p",
  revision: 1,
  minimumRevision: 7,
  displayAllowed: true,
};
const editor = (
  extra: Partial<typeof scope & { staged: boolean; generation: string; locked: boolean }> = {},
  proof?: { ready: () => void; fail: () => void },
) => (
  <DocumentDetail
    id="n"
    surface="panel"
    chrome="panel"
    readScope={{ ...scope, ...extra }}
    panelProof={proof}
  />
);
beforeEach(() => {
  vi.mocked(detail).mockReset();
  vi.mocked(write).mockReset();
  trace.dirty.mockClear();
});
afterEach(cleanup);
describe("scoped panel mounts the existing DetailView only after actual verified read", () => {
  it("pending -> authorized: editor and existing metadata control appear; open alone never writes", async () => {
    let resolve!: (d: Detail) => void;
    vi.mocked(detail).mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    render(editor());
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    expect(screen.queryByText("CURRENT BODY")).toBeNull();
    await act(async () => resolve(doc));
    expect(
      ((await screen.findByRole("textbox", { name: "タイトル" })) as HTMLInputElement).value,
    ).toBe(doc.title);
    expect(screen.getByRole("textbox", { name: "fixture本文" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "fixture既存メタ操作" })).toBeTruthy();
    expect(write).not.toHaveBeenCalled();
  });
  it.each([403, 401, 500])("read refusal/unknown %s: no editor and no mutation", async (status) => {
    const failure =
      status === 500
        ? Error("fixture unavailable")
        : new (Refusal as unknown as new (s: number) => Refusal)(status);
    vi.mocked(detail).mockRejectedValue(failure);
    render(editor());
    await screen.findByText(
      status === 500 ? "ノートの内容を確認できません" : "このノートは閲覧できません",
    );
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "fixture本文" })).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });
  it.each([
    { project_id: "other" },
    { revision: 6 },
    { doc_kind: "project_primary" },
    { id: "another" },
  ] as const)("wrong owner/identity/kind/version: %j", async (change) => {
    vi.mocked(detail).mockResolvedValue({ ...doc, ...change });
    render(editor());
    await screen.findByText("ノートの内容を確認できません");
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });
  it("same-scope list invalidation masks title and draft; old scope cannot leak after switch", async () => {
    vi.mocked(detail).mockResolvedValueOnce(doc);
    let resolve!: (d: Detail) => void;
    vi.mocked(detail).mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const view = render(editor());
    await screen.findByRole("textbox", { name: "タイトル" });
    fireEvent.change(screen.getByRole("textbox", { name: "fixture本文" }), {
      target: { value: "PRIVATE DRAFT" },
    });
    view.rerender(editor({ displayAllowed: false }));
    expect(screen.queryByRole("textbox", { name: "fixture本文" })).toBeNull();
    view.rerender(editor({ conversation: "new-c" }));
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    await act(async () => resolve({ ...doc, content_md: "NEW BODY", title: "NEW TITLE" }));
    expect(
      ((await screen.findByRole("textbox", { name: "fixture本文" })) as HTMLTextAreaElement).value,
    ).toBe("NEW BODY");
    expect(write).not.toHaveBeenCalled();
  });
  it("panel dirty registration is independent of the existing full editor", async () => {
    vi.mocked(detail).mockResolvedValue(doc);
    render(
      <>
        <div data-testid="full">
          <DocumentDetail id="n" />
        </div>
        <div data-testid="panel">{editor()}</div>
      </>,
    );
    await waitFor(() =>
      expect(screen.getAllByRole("textbox", { name: "タイトル" })).toHaveLength(2),
    );
    fireEvent.change(
      within(screen.getByTestId("panel")).getByRole("textbox", { name: "fixture本文" }),
      { target: { value: "local panel edit" } },
    );
    expect(trace.dirty).toHaveBeenCalledWith("s18:n", false);
    expect(trace.dirty).toHaveBeenCalledWith('panel:["c","n"]', true);
  });
  it("staged editor provides readiness from actual final read and adoption consumes no second GET", async () => {
    const ready = vi.fn(),
      fail = vi.fn();
    let resolve!: (d: Detail) => void;
    vi.mocked(detail).mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const view = render(editor({ staged: true, generation: "token" }, { ready, fail }));
    expect(ready).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    await act(async () => resolve(doc));
    await waitFor(() => expect(ready).toHaveBeenCalled());
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    view.rerender(editor({ staged: false, generation: "token" }, { ready, fail }));
    expect(await screen.findByRole("textbox", { name: "タイトル" })).toBeTruthy();
    expect(detail).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
  });
  it("staged final read failure emits fail, never ready", async () => {
    vi.mocked(detail).mockRejectedValue(Error("fixture"));
    const ready = vi.fn(),
      fail = vi.fn();
    render(editor({ staged: true, generation: "token" }, { ready, fail }));
    await waitFor(() => expect(fail).toHaveBeenCalled());
    expect(ready).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
  });
  it("existing save endpoint is reused and a 403 response masks the editor without a retry", async () => {
    vi.mocked(detail).mockResolvedValue(doc);
    vi.mocked(write).mockRejectedValue(new (Refusal as unknown as new (s: number) => Refusal)(403));
    render(editor());
    const body = await screen.findByRole("textbox", { name: "fixture本文" });
    fireEvent.change(body, { target: { value: "local edit" } });
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1), { timeout: 2200 });
    expect(write).toHaveBeenCalledWith(
      "documents/n",
      "PATCH",
      { expected_revision: 7, content_md: "local edit" },
      "n",
    );
    await screen.findByText("このノートは閲覧できません");
    expect(screen.queryByRole("textbox", { name: "fixture本文" })).toBeNull();
  });
});
