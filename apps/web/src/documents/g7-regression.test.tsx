import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Refusal } from "../tasks/api";
import { Editor } from "./document-editor";
import type { Comparison, Doc } from "./documents-api";
import { RelatedTasks } from "./related-tasks";
import { RevisionPeek } from "./revision-review-screen";

const api = vi.hoisted(() => ({
  comparison: vi.fn(),
  detail: vi.fn(),
  related: vi.fn(),
  change: vi.fn(),
  candidates: vi.fn(),
  members: vi.fn(),
  openJob: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ children }: { children: ReactNode }) => <a href="#test">{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({}),
}));
vi.mock("../frame/projects-context", () => ({
  useProjects: () => ({ projects: [], isLoading: false, error: null }),
}));
vi.mock("../board/open-job-detail", () => ({ useOpenJobDetail: () => api.openJob }));
vi.mock("../tasks/api", async (original) => ({
  ...(await original<typeof import("../tasks/api")>()),
  members: api.members,
}));
vi.mock("./document-actions", () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}));
vi.mock("./link-dialog", () => ({
  useLinkProjects: () => ({ readonly: () => false, name: () => "P" }),
  archivedMessage: "archived",
  conflictMessage: "revision_conflict",
  confirmArchived: () => true,
  inOtherProject: () => "",
  updateTaskViews: vi.fn(),
}));
vi.mock("./documents-api", async (original) => ({
  ...(await original<typeof import("./documents-api")>()),
  comparison: api.comparison,
  detail: api.detail,
  relatedTasks: api.related,
  changeLink: api.change,
  taskCandidates: api.candidates,
}));
vi.mock("./resource", async (original) => ({
  ...(await original<typeof import("./resource")>()),
  useOnline: () => true,
}));
beforeEach(() => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function rect(top: number, height: number, width: number) {
  return DOMRect.fromRect({ x: 0, y: top, width, height });
}
function mockGeometry(
  markTop: number,
  markWidth: number,
  source?: {
    rawHeight: number;
    frameHeight?: number;
    rows: Record<number, { top: number; height: number }>;
    emptyRows?: Record<number, number>;
    natural: Record<number, number>;
  },
) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (
      source?.frameHeight &&
      (this.classList.contains("doc-surface") || this.tagName === "TEXTAREA")
    )
      return rect(100, source.frameHeight, 300);
    if (this.classList.contains("doc-raw")) return rect(100, source?.rawHeight ?? 200, 300);
    const emptyTop = source?.emptyRows?.[Number(this.dataset.emptyOffset)];
    if (this.dataset.emptyOffset !== undefined && emptyTop !== undefined) {
      const unit = this.closest<HTMLElement>("[data-start]");
      const delta = unit ? Number(unit.dataset.delta ?? 0) : Number.parseFloat(this.style.top) || 0;
      return rect(100 + emptyTop + delta, 20, 0);
    }
    if (this.classList.contains("doc-current-line")) {
      const unit = this.closest<HTMLElement>("[data-start]");
      return rect(markTop + Number(unit?.dataset.delta ?? 0), 20, markWidth);
    }
    if (this.classList.contains("doc-render-content")) {
      const start = Number(this.parentElement?.dataset.previewStart);
      return rect(100, source?.natural[start] ?? 20, 300);
    }
    if (this.dataset.start !== undefined) {
      const start = Number(this.dataset.start);
      const row = source?.rows[start] ?? { top: start, height: 20 };
      // A repeated measurement sees the shift already applied to the
      // mirror, as the real browser does.
      return rect(100 + row.top + Number(this.dataset.delta ?? 0), row.height, 100);
    }
    return rect(100, 20, 300);
  });
}
function moveSourceCursor(textarea: HTMLTextAreaElement, at: number) {
  textarea.setSelectionRange(at, at);
  fireEvent.select(textarea);
  // sync is also the onScroll path; this explicitly exercises it after
  // applying the native offset, independent of JSDOM selection events.
  fireEvent.scroll(textarea);
}
it("R1: H1 and wrapped H2 inline at natural height, subsequent source moves; selecting and leaving a heading restores the right mode", () => {
  const h1 = "# 短い見出し";
  const h2 = "## 折り返す長い見出しの全文";
  const body = h1 + "\n\n" + h2 + "\n\n本文";
  const second = h1.length + 2;
  const last = second + h2.length + 2;
  const pos = last + 1;
  mockGeometry(180, 40, {
    rawHeight: 100,
    rows: {
      0: { top: 0, height: 20 },
      [h1.length]: { top: 0, height: 40 },
      [second]: { top: 40, height: 20 },
      [second + h2.length]: { top: 40, height: 40 },
      [last]: { top: 80, height: 20 },
    },
    natural: { 0: 27, [second]: 42, [last]: 20 },
  });
  const view = render(
    <Editor title="題" body={body} update={vi.fn()} position={{ a: pos, z: pos, top: 0 }} />,
  );
  const surface = view.container.querySelector<HTMLElement>(".doc-surface");
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  const raw = (start: number) =>
    view.container.querySelector<HTMLElement>(`.doc-raw [data-start='${start}']`);
  const renderAt = (start: number) =>
    view.container.querySelector<HTMLElement>(`.doc-render[data-preview-start='${start}']`);
  const check = () => {
    expect(surface).toContainElement(renderAt(0));
    expect(surface).toContainElement(renderAt(second));
    expect(renderAt(0)?.style.visibility).toBe("visible");
    expect(renderAt(0)?.style.height).toBe("");
    expect(renderAt(0)?.querySelector("h1")?.textContent).toBe("短い見出し");
    expect(renderAt(second)?.style.visibility).toBe("visible");
    expect(renderAt(second)?.style.height).toBe("");
    expect(renderAt(second)?.querySelector("h2")?.textContent).toBe("折り返す長い見出しの全文");
    expect(raw(0)).toHaveClass("doc-mirror");
    expect(raw(second)).toHaveClass("doc-mirror");
    expect(raw(last)).not.toHaveClass("doc-mirror");
    expect(renderAt(0)?.style.top).toBe("0px");
    expect(renderAt(second)?.style.top).toBe("47px");
    expect(raw(last)?.style.top).toBe("29px");
    expect(view.container.querySelector<HTMLElement>(".doc-grid-spacer")?.style.height).toBe(
      "29px",
    );
    expect(Number.parseFloat(renderAt(0)?.style.top ?? "NaN") + 27).toBeLessThanOrEqual(
      Number.parseFloat(renderAt(second)?.style.top ?? "NaN"),
    );
    expect(Number.parseFloat(renderAt(second)?.style.top ?? "NaN") + 42).toBeLessThanOrEqual(
      80 + Number.parseFloat(raw(last)?.style.top ?? "NaN"),
    );
    expect(view.container.querySelector(".doc-overflow-preview")).toBeNull();
    expect(textarea).toHaveValue(body);
  };
  check();
  moveSourceCursor(textarea, 1);
  expect(raw(0)).not.toHaveClass("doc-mirror");
  expect(raw(0)?.textContent).toContain(h1);
  expect(renderAt(0)).toBeNull();
  expect(renderAt(second)?.style.top).toBe("40px");
  expect(raw(second)).toHaveClass("doc-mirror");
  expect(textarea.selectionStart).toBe(1);
  moveSourceCursor(textarea, second + 1);
  expect(renderAt(0)?.style.visibility).toBe("visible");
  expect(raw(second)).not.toHaveClass("doc-mirror");
  expect(raw(second)?.textContent).toContain(h2);
  expect(renderAt(second)).toBeNull();
  expect(textarea.selectionStart).toBe(second + 1);
  moveSourceCursor(textarea, pos);
  check();
});
it("R1: a heading with no additional height is still rendered inside its source position", () => {
  const h = "# 小";
  const body = h + "\n本文",
    last = h.length + 1;
  mockGeometry(120, 20, {
    rawHeight: 40,
    rows: {
      0: { top: 0, height: 20 },
      [h.length]: { top: 0, height: 20 },
      [last]: { top: 20, height: 20 },
    },
    natural: { 0: 20, [last]: 20 },
  });
  const view = render(
    <Editor title="題" body={body} update={vi.fn()} position={{ a: last, z: last, top: 0 }} />,
  );
  expect(
    view.container.querySelector<HTMLElement>(".doc-render[data-preview-start='0']")?.style
      .visibility,
  ).toBe("visible");
  expect(view.container.querySelector(".doc-raw [data-start='0']")).toHaveClass("doc-mirror");
  expect(
    view.container.querySelector<HTMLElement>(`.doc-raw [data-start='${last}']`)?.style.top,
  ).toBe("0px");
});
it("R1-b: synthetic +29 coordinates select the displayed body word/line on multi-click and preserve the source-directed drag", () => {
  const h1 = "# H",
    h2 = "## HEADING",
    first = "alpha beta",
    second = "gamma delta";
  const body = h1 + "\n\n" + h2 + "\n\n" + first + "\n" + second;
  const head2 = body.indexOf(h2),
    a = body.indexOf(first),
    b = body.indexOf(second);
  const rows: Record<number, { top: number; height: number }> = {
    0: { top: 0, height: 20 },
    [h1.length]: { top: 0, height: 40 },
    [head2]: { top: 40, height: 20 },
    [head2 + h2.length]: { top: 40, height: 40 },
    [a]: { top: 80, height: 20 },
    [a + first.length]: { top: 80, height: 20 },
    [b]: { top: 100, height: 20 },
  };
  mockGeometry(180, 40, {
    rawHeight: 120,
    frameHeight: 200,
    rows,
    natural: { 0: 27, [head2]: 42, [a]: 20, [b]: 20 },
  });
  // Supply synthetic per-character Range boxes on the measured source
  // span. JSDOM does not perform text layout, and the native default is
  // explicitly modeled below if the handler does not consume mousedown.
  const prior = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: function (this: Range) {
      if (!(this.startContainer instanceof Text) || this.startContainer !== this.endContainer)
        return [];
      const node = this.startContainer;
      const unit = node.parentElement?.closest<HTMLElement>("[data-start]");
      if (!unit) return [];
      const start = Number(unit.dataset.start),
        row = rows[start];
      if (!row) return [];
      let offset = 0;
      const walker = document.createTreeWalker(unit, NodeFilter.SHOW_TEXT);
      for (let leaf = walker.nextNode(); leaf && leaf !== node; leaf = walker.nextNode()) {
        if (leaf instanceof Text && !leaf.parentElement?.closest("[data-empty-offset]"))
          offset += leaf.length;
      }
      return [
        DOMRect.fromRect({
          x: (offset + this.startOffset) * 8,
          y: 100 + row.top + Number(unit.dataset.delta ?? 0),
          width: Math.max(0, this.endOffset - this.startOffset) * 8,
          height: 20,
        }),
      ];
    },
  });
  try {
    const update = vi.fn();
    const view = render(
      <Editor title="題" body={body} update={update} position={{ a: b, z: b, top: 0 }} />,
    );
    const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
    Object.defineProperty(textarea, "clientWidth", { configurable: true, value: 300 });
    expect(
      view.container.querySelector<HTMLElement>(`.doc-raw [data-start='${a}']`)?.style.top,
    ).toBe("29px");
    function check(start: number, end: number, direction?: "forward" | "backward") {
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([start, end]);
      if (direction && start !== end) expect(textarea.selectionDirection).toBe(direction);
      expect(textarea).toHaveValue(body);
    }
    function down(x: number, y: number, detail: number, extras: MouseEventInit = {}) {
      const event = new MouseEvent("mousedown", {
        button: 0,
        buttons: 1,
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        detail,
        ...extras,
      });
      fireEvent(textarea, event);
      // Baseline counterexample: y=219 means native grid y=119 (second
      // row), while the expanded display contains the first row.
      // Simulate a default selection only if the mousedown was not handled.
      if (!event.defaultPrevented) {
        textarea.setSelectionRange(b, b + 5, "forward");
        fireEvent.select(textarea);
      }
      expect(event.defaultPrevented).toBe(true);
    }
    down(79, 219, 1);
    check(a + 10, a + 10);
    fireEvent.mouseUp(textarea);
    down(79, 219, 2);
    check(a + 6, a + 10, "forward");
    fireEvent.doubleClick(textarea, { clientX: 79, clientY: 219, detail: 2 });
    check(a + 6, a + 10, "forward");
    fireEvent.mouseMove(textarea, { buttons: 1, clientX: 12, clientY: 219 });
    check(a, a + 10, "backward");
    fireEvent.mouseMove(textarea, { buttons: 1, clientX: 12, clientY: 239 });
    check(a + 6, b + 5, "forward");
    fireEvent.mouseUp(textarea);
    down(60, 219, 3);
    check(a, b, "forward");
    fireEvent.mouseUp(textarea);
    textarea.setSelectionRange(a + 6, a + 10, "backward");
    fireEvent.select(textarea);
    down(12, 219, 1, { shiftKey: true });
    check(a + 2, a + 10, "backward");
    fireEvent.mouseUp(textarea);
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      down(2, 219, 1, modifier);
      check(a, a);
      fireEvent.mouseUp(textarea);
    }
    textarea.setSelectionRange(a, a + 5, "backward");
    fireEvent.select(textarea);
    fireEvent.scroll(textarea);
    check(a, a + 5, "backward");
    expect(update).not.toHaveBeenCalled();
  } finally {
    if (prior) Object.defineProperty(Range.prototype, "getClientRects", prior);
    else Reflect.deleteProperty(Range.prototype, "getClientRects");
  }
});
it.each([false, true])(
  "R1-b: non-selected empty line click, Shift and drag hit before newline (trailing marker=%s)",
  (withTail) => {
    const body = withTail ? "# H\n\n本文\n\n末尾\n" : "# H\n\n本文";
    const rows: Record<number, { top: number; height: number }> = {
      0: { top: 0, height: 20 },
      3: { top: 0, height: 40 },
      5: { top: 40, height: 20 },
    };
    if (withTail) {
      rows[7] = { top: 40, height: 40 };
      rows[9] = { top: 80, height: 20 };
      rows[11] = { top: 80, height: 20 };
    }
    mockGeometry(140, 20, {
      rawHeight: withTail ? 120 : 60,
      frameHeight: 200,
      rows,
      natural: { 0: 27, 5: 20, 9: 20 },
      emptyRows: { 4: 20, 8: 60, [body.length]: withTail ? 100 : 40 },
    });
    // Range geometry represents actual UTF-16 source rows, including the
    // zero-width, positive-height rectangle for each LF at its row end.
    // It is deliberately synthetic: JSDOM has no font geometry.
    const prior = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: function (this: Range) {
        if (!(this.startContainer instanceof Text) || this.startContainer !== this.endContainer)
          return [];
        const node = this.startContainer;
        if (node.parentElement?.closest("[data-empty-offset]")) return [];
        const unit = node.parentElement?.closest<HTMLElement>("[data-start]");
        if (!unit) return [];
        let offset = Number(unit.dataset.start);
        const walker = document.createTreeWalker(unit, NodeFilter.SHOW_TEXT);
        for (let leaf = walker.nextNode(); leaf && leaf !== node; leaf = walker.nextNode()) {
          if (leaf instanceof Text && !leaf.parentElement?.closest("[data-empty-offset]"))
            offset += leaf.length;
        }
        const at = offset + this.startOffset;
        const prefix = body.slice(0, at).split("\n");
        const row = prefix.length - 1,
          col = prefix.at(-1)?.length ?? 0;
        const width = body[at] === "\n" ? 0 : Math.max(0, this.endOffset - this.startOffset) * 8;
        return [
          DOMRect.fromRect({
            x: col * 8,
            y: 100 + row * 20 + Number(unit.dataset.delta ?? 0),
            width,
            height: 20,
          }),
        ];
      },
    });
    try {
      const update = vi.fn();
      const view = render(
        <Editor title="題" body={body} update={update} position={{ a: 6, z: 6, top: 0 }} />,
      );
      const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
      Object.defineProperty(textarea, "clientWidth", { configurable: true, value: 300 });
      expect(
        view.container.querySelector<HTMLElement>(".doc-raw [data-start='3']")?.style.top,
      ).toBe("7px");
      expect(view.container.querySelector(".doc-raw [data-empty-offset='4']")).toBeNull();
      function check(start: number, end: number, direction?: "forward" | "backward") {
        expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([start, end]);
        if (direction && start !== end) expect(textarea.selectionDirection).toBe(direction);
        expect(textarea).toHaveValue(body);
      }
      function down(x: number, y: number, extras: MouseEventInit = {}) {
        const event = new MouseEvent("mousedown", {
          button: 0,
          buttons: 1,
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          detail: 1,
          ...extras,
        });
        fireEvent(textarea, event);
        // Do not let an unhandled native fallback accidentally satisfy
        // the intended source range. Model the wrong native row.
        if (!event.defaultPrevented) {
          textarea.setSelectionRange(5, 5);
          fireEvent.select(textarea);
        }
        expect(event.defaultPrevented).toBe(true);
      }
      down(20, 137);
      check(4, 4);
      fireEvent.mouseUp(textarea);
      expect(view.container.querySelector(".doc-raw [data-empty-offset='4']")).not.toBeNull();
      // The selected-line marker must map to the same insertion boundary.
      down(20, 137);
      check(4, 4);
      fireEvent.mouseUp(textarea);
      moveSourceCursor(textarea, 6);
      expect(view.container.querySelector(".doc-raw [data-empty-offset='4']")).toBeNull();
      down(20, 137, { shiftKey: true });
      check(4, 6, "backward");
      fireEvent.mouseUp(textarea);
      moveSourceCursor(textarea, 6);
      down(9, 157);
      check(6, 6);
      const event = new MouseEvent("mousemove", {
        button: 0,
        buttons: 1,
        bubbles: true,
        cancelable: true,
        clientX: 20,
        clientY: 137,
      });
      fireEvent(textarea, event);
      expect(event.defaultPrevented).toBe(true);
      check(4, 6, "backward");
      fireEvent.mouseUp(textarea);
      down(2, 157);
      check(5, 5);
      fireEvent.mouseUp(textarea);
      if (withTail) {
        // A later, separately measured empty row and the final standalone
        // terminal marker are different source positions.
        down(20, 177);
        check(8, 8);
        fireEvent.mouseUp(textarea);
        moveSourceCursor(textarea, 10);
        const marker = view.container.querySelector<HTMLElement>(
          `.doc-raw [data-empty-offset='${body.length}']`,
        );
        expect(marker?.closest("[data-start]")).toBeNull();
        expect(marker?.getBoundingClientRect().top).toBe(207);
        down(20, 217);
        check(body.length, body.length);
        fireEvent.mouseUp(textarea);
      } else {
        // Text without trailing LF retains its end insertion point.
        down(20, 157);
        check(body.length, body.length);
        fireEvent.mouseUp(textarea);
      }
      expect(update).not.toHaveBeenCalled();
    } finally {
      if (prior) Object.defineProperty(Range.prototype, "getClientRects", prior);
      else Reflect.deleteProperty(Range.prototype, "getClientRects");
    }
  },
);
it.each([
  ["空本文", "", 0, 100, 0],
  ["途中空行", "a\n\nb", 2, 120, 0],
  ["終端改行", "a\n", 2, 120, 0],
  ["通常行", "abc", 1, 100, 40],
] as const)("R4: %s", (name, body, at, top, width) => {
  mockGeometry(top, width);
  const view = render(
    <Editor title={name} body={body} update={vi.fn()} position={{ a: at, z: at, top: 0 }} />,
  );
  const band = view.container.querySelector<HTMLElement>(".doc-line-band");
  expect(band?.style.top).toBe(`${top - 100}px`);
  expect(band?.style.height).toBe("20px");
  expect(view.container.querySelectorAll(".doc-current-line")).toHaveLength(1);
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue(body);
});

