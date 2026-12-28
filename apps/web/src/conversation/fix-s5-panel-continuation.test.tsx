import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { Detail } from "../documents/documents-api";
import { ProjectsProvider } from "../frame/projects-context";
import { UnsavedChangesProvider } from "../frame/unsaved-changes-context";
import { WindowsProvider } from "../windows";
import { CompanionNotes } from "./companion-notes";
import type { NoteScope } from "./thread-workspace";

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

type Incoming = {
  id: string;
  project: null;
  t: string;
  adopted: boolean;
  minimumRevision: number;
};
const listPath = "/api/v1/documents/unaffiliated";
const detailPath = (id: string) => `/api/v1/documents/${id}`;
const title = () => screen.queryByRole("textbox", { name: "タイトル" });
const notify = (id: string) =>
  act(() => {
    window.dispatchEvent(new CustomEvent("notes:document-updated", { detail: { id } }));
  });
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

function Host({ scope, choices }: { scope: NoteScope; choices: Map<string, string> }) {
  const [incoming, move] = useState<Incoming | null>(null);
  return (
    <ProjectsProvider>
      <UnsavedChangesProvider>
        <WindowsProvider>
          <button
            type="button"
            onClick={() =>
              move({ id: "A", t: "move-A", project: null, adopted: false, minimumRevision: 6 })
            }
          >
            transfer A
          </button>
          <output data-testid="move-state">
            {incoming ? (incoming.adopted ? "adopted" : "pending") : "idle"}
          </output>
          <CompanionNotes
            scope={scope}
            choices={choices}
            onOpenCreateArea={() => {}}
            incoming={incoming}
            ready={(t) => move((p) => (p && p.t === t && !p.adopted ? { ...p, adopted: true } : p))}
            consume={() => move(null)}
          />
        </WindowsProvider>
      </UnsavedChangesProvider>
    </ProjectsProvider>
  );
}

async function mount(floorCase = false) {
  const docs = ["B", "A"].map((id) => ({
    ...doc(id),
    updated_at: id === "B" ? "2026-12-03" : "2026-12-01",
  }));
  const details = new Map(
    docs.map((d) => [d.id, { ...d, revision: floorCase && d.id === "A" ? 6 : 5 }]),
  );
  const counts = new Map<string, number>();
  const holds = new Map<string, Promise<Response>>();
  const patches: unknown[] = [];
  const choices = new Map<string, string>();
  const scope = { conversation: `s5-${++sequence}`, project: null, locked: false };
  const count = (path: string) => counts.get(path) ?? 0;
  const hold = (path: string) => {
    if (holds.has(path)) throw Error(`duplicate hold: ${path}`);
    let release!: (response: Response) => void;
    holds.set(
      path,
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );
    return (data: unknown, status = 200) =>
      act(async () => {
        release(Response.json(data, { status }));
      });
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input), "https://local.test").pathname;
    if (path === "/api/v1/projects") return Response.json({ projects: [] });
    if (init.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { title: string; expected_revision: number };
      const row = [...details.values()].find((d) => path === detailPath(d.id));
      if (!row) throw Error(`unexpected PATCH ${path}`);
      patches.push({ id: row.id, ...body });
      row.title = body.title;
      row.revision++;
      return Response.json({ document: row });
    }
    counts.set(path, count(path) + 1);
    const next = holds.get(path);
    if (next) {
      holds.delete(path);
      return next;
    }
    if (path === listPath) return Response.json({ documents: docs });
    const row = [...details.values()].find((d) => path === detailPath(d.id));
    if (!row) throw Error(`unexpected GET ${path}`);
    return Response.json({ document: row });
  });
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <Host scope={scope} choices={choices} /> }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(<RouterProvider router={router} />);
  expect(await screen.findByRole("textbox", { name: "タイトル" })).toHaveValue("B");
  const pickA = () => {
    fireEvent.click(screen.getByRole("button", { name: "ノート一覧を開く" }));
    fireEvent.click(screen.getByRole("button", { name: /^A\s*更新者/ }));
  };
  const waitRead = (path: string, n: number) => waitFor(() => expect(count(path)).toBe(n));
  return { docs, patches, pickA, count, hold, waitRead };
}

