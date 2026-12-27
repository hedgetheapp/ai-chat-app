import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectListContent, ProjectSwitcherSheet } from "./project-switcher";
import { ProjectsProvider } from "./projects-context";

function SheetHarness({ fetchFn }: { readonly fetchFn: typeof fetch }) {
  const [open, setOpen] = useState(false);
  return (
    <ProjectsProvider fetchFn={fetchFn}>
      <div>
        <button type="button" onClick={() => setOpen(true)} data-testid="open-sheet-btn">
          シートを開く
        </button>
        <button type="button" data-testid="outside-btn">
          外部ボタン
        </button>
        <ProjectSwitcherSheet
          open={open}
          onClose={() => setOpen(false)}
          isProjectRouteActive={false}
        />
      </div>
    </ProjectsProvider>
  );
}

const sheetBoundary = "(min-width: 960px)";

function mockSheetBoundary(initialMatches: boolean) {
  let matches = initialMatches;
  const target = new EventTarget();
  const controlled = {
    get matches() {
      return matches;
    },
    media: sheetBoundary,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  } as MediaQueryList;
  const originalMatchMedia = window.matchMedia.bind(window);
  const matchMedia = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) =>
      query === sheetBoundary ? controlled : originalMatchMedia(query),
    );

  return {
    matchMedia,
    change(next: boolean) {
      matches = next;
      act(() => {
        target.dispatchEvent(Object.assign(new Event("change"), { matches, media: sheetBoundary }));
      });
    },
  };
}

function renderBoundaryHarness() {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(
    async () =>
      new Response(JSON.stringify({ projects: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  const rootRoute = createRootRoute({
    component: () => <SheetHarness fetchFn={fetchMock} />,
  });
  const idx = createRoute({ getParentRoute: () => rootRoute, path: "/", component: () => null });
  const projRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/$projectId",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([idx, projRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
}

describe("ProjectSwitcherSheet modal focus management (L-2)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("moves initial focus to close button, traps Tab inside sheet, and restores focus on Escape", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          projects: [
            { id: "proj-1", name: "コアプロジェクト", status: "active", sort_order: 1 },
            { id: "proj-2", name: "旧案件", status: "archived", sort_order: 2 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const rootRoute = createRootRoute({
      component: () => <SheetHarness fetchFn={fetchMock} />,
    });
    const idx = createRoute({ getParentRoute: () => rootRoute, path: "/", component: () => null });
    const projRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/projects/$projectId",
      component: () => null,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([idx, projRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });

    render(<RouterProvider router={router} />);

    const openBtn = await screen.findByTestId("open-sheet-btn");
    openBtn.focus();
    expect(openBtn).toHaveFocus();

    fireEvent.click(openBtn);

    const sheet = await screen.findByTestId("android-project-sheet");
    const closeBtn = screen.getByRole("button", { name: "閉じる" });
    await waitFor(() => {
      expect(closeBtn).toHaveFocus();
    });

    // Wait for project items to load inside sheet
    const archivedToggle = await screen.findByTestId("archived-projects-toggle");

    // Shift+Tab from first focusable element wraps to last focusable element inside sheet
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(archivedToggle).toHaveFocus();

    // Tab from last focusable element wraps back to first ("閉じる")
    fireEvent.keyDown(document, { key: "Tab" });
    expect(closeBtn).toHaveFocus();

    // Ensure outside button never gets focus while sheet is open
    expect(sheet.contains(document.activeElement)).toBe(true);

    // Escape closes sheet and restores focus to the trigger button
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("android-project-sheet")).not.toBeInTheDocument();
    });
    expect(openBtn).toHaveFocus();
  });

  it("closes an open sheet only when the 960px boundary emits a matching change", async () => {
    const media = mockSheetBoundary(false);
    renderBoundaryHarness();
    const openBtn = await screen.findByTestId("open-sheet-btn");
    openBtn.focus();
    fireEvent.click(openBtn);

    const sheet = await screen.findByTestId("android-project-sheet");
    const closeBtn = screen.getByRole("button", { name: "閉じる" });
    await waitFor(() => expect(closeBtn).toHaveFocus());
    expect(media.matchMedia).toHaveBeenCalledWith("(min-width: 960px)");
    // A non-matching change does not close the sheet.
    media.change(false);
    expect(sheet).toBeInTheDocument();

    media.change(true);
    await waitFor(() => {
      expect(screen.queryByTestId("android-project-sheet")).not.toBeInTheDocument();
    });
    expect(openBtn).toHaveFocus();
  });

  it("keeps the sheet open on mount with an already-matching 960px boundary until a change", async () => {
    const media = mockSheetBoundary(true);
    renderBoundaryHarness();
    const openBtn = await screen.findByTestId("open-sheet-btn");
    openBtn.focus();
    fireEvent.click(openBtn);

    const sheet = await screen.findByTestId("android-project-sheet");
    const closeBtn = screen.getByRole("button", { name: "閉じる" });
    expect(media.matchMedia).toHaveBeenCalledWith("(min-width: 960px)");
    await waitFor(() => expect(closeBtn).toHaveFocus());
    expect(sheet).toBeInTheDocument();
    expect(sheet.contains(document.activeElement)).toBe(true);
  });
});

describe("ProjectListContent attention badge (D-03)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders amber count badge when ready count is positive and hides text/badge when unknown or zero", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          projects: [
            { id: "p1", name: "案件A", status: "active", sort_order: 1 },
            { id: "p2", name: "案件B", status: "active", sort_order: 2 },
            { id: "p3", name: "案件C", status: "active", sort_order: 3 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const { rerender } = render(
      <ProjectsProvider fetchFn={fetchMock}>
        <ProjectListContent showAttention isProjectRouteActive={false} onSelectProject={() => {}} />
      </ProjectsProvider>,
    );

    const p1 = await screen.findByTestId("project-item-p1");
    expect(p1).not.toHaveTextContent("要対応");
    expect(screen.queryByTestId("project-attention-badge-p1")).toBeNull();

    rerender(
      <ProjectsProvider fetchFn={fetchMock}>
        <ProjectListContent
          showAttention
          attentionByProject={
            new Map([
              ["p1", 3],
              ["p2", 0],
            ])
          }
          isProjectRouteActive={false}
          onSelectProject={() => {}}
        />
      </ProjectsProvider>,
    );

    const badge = await screen.findByTestId("project-attention-badge-p1");
    expect(badge).toHaveTextContent("3");
    expect(badge).toHaveAttribute("aria-label", "要対応 3 件");
    expect(badge).toHaveClass("rounded-full", "bg-[#FEF7E0]", "text-[#B06000]");
    expect(screen.queryByTestId("project-attention-badge-p2")).toBeNull();
    expect(screen.queryByTestId("project-attention-badge-p3")).toBeNull();
    expect(screen.getByTestId("project-item-p2")).not.toHaveTextContent("要対応");
    expect(screen.getByTestId("project-item-p3")).not.toHaveTextContent("要対応");
  });
});