const doc = (id: string, revision = 1, status: Doc["doc_status"] = "canonical"): Doc => ({
  id,
  project_id: "p",
  doc_status: status,
  revision,
  doc_kind: "project_note",
  title: id,
  content_md: id,
  is_pinned_context: 0,
  is_favorite: 0,
  base_document_id: null,
  base_document_revision: null,
  created_at: "2026-12-24T00:00:00Z",
  updated_at: "2026-12-24T00:00:00Z",
  author: {
    type: "user",
    member_id: null,
    display_name: null,
    model_snapshot: null,
    effort_snapshot: null,
  },
});
const pair = (base: number, proposal: number): Comparison =>
  ({
    base: doc("b", base),
    proposal: {
      ...doc("q", proposal, "proposal"),
      base_document_id: "b",
      base_document_revision: base,
      content_md: `明示した改訂版${proposal}`,
    },
  }) as Comparison;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
it("R2: same ID/updated base, old late response, proposal revision, read failure and disabled base never masquerade as current", async () => {
  const old = deferred<Comparison>(),
    fresh = deferred<Comparison>();
  api.comparison
    .mockResolvedValueOnce(pair(1, 1))
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(fresh.promise)
    .mockResolvedValueOnce(pair(2, 4))
    .mockRejectedValueOnce(Error("read failed"));
  const first = doc("b", 1),
    next = doc("b", 2);
  const view = render(
    <RevisionPeek
      proposalId="q"
      baseId="b"
      baseRevision={1}
      projectId="p"
      baseWitness={first}
      enabled
    />,
  );
  expect(await screen.findByText("比較確認済み：正本 版 1 ／ 改訂案 版 1")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "比較を再読み込み" }));
  view.rerender(
    <RevisionPeek
      proposalId="q"
      baseId="b"
      baseRevision={2}
      projectId="p"
      baseWitness={next}
      enabled
    />,
  );
  expect(screen.queryByText("比較確認済み：正本 版 1 ／ 改訂案 版 1")).toBeNull();
  await act(async () => {
    fresh.resolve(pair(2, 3));
  });
  expect(await screen.findByText("比較確認済み：正本 版 2 ／ 改訂案 版 3")).toBeVisible();
  await act(async () => {
    old.resolve(pair(1, 2));
  });
  expect(screen.getByText("比較確認済み：正本 版 2 ／ 改訂案 版 3")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "比較を再読み込み" }));
  expect(await screen.findByText("比較確認済み：正本 版 2 ／ 改訂案 版 4")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "比較を再読み込み" }));
  expect(await screen.findByText("比較内容を確認できません。")).toBeVisible();
  expect(screen.queryByText(/比較確認済み/)).toBeNull();
  view.rerender(
    <RevisionPeek
      proposalId="q"
      baseId="b"
      baseRevision={2}
      projectId="p"
      baseWitness={next}
      enabled={false}
    />,
  );
  expect(
    screen.getByText("正本の現行状態を確認できないため、比較を保留しています。"),
  ).toBeVisible();
  expect(api.comparison).toHaveBeenCalledTimes(5);
});
it.each([new Error("response lost"), new Refusal(409, "revision_conflict", null)])(
  "R3: ambiguous or conflicting unlink blocks writes; old row is explicitly historical until readback",
  async (failure) => {
    const note = doc("b");
    api.related
      .mockResolvedValueOnce([
        {
          id: "task",
          title: "確認タスク",
          owner_type: "user",
          owner_member_id: null,
          revision: 1,
          project_id: "p",
          task_status: "todo",
          scheduled_date: null,
          link_type: "manual",
          linked_job_id: null,
        },
      ])
      .mockResolvedValueOnce([]);
    api.detail.mockResolvedValue(note);
    api.change.mockRejectedValueOnce(failure);
    api.members.mockResolvedValue([]);
    api.candidates.mockResolvedValue([]);
    render(<RelatedTasks doc={note} consumePicker={() => {}} />);
    expect(
      await screen.findByRole("heading", { name: "このノートに紐づくタスク（1）" }),
    ).toBeVisible();
    const button = screen.getByRole("button", { name: "解除" });
    fireEvent.click(button);
    expect(
      await screen.findByRole("heading", { name: "このノートに紐づくタスク（件数未確認）" }),
    ).toBeVisible();
    await waitFor(() => expect(api.change).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/以下は前回取得時の記録/)).toBeVisible();
    expect(button).toBeDisabled();
    const region = screen.getByRole("region", { name: "関連タスク" });
    const retry = await within(region).findByRole("button", { name: "再読み込み" });
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);
    expect(
      await screen.findByRole("heading", { name: "このノートに紐づくタスク（0）" }),
    ).toBeVisible();
    expect(screen.getByText("紐づいているタスクはありません")).toBeVisible();
    expect(api.change).toHaveBeenCalledTimes(1);
  },
);
