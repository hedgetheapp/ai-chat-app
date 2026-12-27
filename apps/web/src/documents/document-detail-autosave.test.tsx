// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentDetail } from "./document-detail-screen";
import type { Detail } from "./documents-api";

// Exercise the detail screen, real note editor and document request decoder.
// Fake only the boundary and host/navigation; never touch an actual note.
const h = vi.hoisted(() => ({
  request: vi.fn(),
  leave: { current: (): boolean => false },
}));
vi.mock("../tasks/api", () => ({
  request: h.request,
  invalid: () => {
    throw new Error("invalid response");
  },
  Refusal: class extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
    ) {
      super(code);
    }
  },
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  useParams: () => ({ documentId: "note-1" }),
  useSearch: () => ({}),
  useNavigate: () => () => {},
}));
vi.mock("../frame", () => ({
  useProjects: () => ({ projects: [], error: null, isLoading: false }),
}));
vi.mock("../frame/unsaved-changes-context", () => ({
  useRegisterUnsavedChanges: () => {},
  useUnsavedChanges: () => ({ dirtyIds: new Set() }),
}));
vi.mock("../windows", () => ({ useWindows: () => ({ windows: [] }) }));
vi.mock("./use-open-note", () => ({ useOpenNote: () => () => {} }));
vi.mock("./document-create-form", () => ({
  CreateForm: () => null,
  useDocumentLeave: (check: () => boolean) => {
    h.leave.current = check;
    return { dialog: null, ask: (run: () => void) => run() };
  },
}));
vi.mock("./related-tasks", () => ({ RelatedTasks: () => null }));
vi.mock("./document-markdown", () => ({
  DocumentMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));
vi.mock("../components/time", () => ({
  detectUserTimeZone: () => "UTC",
  FullDateTime: ({ value }: { value: string }) => <time>{value}</time>,
}));

let host: HTMLDivElement;
let root: Root;
let doc: Detail;
let patch: ReturnType<typeof vi.fn<(p: Edit) => Promise<{ document: Detail }>>>;
let events: string[];
let onUpdate: EventListener;
let fail: (status: number, code: string) => Error;
type Edit = { expected_revision: number; content_md?: string; title?: string };
function commit(p: Edit) {
  expect(p.expected_revision).toBe(doc.revision);
  doc = {
    ...doc,
    content_md: p.content_md ?? doc.content_md,
    title: p.title ?? doc.title,
    revision: doc.revision + 1,
    updated_at: "2026-01-01T01:01:00Z",
  };
  return { document: { ...doc } };
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T01:00:00Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  doc = {
    id: "note-1",
    doc_kind: "standalone",
    doc_status: "draft",
    project_id: null,
    title: "原題",
    content_md: "元本文",
    revision: 1,
    is_favorite: 0,
    is_pinned_context: 0,
    author: {
      type: "user",
      member_id: null,
      display_name: null,
      model_snapshot: null,
      effort_snapshot: null,
    },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    base_document: null,
    base_document_id: null,
    base_document_revision: null,
    successor_document_id: null,
    latest_canonical_document_id: null,
  };
  patch = vi.fn(async (p: Edit) => commit(p));
  const { Refusal } = await import("../tasks/api");
  // Prototype matches the error type without relying on the real constructor signature.
  fail = (status, code) =>
    Object.assign(Object.create(Refusal.prototype) as Error, { status, code });
  h.request.mockReset().mockImplementation(async (path, _signal, method, payload) => {
    if (path !== "documents/note-1") throw new Error("unexpected path: " + path);
    if (method === "PATCH") return patch(payload);
    if (method && method !== "GET") throw new Error("unexpected method");
    return { document: { ...doc } };
  });
  events = [];
  onUpdate = (e) => {
    events.push((e as CustomEvent<{ id: string }>).detail.id);
  };
  window.addEventListener("notes:document-updated", onUpdate);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.removeEventListener("notes:document-updated", onUpdate);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function open() {
  await act(async () => {
    root.render(<DocumentDetail id="note-1" />);
  });
}
async function time(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
function field() {
  const el = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="本文"]');
  if (!el) throw new Error("detail editor missing");
  return el;
}
async function input(v: string) {
  await act(async () => {
    const el = field();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function button(name: string) {
  return Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === name);
}
describe("ordinary note / detail editor autosave", () => {
  it("waits 900ms after the last edit and commits each acknowledged revision exactly once", async () => {
    await open();
    await time(1500);
    expect(patch).not.toHaveBeenCalled();
    await input("甲");
    await time(899);
    await input("甲乙");
    await time(899);
    expect(patch).not.toHaveBeenCalled();
    expect(h.leave.current()).toBe(true);
    await time(1);
    expect(patch.mock.calls).toEqual([[{ expected_revision: 1, content_md: "甲乙" }]]);
    expect(events).toEqual(["note-1"]);
    expect(h.leave.current()).toBe(false);
    await input("丙");
    await time(900);
    expect(patch.mock.calls[1]).toEqual([{ expected_revision: 2, content_md: "丙" }]);
    expect(events).toEqual(["note-1", "note-1"]);
  });
  it("keeps the latest text typed during a pending save, including a reversion to the old body", async () => {
    let settle!: () => void;
    patch.mockImplementationOnce(
      (p: Edit) =>
        new Promise((resolve) => {
          settle = () => resolve(commit(p));
        }),
    );
    await open();
    await input("first");
    await time(900);
    await input("元本文");
    await time(2000);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(h.leave.current()).toBe(true);
    await act(async () => {
      settle();
    });
    expect(field().value).toBe("元本文");
    await time(1);
    expect(patch.mock.calls[1]).toEqual([{ expected_revision: 2, content_md: "元本文" }]);
  });
  it("holds definite failure, including subsequent input, until the explicit retry", async () => {
    patch.mockRejectedValueOnce(fail(422, "validation_error"));
    await open();
    await input("first");
    await time(900);
    await input("corrected");
    await time(5000);
    expect(events).toEqual([]);
    expect(h.leave.current()).toBe(true);
    expect(patch).toHaveBeenCalledTimes(1);
    const retry = button("再試行");
    expect(retry).toBeDefined();
    await act(async () => {
      retry!.click();
    });
    expect(patch.mock.calls[1]).toEqual([{ expected_revision: 1, content_md: "corrected" }]);
    expect(events).toEqual(["note-1"]);
  });
  it.each(["conflict", "unknown"])("keeps recovery and never blindly retries %s", async (mode) => {
    patch.mockRejectedValueOnce(
      mode === "conflict" ? fail(409, "revision_conflict") : new Error("response lost"),
    );
    await open();
    await input("keep this");
    await time(900);
    await time(5000);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(field().value).toBe("keep this");
    expect(h.leave.current()).toBe(true);
    for (const name of ["最新の内容を確認する", "編集中の本文をコピー", "最新の内容で読み込み直す"])
      expect(button(name)).toBeDefined();
    expect(button("再試行")).toBeUndefined();
  });
});
