// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown, type MarkdownProps } from "./markdown";

const id = "12345678-1234-7123-8123-123456789abc";
const missing = "12345678-1234-7123-8123-123456789def";
const content = "[ignored](note:" + id + ")";
type View = NonNullable<MarkdownProps["noteView"]>;

function fixture() {
  let live = true;
  const listeners = new Set<() => void>();
  const conversationId = "12345678-1234-4123-8123-123456789001";
  const projectId = "12345678-1234-4123-8123-123456789002";
  const scope: View["scope"] = {
    conversationId,
    projectId,
    revision: conversationId + ":" + projectId,
    isCurrent: () => live,
    subscribe: (notify) => {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
  };
  // The title listing is an already-authorized fixture, not a mock of the detail-read decision.
  const index = { scope, notes: [{ id, title: "確認済みノート" }] } as unknown as View["index"];
  return {
    noteView: { conversationId, scope, index },
    invalidate() {
      live = false;
      for (const notify of listeners) notify();
    },
  };
}

describe("U-24 explicit note open from the current title index", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  const show = (props: MarkdownProps) => act(() => root.render(<Markdown {...props} />));

  it("passes the resolved ID and exact native button, only after activation", () => {
    const { noteView } = fixture();
    const open = vi.fn();
    show({ content, noteView, onNoteOpen: open });
    const button = host.querySelector<HTMLButtonElement>("button.cv-note-chip");
    expect(button?.textContent).toBe("確認済みノート");
    expect(button?.type).toBe("button");
    expect(button?.tabIndex).toBe(0); // native Enter/Space activation, no second custom key handler
    expect(host.querySelector("[href], [data-note-slot]")).toBeNull();
    expect(host.innerHTML).not.toContain(id);
    expect(open).not.toHaveBeenCalled();
    act(() => button!.click());
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(id, button);
  });

  it("keeps resolved titles passive on surfaces that do not opt in", () => {
    show({ content, noteView: fixture().noteView });
    expect(host.querySelector("span.cv-note-chip")?.textContent).toBe("確認済みノート");
    expect(host.querySelector("a, button, [role=button], [tabindex]")).toBeNull();
  });

  it("unresolved or invalid references stay inert, and author HTML cannot create a slot", () => {
    const open = vi.fn();
    show({
      content:
        "[unknown](note:" + missing + ') [invalid](note:) <span data-note-slot="0">spoof</span>',
      noteView: fixture().noteView,
      onNoteOpen: open,
    });
    expect(host.textContent).toContain("ノート参照");
    expect(host.textContent).not.toContain("unknown");
    expect(host.querySelector("a, button, .cv-note-chip, [data-note-slot]")).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("rejects a click after scope revocation even before the invalidation render commits", () => {
    const { noteView, invalidate } = fixture();
    const open = vi.fn();
    show({ content, noteView, onNoteOpen: open });
    const old = host.querySelector<HTMLButtonElement>("button.cv-note-chip");
    expect(old).not.toBeNull();
    act(() => {
      invalidate();
      old!.click();
    });
    expect(open).not.toHaveBeenCalled();
    expect(host.textContent).toBe("ノート参照");
    expect(host.querySelector("a, button, .cv-note-chip, [data-note-slot]")).toBeNull();
    expect(host.innerHTML).not.toContain(id);
  });
});
