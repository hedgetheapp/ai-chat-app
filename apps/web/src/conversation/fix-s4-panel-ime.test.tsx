import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Detail } from "../documents/documents-api";
import { ProjectsProvider } from "../frame/projects-context";
import { UnsavedChangesProvider } from "../frame/unsaved-changes-context";
import { WindowsProvider } from "../windows";
import { CompanionNotes } from "./companion-notes";

let sequence = 0;
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function doc(id: string): Detail {
  return {
    id,
    title: id,
    revision: 5,
    project_id: null,
    doc_kind: "standalone",
    doc_status: "draft",
    content_md: "",
    updated_at: id === "A" ? "2026-12-02" : "2026-12-01",
    created_at: "2026-12-01",
    is_favorite: 0,
    is_pinned_context: 0,
    base_document_id: null,
    base_document_revision: null,
    base_document: null,
    latest_canonical_document_id: null,
    successor_document_id: null,
    author: {
      type: "user",
      member_id: null,
      display_name: null,
      model_snapshot: null,
      effort_snapshot: null,
    },
  };
}

// Exercise the real coalescer, list, scoped detail/editor, providers and IME handlers.
// The only fake is HTTP: pause exactly the list response selected by a test.
async function mount(controlClock = false) {
  const docs = [doc("A"), doc("B")];
  const patches: unknown[] = [];
  const reads: string[] = [];
  let hold: (() => Promise<Response>) | null = null;
  const choices = new Map<string, string>();
  const scope = { conversation: `s4-${++sequence}`, project: null, locked: false };
  const json = (data: unknown) => Response.json(data);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), "https://local.test").pathname;
    if (path === "/api/v1/projects") return json({ projects: [] });
    if (path === "/api/v1/documents/unaffiliated") {
      reads.push("list");
      const next = hold;
      hold = null;
      return next ? next() : json({ documents: docs });
    }
    const row = docs.find((d) => path === `/api/v1/documents/${d.id}`);
    if (!row) throw new Error(`Unexpected path: ${path}`);
    if (init.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { title: string; expected_revision: number };
      patches.push(body);
      row.title = body.title;
      row.revision++;
    }
    return json({ document: row });
  });
  const route = createRootRoute({
    component: () => (
      <ProjectsProvider>
        <UnsavedChangesProvider>
          <WindowsProvider>
            <CompanionNotes scope={scope} choices={choices} onOpenCreateArea={() => {}} />
          </WindowsProvider>
        </UnsavedChangesProvider>
      </ProjectsProvider>
    ),
  });
  const router = createRouter({
    routeTree: route,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
  const input = await screen.findByRole("textbox", { name: "タイトル" });
  expect(input).toHaveValue("A");
  if (controlClock) vi.useFakeTimers();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "A変換中" } });
  const notify = (id: string) =>
    act(() => {
      window.dispatchEvent(new CustomEvent("notes:document-updated", { detail: { id } }));
    });
  async function pending(id: string) {
    let release!: (r: Response) => void;
    const response = new Promise<Response>((r) => {
      release = r;
    });
    hold = () => response;
    const before = reads.length;
    notify(id);
    if (controlClock) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(reads.length).toBe(before + 1);
    } else {
      await waitFor(() => expect(reads.length).toBe(before + 1));
    }
    return (r: Response) =>
      act(async () => {
        release(r);
      });
  }
  return { input, patches, pending, docs, notify };
}

it("keeps A's composing DOM through B's pending and confirmed list; saves once only after commit", async () => {
  const { input, patches, pending, docs } = await mount(true);
  const finish = await pending("B");
  expect(screen.queryByRole("textbox", { name: "タイトル" })).toBe(input);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(patches).toEqual([]);
  await finish(
    Response.json({ documents: docs.map((d) => (d.id === "B" ? { ...d, revision: 6 } : d)) }),
  );
  expect(screen.queryByRole("textbox", { name: "タイトル" })).toBe(input);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(patches).toEqual([]);
  expect(input).toHaveValue("A変換中");
  fireEvent.compositionEnd(input);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(patches).toEqual([{ expected_revision: 5, title: "A変換中" }]);
});

it("withdraws A's DOM on A's own notification", async () => {
  const { input, patches, pending, docs } = await mount();
  const finish = await pending("A");
  expect(input.isConnected).toBe(false);
  await finish(Response.json({ documents: docs }));
  expect(patches).toEqual([]);
});

it("withdraws prior proof when the list fails", async () => {
  const { input, patches, pending } = await mount();
  const finish = await pending("B");
  await finish(Response.json({ error: "offline" }, { status: 503 }));
  await screen.findByText("ノート一覧を確認できません");
  expect(input.isConnected).toBe(false);
  expect(patches).toEqual([]);
});

it("does not keep A if the new list lacks its row", async () => {
  const { input, patches, pending, docs } = await mount();
  const finish = await pending("B");
  await finish(Response.json({ documents: docs.filter((d) => d.id !== "A") }));
  expect(input.isConnected).toBe(false);
  expect(patches).toEqual([]);
});

it("revokes already retained proof on A even while B's read is pending", async () => {
  const { input, patches, pending, docs, notify } = await mount();
  const finish = await pending("B");
  expect(input.isConnected).toBe(true);
  notify("A");
  expect(input.isConnected).toBe(false);
  await finish(Response.json({ documents: docs }));
  expect(patches).toEqual([]);
});

it("rejects an ambiguous project membership instead of displaying cached A", async () => {
  const { input, patches, pending, docs } = await mount();
  const finish = await pending("B");
  await finish(
    Response.json({
      documents: docs.map((d) => (d.id === "A" ? { ...d, project_id: "other" } : d)),
    }),
  );
  await screen.findByText("ノート一覧を確認できません");
  expect(input.isConnected).toBe(false);
  expect(screen.queryByRole("textbox", { name: "タイトル" })).not.toBeInTheDocument();
  expect(patches).toEqual([]);
});
