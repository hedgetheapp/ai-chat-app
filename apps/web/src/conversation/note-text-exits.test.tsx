// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundNoteTitle, Markdown, type MarkdownProps } from "../components/markdown";
import { prepareVisibleNoteText } from "../lib/markdown/pipeline";
import { indexDisplayedQuotes } from "./conversation-view";
import { MessageRow, type MessageRowProps } from "./message-row";

vi.mock("../board", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../board")>()),
  useOpenJobDetail: () => () => {},
}));
vi.mock("./stage-one", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./stage-one")>()),
  usePreview: () => [],
}));

const id = "01900000-0000-7000-8000-000000000001";
const link = "[旧見出し](note:" + id + ' "旧補足")';
const body = "本文 " + link + "\r\n次行 [通常](https://example.com/path)";
const makeRow = (content_md = body) =>
  ({
    kind: "confirmed",
    display_category: "normal",
    message_id: "m1",
    message: {
      id: "m1",
      conversation_id: "c1",
      project_id: "p1",
      content_md,
      turn_seq: 1,
      created_at: "2026-01-01T00:00:00Z",
      delivery_status: "accepted",
      sender_type: "user",
    },
  }) as unknown as MessageRowProps["row"];

function binding() {
  let active = true;
  const listeners = new Set<() => void>();
  const scope = {
    conversationId: "c1",
    projectId: "p1",
    revision: "v1",
    isCurrent: () => active,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
  // Brand is intentionally confined to synthetic fixtures (real UI gets readNoteIndex).
  const view = {
    conversationId: "c1",
    scope,
    index: { scope, notes: [{ id, title: "現行見出し", pinned: false }] },
  } as unknown as NonNullable<MarkdownProps["noteView"]>;
  return {
    view,
    revoke(notify = true) {
      active = false;
      if (notify) for (const f of listeners) f();
    },
  };
}
function fixture(view?: MarkdownProps["noteView"]) {
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Android");
  const row = makeRow();
  const props: MessageRowProps = {
    row,
    allRows: [row],
    stageOne: true,
    jobsForOrigin: [],
    membersById: new Map(),
    projects: [],
    isMainConversation: false,
    viewProjectId: "p1",
    isThread: false,
    isArchived: false,
    hasZeroEnabledProviders: false,
    hasCaughtUpToBoundary: true,
    hasSyncError: false,
    frozenNowMs: null,
    noteView: view,
    onSyncNow: async () => true,
  };
  const writeText = vi.fn(async (_: string) => {});
  vi.stubGlobal(
    "navigator",
    Object.create(window.navigator, { clipboard: { value: { writeText } } }),
  );
  const { container } = render(<MessageRow {...props} />);
  const bubble = container.querySelector<HTMLElement>("[data-cv-bubble]");
  if (!bubble) throw new Error("ordinary bubble missing");
  fireEvent.keyDown(bubble, { key: "Enter" });
  return { writeText, row };
}
function quote(row: MessageRowProps["row"], view?: MarkdownProps["noteView"]) {
  return indexDisplayedQuotes([row], "c1", new Map(), boundNoteTitle(view, "c1")).get("m1")
    ?.excerpt;
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ordinary UI note text exits", () => {
  for (const state of ["no-binding", "current", "revoked"] as const) {
    it(state + ": copy, selection and quote use the current visible label", () => {
      const b = binding(),
        view = state === "no-binding" ? undefined : b.view;
      const { row, writeText } = fixture(view);
      if (state === "revoked") act(() => b.revoke());
      const label = state === "current" ? "現行見出し" : "ノート参照";
      expect(document.querySelector(".cv-selectable-source")?.textContent).toBe(
        body.replace(link, label),
      );
      expect(quote(row, view)).toBe("本文 " + label);
      fireEvent.click(screen.getByTestId("message-copy-m1"));
      expect(writeText).toHaveBeenCalledWith(body.replace(link, label));
    });
  }
  it("old clipboard callback checks permission even before React re-renders", () => {
    const b = binding();
    const { writeText } = fixture(b.view);
    b.revoke(false);
    fireEvent.click(screen.getByTestId("message-copy-m1"));
    expect(writeText).toHaveBeenCalledWith(body.replace(link, "ノート参照"));
  });
  it("unknown ID and wrong conversation do not render stale authority", () => {
    const { view } = binding(),
      renderText = prepareVisibleNoteText(link);
    expect(renderText(boundNoteTitle(view, "other"))).toBe("ノート参照");
    expect(renderText(boundNoteTitle({ ...view, index: { ...view.index, notes: [] } }, "c1"))).toBe(
      "ノート参照",
    );
    expect(renderText(boundNoteTitle({ ...view, scope: { ...view.scope } }, "c1"))).toBe(
      "ノート参照",
    );
  });
  it("transforms before taking first line; link labels may span lines and contain escapes", () => {
    const source = "[以前の\n題名](note:" + id + ")\n後";
    expect(quote(makeRow(source))).toBe("ノート参照");
    expect(prepareVisibleNoteText("[旧\\]名](note&#58;" + id + ")")()).toBe("ノート参照");
  });
  it("reference definition metadata is not an alternate source of ID or old title", () => {
    const t = prepareVisibleNoteText("[旧題][alias]\n\n[alias]: note:" + id + ' "旧補足"')();
    expect(t).toBe("ノート参照\n\n");
  });
  it("ordinary Markdown, line endings, inline/fenced code are preserved byte for byte", () => {
    const plain =
      "🙂 本文\r\n[通常](https://example.com/)\r\n`" +
      link +
      "`\r\n\r\n```md\r\n" +
      link +
      "\r\n```";
    expect(prepareVisibleNoteText(plain)()).toBe(plain);
  });
  it("code-block copy keeps its literal payload, independent of adjacent protected prose", () => {
    const fence = "```md\n" + link + "\n```",
      writeText = vi.fn(async (_: string) => {});
    vi.stubGlobal(
      "navigator",
      Object.create(window.navigator, { clipboard: { value: { writeText } } }),
    );
    const { rerender, container } = render(<Markdown content={fence} />);
    fireEvent.click(screen.getByRole("button"));
    const control = writeText.mock.calls.at(-1)?.[0];
    expect(control?.trimEnd()).toBe(link);
    rerender(<Markdown key="mixed" content={link + "\n\n" + fence} />);
    expect(container.textContent).toContain("ノート参照");
    fireEvent.click(screen.getByRole("button"));
    expect(writeText.mock.calls.at(-1)?.[0]).toBe(control);
  });
});
