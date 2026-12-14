import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectSwitcherSheet } from "./project-switcher";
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

describe("ProjectSwitcherSheet modal focus management (L-2)", () => {
  afterEach(() => {
    cleanup();
  });

  it("moves initial focus to close button, traps Tab inside sheet, and restores focus on Escape", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          projects: [
            { id: "proj-1", name: "議場コア", status: "active", sort_order: 1 },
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
});
