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

function MetadataGuardProbe({
  onReady,
}: {
  onReady: (ctx: ReturnType<typeof useProjects>) => void;
}) {
  const ctx = useProjects();
  onReady(ctx);
  return (
    <div>
      <div data-testid="meta-error">{String(ctx.error)}</div>
      <div data-testid="meta-settings-error">{String(ctx.settingsError)}</div>
      <div data-testid="meta-loaded">{String(ctx.hasLoadedOnce)}</div>
      <ul data-testid="meta-list">
        {ctx.activeProjects.map((p) => (
          <li key={p.id}>
            {p.id}:{p.icon_preset_id ?? "none"}:{p.icon_image_data ?? "no-image"}
          </li>
        ))}
      </ul>
    </div>
  );
}

describe("parseProjectsResponse image degradation and write hold", () => {
  afterEach(() => {
    cleanup();
  });

  it("degrades only invalid icon_image_data to null while keeping valid rows and rejecting bad identity", () => {
    expect(
      parseProjectsResponse({
        projects: [
          {
            id: "p-1",
            name: "BrokenImageWithPreset",
            status: "active",
            sort_order: 0,
            icon_preset_id: "folder",
            icon_image_data: "https://example.invalid/image.png",
          },
          {
            id: "p-2",
            name: "SvgImage",
            status: "active",
            sort_order: 1,
            icon_image_data: "data:image/svg+xml;base64,AAAA",
          },
          {
            id: "p-3",
            name: "Valid",
            status: "active",
            sort_order: 2,
            icon_preset_id: null,
            icon_image_data: "data:image/png;base64,AAAA",
          },
        ],
      }),
    ).toEqual([
      {
        id: "p-1",
        name: "BrokenImageWithPreset",
        status: "active",
        sort_order: 0,
        icon_preset_id: "folder",
        icon_image_data: null,
      },
      {
        id: "p-2",
        name: "SvgImage",
        status: "active",
        sort_order: 1,
        icon_preset_id: null,
        icon_image_data: null,
      },
      {
        id: "p-3",
        name: "Valid",
        status: "active",
        sort_order: 2,
        icon_preset_id: null,
        icon_image_data: "data:image/png;base64,AAAA",
      },
    ]);

    expect(
      parseProjectsResponse({
        projects: [
          {
            id: "p-1",
            name: "BadImageNonString",
            status: "active",
            sort_order: 0,
            icon_image_data: 123,
          },
          { id: "p-2", name: "Good", status: "active", sort_order: 1 },
        ],
      }),
    ).toEqual([
      {
        id: "p-1",
        name: "BadImageNonString",
        status: "active",
        sort_order: 0,
        icon_preset_id: null,
        icon_image_data: null,
      },
      {
        id: "p-2",
        name: "Good",
        status: "active",
        sort_order: 1,
        icon_preset_id: null,
        icon_image_data: null,
      },
    ]);

    expect(
      parseProjectsResponse({
        projects: [
          { id: "", name: "EmptyId", status: "active", sort_order: 0 },
          { id: "p-2", name: "Good", status: "active", sort_order: 1 },
        ],
      }),
    ).toBeNull();

    expect(
      parseProjectsResponse({
        projects: [
          { id: "p-1", name: "BadPreset", status: "active", sort_order: 0, icon_preset_id: 1 },
          { id: "p-2", name: "Good", status: "active", sort_order: 1 },
        ],
      }),
    ).toBeNull();
  });

  it("blocks further writes without calling fetch after refresh failure until a later refresh succeeds", async () => {
    let items = [
      {
        id: "a",
        name: "A",
        status: "active" as const,
        sort_order: 0,
        icon_preset_id: null,
        icon_image_data: null,
      },
      {
        id: "b",
        name: "B",
        status: "active" as const,
        sort_order: 1,
        icon_preset_id: null,
        icon_image_data: null,
      },
    ];
    let failNextGet = false;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : "";
      if (init?.method === "GET") {
        if (failNextGet) {
          return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
        }
        return Response.json({ projects: items });
      }
      if (init?.method === "PATCH" && url.startsWith("/api/v1/projects/")) {
        const id = decodeURIComponent(url.slice("/api/v1/projects/".length));
        const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
        items = items.map((p) => (p.id === id ? { ...p, ...patch } : p));
        return Response.json(items.find((p) => p.id === id));
      }
      throw new Error("unexpected fetch call");
    });

    let latestCtx!: ReturnType<typeof useProjects>;
    render(
      <ProjectsProvider fetchFn={fetchMock}>
        <MetadataGuardProbe onReady={(ctx) => (latestCtx = ctx)} />
      </ProjectsProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("meta-loaded")).toHaveTextContent("true");
    });

    failNextGet = true;
    let moved = true;
    await act(async () => {
      moved = await latestCtx.moveProject("a", 1);
    });
    expect(moved).toBe(false);
    expect(screen.getByTestId("meta-settings-error")).toHaveTextContent("true");

    const callsAfterFailure = fetchMock.mock.calls.length;
    await act(async () => {
      expect(await latestCtx.moveProject("a", 1)).toBe(false);
      expect(
        await latestCtx.saveProjectIcon("a", { icon_preset_id: "folder", icon_image_data: null }),
      ).toBe(false);
      expect(await latestCtx.moveProject("a", 0)).toBe(false);
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterFailure);

    await act(async () => {
      await latestCtx.refetch();
    });
    expect(screen.getByTestId("meta-settings-error")).toHaveTextContent("true");
    const callsAfterFailedRefetch = fetchMock.mock.calls.length;
    await act(async () => {
      expect(await latestCtx.moveProject("a", 1)).toBe(false);
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterFailedRefetch);

    failNextGet = false;
    await act(async () => {
      await latestCtx.refetch();
    });
    expect(screen.getByTestId("meta-settings-error")).toHaveTextContent("false");

    await act(async () => {
      expect(
        await latestCtx.saveProjectIcon("a", { icon_preset_id: "folder", icon_image_data: null }),
      ).toBe(true);
    });
    expect(screen.getByTestId("meta-settings-error")).toHaveTextContent("false");
  });

  it("keeps writes blocked when PATCH fails even if the immediate internal refresh succeeds", async () => {
    const items = [
      {
        id: "a",
        name: "A",
        status: "active" as const,
        sort_order: 0,
        icon_preset_id: null,
        icon_image_data: null,
      },
      {
        id: "b",
        name: "B",
        status: "active" as const,
        sort_order: 1,
        icon_preset_id: null,
        icon_image_data: null,
      },
    ];
    let failPatch = true;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : "";
      if (init?.method === "GET") {
        return Response.json({ projects: items });
      }
      if (init?.method === "PATCH" && url.startsWith("/api/v1/projects/")) {
        if (failPatch) {
          return new Response(JSON.stringify({ error: "patch_failed" }), { status: 500 });
        }
        const id = decodeURIComponent(url.slice("/api/v1/projects/".length));
        const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
        const target = items.find((p) => p.id === id);
        if (target) Object.assign(target, patch);
        return Response.json(target);
      }
      throw new Error("unexpected fetch call");
    });

    let latestCtx!: ReturnType<typeof useProjects>;
    render(
      <ProjectsProvider fetchFn={fetchMock}>
        <MetadataGuardProbe onReady={(ctx) => (latestCtx = ctx)} />
      </ProjectsProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("meta-loaded")).toHaveTextContent("true");
    });

    await act(async () => {
      expect(await latestCtx.moveProject("a", 1)).toBe(false);
    });
    expect(screen.getByTestId("meta-settings-error")).toHaveTextContent("true");

    const callsAfterFailure = fetchMock.mock.calls.length;
    await act(async () => {
      expect(await latestCtx.moveProject("a", 1)).toBe(false);
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterFailure);

    failPatch = false;
    await act(async () => {
      await latestCtx.refetch();
    });
    expect(screen.getByTestId("meta-settings-error")).toHaveTextContent("false");

    await act(async () => {
      expect(await latestCtx.moveProject("a", 1)).toBe(true);
    });
  });
});
