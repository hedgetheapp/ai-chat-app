// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "../components/markdown";
import type { ConversationDisplayRow, OutboxEngine, OutboxSnapshot } from "../lib/outbox";
import { readNoteIndex } from "./note-index";
import type { NoteScope } from "./note-reference";
import { noteConversationKnown, useNoteReferenceView } from "./use-note-reference-view";

const { listing } = vi.hoisted(() => ({ listing: vi.fn() }));
vi.mock("./documents-api", () => ({ listing }));

const id = "0193cd00-0000-7000-8000-000000000001";
const title = "取得済み機密タイトル";
const md = "[📄 原文ラベル](note:" + id + ")";
function rows(projectId = "p1") {
  return [{ id, title, project_id: projectId, doc_status: "active", is_pinned_context: 0 }];
}
function snapshot(gen: number, denied = false, loggedOut = false, unknown = false) {
  return {
    storageStatus: unknown ? "read_error" : "ready",
    meta: { auth_generation: gen, auth_paused: denied, logged_out: loggedOut },
  } as OutboxSnapshot;
}
function source(initial = snapshot(1)) {
  let state = initial;
  const listeners = new Set<(s: OutboxSnapshot) => void>();
  const engine: Pick<OutboxEngine, "getSnapshot" | "subscribeSnapshot"> = {
    getSnapshot: () => state,
    subscribeSnapshot: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
  return {
    engine,
    emit(next: OutboxSnapshot) {
      state = next;
      for (const listener of [...listeners]) listener(next);
    },
  };
}
function setup(s = source(), initialKnown = true) {
  let liveKnown = initialKnown;
  let last: NoteScope | undefined;
  const open = vi.fn();
  const readLive = () => liveKnown;
  function Harness({ conversation = "c1", project = "p1", known = initialKnown }) {
    const { noteScope, noteView } = useNoteReferenceView(
      s.engine,
      conversation,
      project,
      known,
      readLive,
    );
    last = noteScope;
    return <Markdown content={md} noteView={noteView} onNoteOpen={open} />;
  }
  return {
    Harness,
    s,
    open,
    last: () => last,
    setLiveKnown: (next: boolean) => {
      liveKnown = next;
    },
  };
}
const hidden = () => {
  expect(screen.queryByText(title)).toBeNull();
  expect(screen.queryByRole("button", { name: new RegExp(title) })).toBeNull();
};

beforeEach(() => {
  listing.mockReset();
  listing.mockResolvedValue(rows());
});
afterEach(cleanup);

describe("U-24: observable auth/view invalidation only", () => {
  it("rejects mismatched, failed, incomplete or auth-paused conversation evidence", () => {
    const view = {
      syncError: null,
      hasCaughtUpToBoundary: true,
      displayState: { conversation_id: "c1", rows: [] as ConversationDisplayRow[] },
    };
    expect(noteConversationKnown(view, "other")).toBe(false);
    expect(noteConversationKnown({ ...view, syncError: "failed" }, "c1")).toBe(false);
    expect(noteConversationKnown({ ...view, hasCaughtUpToBoundary: false }, "c1")).toBe(false);
    const paused = {
      kind: "local",
      entry: { conversation_id: "c1", state: "paused_auth" },
    } as ConversationDisplayRow;
    expect(
      noteConversationKnown(
        { ...view, displayState: { ...view.displayState, rows: [paused] } },
        "c1",
      ),
    ).toBe(false);
  });
  it.each([
    ["generation", snapshot(2)],
    ["auth paused", snapshot(1, true)],
    ["logged out", snapshot(1, false, true)],
    ["unavailable storage", snapshot(1, false, false, true)],
  ] as const)(
    "revokes same IDs, title/activation and additional reads: %s",
    async (_name, next) => {
      const { Harness, s, open, last } = setup();
      render(<Harness />);
      const button = await screen.findByRole("button", { name: new RegExp(title) });
      const old = last()!;
      const listener = vi.fn();
      const off = old.subscribe(listener);
      expect(listing).toHaveBeenCalledTimes(1);
      act(() => {
        s.emit(next);
        expect(old.isCurrent()).toBe(false);
        fireEvent.click(button); // even if old DOM has not yet committed the invalidation
      });
      expect(listener).toHaveBeenCalled();
      hidden();
      expect(open).not.toHaveBeenCalled();
      expect(last()).toBeUndefined();
      expect(await readNoteIndex(old, "c1", new AbortController().signal)).toBeNull();
      expect(listing).toHaveBeenCalledTimes(1);
      // Equal restored values do not revive the old incarnation.
      act(() => s.emit(snapshot(1)));
      hidden();
      expect(last()).toBeUndefined();
      expect(listing).toHaveBeenCalledTimes(1);
      off();
    },
  );

  it("does not adopt a late listing after a same-ID generation change", async () => {
    let resolve!: (r: ReturnType<typeof rows>) => void;
    listing.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof rows>>((r) => {
          resolve = r;
        }),
    );
    const { Harness, s, last } = setup();
    render(<Harness />);
    await waitFor(() => expect(listing).toHaveBeenCalledTimes(1));
    const old = last()!;
    act(() => s.emit(snapshot(2)));
    await act(async () => {
      resolve(rows());
    });
    expect(old.isCurrent()).toBe(false);
    hidden();
    expect(last()).toBeUndefined();
    expect(listing).toHaveBeenCalledTimes(1);
  });

  it("preserves ordinary conversation/project-switch invalidation", async () => {
    const { Harness, last } = setup();
    const { rerender } = render(<Harness />);
    await screen.findByRole("button", { name: new RegExp(title) });
    const old = last()!;
    listing.mockResolvedValueOnce(rows("p2"));
    rerender(<Harness conversation="c2" project="p2" />);
    expect(old.isCurrent()).toBe(false);
    expect(await readNoteIndex(old, "c1", new AbortController().signal)).toBeNull();
    await waitFor(() => expect(last()?.projectId).toBe("p2"));
    expect(last()?.conversationId).toBe("c2");
    expect(last()).not.toBe(old);
    expect(listing).toHaveBeenCalledTimes(2);
  });

  it("starts no read under unknown view and revokes on an observed unknown view", async () => {
    const { Harness, last, setLiveKnown, open } = setup(undefined, false);
    const { rerender } = render(<Harness known={false} />);
    hidden();
    expect(listing).not.toHaveBeenCalled();
    setLiveKnown(true);
    rerender(<Harness known />);
    const button = await screen.findByRole("button", { name: new RegExp(title) });
    const old = last()!;
    act(() => {
      setLiveKnown(false);
      fireEvent.click(button);
      expect(old.isCurrent()).toBe(false);
    });
    rerender(<Harness known={false} />);
    hidden();
    expect(open).not.toHaveBeenCalled();
    expect(last()).toBeUndefined();
    expect(listing).toHaveBeenCalledTimes(1);
  });

  it("handles a rejected initial read as no title; no retry", async () => {
    listing.mockRejectedValueOnce(new Error("read failed"));
    const { Harness, s, last } = setup();
    render(<Harness />);
    await waitFor(() => expect(listing).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    await waitFor(() => expect(last()).toBeUndefined());
    hidden();
    act(() => s.emit(snapshot(1)));
    expect(listing).toHaveBeenCalledTimes(1);
  });
});