// Late A GET must not create an editor even briefly. Observe inserted nodes as
// well as the DOM at each response boundary (the drawer has its own search input).
function observeA() {
  const seen: string[] = [];
  const scan = (records: MutationRecord[]) => {
    for (const record of records)
      for (const n of record.addedNodes) {
        if (!(n instanceof Element)) continue;
        const inputs = [n, ...n.querySelectorAll('input[aria-label="タイトル"]')];
        for (const e of inputs)
          if (
            e instanceof HTMLInputElement &&
            e.getAttribute("aria-label") === "タイトル" &&
            e.value === "A"
          )
            seen.push(e.value);
      }
  };
  const observer = new MutationObserver(scan);
  observer.observe(document.body, { childList: true, subtree: true });
  return {
    assertNone: () => {
      scan(observer.takeRecords());
      expect(seen).toEqual([]);
      expect(
        [...document.querySelectorAll<HTMLInputElement>('input[aria-label="タイトル"]')].some(
          (input) => input.value === "A",
        ),
      ).toBe(false);
    },
    stop: () => observer.disconnect(),
  };
}

it.each(["contains A", "fails", "omits A"] as const)(
  "S5a: first A GET during B refresh never exposes A before list %s",
  async (outcome) => {
    const f = await mount();
    const releaseA = f.hold(detailPath("A"));
    f.pickA();
    await f.waitRead(detailPath("A"), 1);
    const seen = observeA();
    try {
      seen.assertNone();
      const before = f.count(listPath);
      const releaseList = f.hold(listPath);
      notify("B");
      await f.waitRead(listPath, before + 1);
      await releaseA({ document: doc("A") });
      seen.assertNone();
      expect(f.patches).toEqual([]);
      if (outcome === "contains A") {
        seen.stop();
        await releaseList({ documents: f.docs });
        expect(await screen.findByRole("textbox", { name: "タイトル" })).toHaveValue("A");
      } else if (outcome === "fails") {
        await releaseList({ error: "offline" }, 503);
        await waitFor(() =>
          expect(screen.getAllByText("ノート一覧を確認できません").length).toBeGreaterThan(0),
        );
        seen.assertNone();
      } else {
        await releaseList({ documents: f.docs.filter((d) => d.id !== "A") });
        expect(screen.queryByText("ノート一覧を読み込み中…")).toBeNull();
        seen.assertNone();
      }
      expect(f.patches).toEqual([]);
    } finally {
      seen.stop();
    }
  },
);

async function composing(floorCase: boolean) {
  const f = await mount(floorCase);
  if (floorCase) fireEvent.click(screen.getByRole("button", { name: "transfer A" }));
  else f.pickA();
  await waitFor(() => expect(title()).toHaveValue("A"));
  expect(screen.getByTestId("move-state")).toHaveTextContent("idle");
  const input = screen.getByRole("textbox", { name: "タイトル" });
  expect(input).not.toHaveAttribute("readonly");
  vi.useFakeTimers();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "A変換中" } });
  const releaseList = f.hold(listPath);
  const before = f.count(listPath);
  notify("B");
  await tick(0);
  expect(f.count(listPath)).toBe(before + 1);
  return { ...f, input, releaseList };
}

it("S5a control: previously verified A keeps the identical composing input", async () => {
  const f = await composing(false);
  expect(title()).toBe(f.input);
  await tick(1000);
  expect(f.patches).toEqual([]);
  await f.releaseList({ documents: f.docs });
  expect(title()).toBe(f.input);
});

it("S5b: adopted A row5/detail6/floor6 keeps DOM across B and commits revision 6 once", async () => {
  const f = await composing(true);
  expect(title()).toBe(f.input);
  await tick(1000);
  expect(f.patches).toEqual([]);
  await f.releaseList({ documents: f.docs.map((d) => (d.id === "B" ? { ...d, revision: 6 } : d)) });
  expect(title()).toBe(f.input);
  expect(f.input).toHaveValue("A変換中");
  await tick(1000);
  expect(f.patches).toEqual([]);
  fireEvent.compositionEnd(f.input);
  await tick(1000);
  expect(f.patches).toEqual([{ id: "A", title: "A変換中", expected_revision: 6 }]);
});

it("S5b guard: own A notice withdraws the adopted editor during B refresh", async () => {
  const f = await composing(true);
  expect(title()).toBe(f.input);
  notify("A");
  expect(f.input.isConnected).toBe(false);
  expect(title()).toBeNull();
  await tick(1000);
  expect(f.patches).toEqual([]);
  await f.releaseList({ documents: f.docs });
});

it("S5b guard: list failure withdraws the adopted editor", async () => {
  const f = await composing(true);
  expect(title()).toBe(f.input);
  await f.releaseList({ error: "offline" }, 503);
  expect(screen.getByText("ノート一覧を確認できません")).toBeInTheDocument();
  expect(f.input.isConnected).toBe(false);
  expect(title()).toBeNull();
  await tick(1000);
  expect(f.patches).toEqual([]);
});
