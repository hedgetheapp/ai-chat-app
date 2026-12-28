// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DocumentDetail } from "./document-detail-screen";
import type { Detail } from "./documents-api";

// Real DetailView (including its title input), Editor, useResource, useDocumentLeave,
// session and debounce. Provide the app-shell fixtures used by the R2 test; do not
// substitute state, cleanup, composition, read/adopt or save behavior.
const api = vi.hoisted(() => ({ detail: vi.fn(), write: vi.fn() }));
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
  useLocation: ({ select }: { select: (location: { hash: string }) => unknown }) =>
    select({ hash: "" }),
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
vi.mock("./related-tasks", () => ({ RelatedTasks: () => null }));
vi.mock("./note-move", () => ({ NoteGrip: () => null, useNoteSource: () => () => ({}) }));
vi.mock("./documents-api", async (original) => ({
  ...(await original<typeof import("./documents-api")>()),
  detail: api.detail,
  write: api.write,
}));

const base: Detail = {
  id: "a",
  title: "Alpha",
  project_id: "p",
  doc_kind: "project_note",
  doc_status: "draft",
  content_md: "Body",
  revision: 7,
  is_favorite: 0,
  is_pinned_context: 0,
  updated_at: "2026-12-01T00:00:00Z",
  created_at: "2026-12-01T00:00:00Z",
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

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

const panel = (conversation: string) => (
  <DocumentDetail
    id={base.id}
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
const heading = () => screen.getByRole("textbox", { name: "タイトル" }) as HTMLInputElement;
const change = (value: string) => fireEvent.change(heading(), { target: { value } });
const tick = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
let serverDoc: Detail;

beforeEach(() => {
  serverDoc = { ...base };
  api.detail.mockReset().mockImplementation(async () => ({ ...serverDoc }));
  api.write
    .mockReset()
    .mockImplementation(
      async (_path: string, _method: string, payload: { title?: string; content_md?: string }) => {
        serverDoc = {
          ...serverDoc,
          ...(payload.title === undefined ? {} : { title: payload.title }),
          ...(payload.content_md === undefined ? {} : { content_md: payload.content_md }),
          revision: serverDoc.revision + 1,
        };
        return { ...serverDoc };
      },
    );
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unexpected fixture transport")));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openPanel(conversation: string) {
  const first = gate<Detail>();
  const second = gate<Detail>();
  api.detail.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const owner = render(panel(conversation));
  await act(async () => first.resolve({ ...base }));
  const input = (await screen.findByRole("textbox", { name: "タイトル" })) as HTMLInputElement;
  expect(api.detail).toHaveBeenCalledTimes(1);
  expect(input.value).toBe(base.title);
  expect(input.readOnly).toBe(false);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-12-25T12:00:00Z"));
  return async (retained: string) => {
    const retired = heading();
    owner.unmount();
    expect(retired.isConnected).toBe(false);
    render(panel(conversation));
    expect(api.detail).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    await act(async () => second.resolve({ ...base }));
    expect(heading()).not.toBe(retired);
    expect(heading().value).toBe(retained);
    expect(heading().readOnly).toBe(false);
  };
}

async function expectScheduledPatch(value: string) {
  await tick(899);
  expect(api.write).not.toHaveBeenCalled();
  await tick(1);
  expect(api.write).toHaveBeenCalledTimes(1);
  expect(api.write.mock.calls[0]).toEqual([
    "documents/a",
    "PATCH",
    { expected_revision: 7, title: value },
    "a",
  ]);
  await tick(1800);
  expect(api.write).toHaveBeenCalledTimes(1);
}

it("retains interrupted IME input after panel remount; re-edit schedules exactly one PATCH", async () => {
  const remount = await openPanel("s2b-interrupted");
  fireEvent.compositionStart(heading());
  change("Alpha未確定");
  expect(api.write).not.toHaveBeenCalled();
  // No compositionEnd on the retired node.
  await remount("Alpha未確定");
  await tick(901);
  expect(api.write).not.toHaveBeenCalled();
  expect(heading().value).toBe("Alpha未確定");
  change("Alpha確定");
  await expectScheduledPatch("Alpha確定");
});

it("resumes ordinary retained input once on the same-version read without re-edit", async () => {
  const remount = await openPanel("s2b-normal");
  change("ordinary");
  expect(api.write).not.toHaveBeenCalled();
  await remount("ordinary");
  // Keep the existing editedAt-based reservation even across this remount.
  await expectScheduledPatch("ordinary");
});

it("resumes an IME edit whose composition ended before unmount", async () => {
  const remount = await openPanel("s2b-confirmed");
  fireEvent.compositionStart(heading());
  change("Alpha確定");
  fireEvent.compositionEnd(heading());
  await remount("Alpha確定");
  await expectScheduledPatch("Alpha確定");
});

async function expectUnknownAfterRemount(conversation: string, composing: boolean) {
  const pending = gate<Detail>();
  api.write.mockReturnValueOnce(pending.promise);
  const remount = await openPanel(conversation);
  change("in flight");
  await tick(900);
  expect(api.write).toHaveBeenCalledTimes(1);
  expect(api.write.mock.calls[0]).toEqual([
    "documents/a",
    "PATCH",
    { expected_revision: 7, title: "in flight" },
    "a",
  ]);
  if (composing) {
    fireEvent.compositionStart(heading());
    change("new未確定");
  }
  const retained = composing ? "new未確定" : "in flight";
  await remount(retained);
  expect(screen.getByText("保存結果未確認")).toBeTruthy();
  await tick(901);
  expect(api.write).toHaveBeenCalledTimes(1);
  await act(async () => pending.resolve({ ...base, title: "in flight", revision: 8 }));
  await tick(1800);
  expect(heading().value).toBe(retained);
  expect(screen.getByText("保存結果未確認")).toBeTruthy();
  expect(api.write).toHaveBeenCalledTimes(1);
}

it("keeps an in-flight draft unknown, with no additional PATCH after its late response", async () => {
  await expectUnknownAfterRemount("s2b-inflight", false);
});

it("prioritizes unknown when an in-flight PATCH and a new IME composition overlap", async () => {
  await expectUnknownAfterRemount("s2b-inflight-ime", true);
});
