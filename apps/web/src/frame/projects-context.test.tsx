import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectsProvider, parseProjectsResponse, useProjects } from "./projects-context";

function ProjectsProbe() {
  const { projects, hasLoadedOnce, lastFetchedAt, error, refetch } = useProjects();
  return (
    <div>
      <div data-testid="projects-error">{String(error)}</div>
      <div data-testid="projects-loaded">{String(hasLoadedOnce)}</div>
      <div data-testid="projects-last-fetched">{lastFetchedAt ?? "none"}</div>
      <ul data-testid="projects-list">
        {projects.map((p) => (
          <li key={p.id}>
            {p.name}:{p.status}
          </li>
        ))}
      </ul>
      <button type="button" onClick={() => void refetch()}>
        再取得
      </button>
    </div>
  );
}

describe("parseProjectsResponse and ProjectsProvider (I-3b)", () => {
  afterEach(() => {
    cleanup();
  });

  it("rejects rows with missing or unknown status instead of defaulting to active", () => {
    expect(
      parseProjectsResponse({
        projects: [{ id: "p-1", name: "NoStatus", sort_order: 1 }],
      }),
    ).toBeNull();

    expect(
      parseProjectsResponse({
        projects: [{ id: "p-1", name: "UnknownStatus", status: "unknown", sort_order: 1 }],
      }),
    ).toBeNull();

    expect(
      parseProjectsResponse({
        projects: [
          { id: "p-1", name: "ActiveProj", status: "active", sort_order: 1 },
          { id: "p-2", name: "ArchivedProj", status: "archived", sort_order: 2 },
        ],
      }),
    ).toEqual([
      {
        id: "p-1",
        name: "ActiveProj",
        status: "active",
        sort_order: 1,
        icon_preset_id: null,
        icon_image_data: null,
      },
      {
        id: "p-2",
        name: "ArchivedProj",
        status: "archived",
        sort_order: 2,
        icon_preset_id: null,
        icon_image_data: null,
      },
    ]);
  });

  it("shows error on initial invalid status response and recovers on retry", async () => {
    let call = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({
            projects: [{ id: "p-1", name: "Bad", status: "deleted", sort_order: 1 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          projects: [{ id: "p-1", name: "Good", status: "active", sort_order: 1 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProjectsProvider fetchFn={fetchMock} now={() => Date.parse("2026-12-13T10:00:00.000Z")}>
        <ProjectsProbe />
      </ProjectsProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("projects-error")).toHaveTextContent("true");
    });
    expect(screen.getByTestId("projects-loaded")).toHaveTextContent("false");
    expect(screen.getByTestId("projects-list")).toBeEmptyDOMElement();

    fireEvent.click(screen.getByRole("button", { name: "再取得" }));

    await waitFor(() => {
      expect(screen.getByTestId("projects-error")).toHaveTextContent("false");
    });
    expect(screen.getByTestId("projects-loaded")).toHaveTextContent("true");
    expect(screen.getByTestId("projects-list")).toHaveTextContent("Good:active");
  });

  it("preserves previous list and lastFetchedAt when refresh returns invalid status", async () => {
    let call = 0;
    let currentTime = Date.parse("2026-12-13T10:00:00.000Z");
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({
            projects: [{ id: "p-1", name: "Alpha", status: "active", sort_order: 1 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          projects: [{ id: "p-2", name: "Broken", sort_order: 2 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    render(
      <ProjectsProvider fetchFn={fetchMock} now={() => currentTime}>
        <ProjectsProbe />
      </ProjectsProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("projects-list")).toHaveTextContent("Alpha:active");
    });
    expect(screen.getByTestId("projects-last-fetched")).toHaveTextContent(
      "2026-12-13T10:00:00.000Z",
    );

    currentTime = Date.parse("2026-12-13T10:05:00.000Z");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "再取得" }));
    });

    await waitFor(() => {
      expect(screen.getByTestId("projects-error")).toHaveTextContent("true");
    });
    expect(screen.getByTestId("projects-list")).toHaveTextContent("Alpha:active");
    expect(screen.getByTestId("projects-last-fetched")).toHaveTextContent(
      "2026-12-13T10:00:00.000Z",
    );
  });
});
