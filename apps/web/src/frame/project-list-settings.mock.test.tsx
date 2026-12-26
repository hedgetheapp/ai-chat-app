import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { ProjectListContent } from "./project-switcher";
import { type ProjectSummary, ProjectsProvider } from "./projects-context";

function fixture() {
  let projects: ProjectSummary[] = [
    {
      id: "a",
      name: "A",
      status: "active",
      sort_order: 0,
      icon_preset_id: null,
      icon_image_data: null,
    },
    {
      id: "b",
      name: "B",
      status: "active",
      sort_order: 1,
      icon_preset_id: null,
      icon_image_data: null,
    },
    {
      id: "c",
      name: "Old",
      status: "archived",
      sort_order: 2,
      icon_preset_id: null,
      icon_image_data: null,
    },
  ];
  const writes: { id: string; fields: Record<string, unknown> }[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    if (typeof input !== "string") throw new Error("unexpected mock input");
    if (init?.method === "GET" && input === "/api/v1/projects?include_archived=1") {
      return Response.json({ projects });
    }
    if (init?.method === "PATCH" && input.startsWith("/api/v1/projects/")) {
      const id = decodeURIComponent(input.slice("/api/v1/projects/".length));
      const fields = JSON.parse(String(init.body)) as Record<string, unknown>;
      writes.push({ id, fields });
      projects = projects.map((p) => (p.id === id ? { ...p, ...fields } : p));
      return Response.json(projects.find((p) => p.id === id));
    }
    throw new Error("unexpected mock path");
  };
  return { mockFetch, writes };
}

afterEach(() => {
  cleanup();
});

describe("project list ordinary settings with mock fetch only", () => {
  test("keeps archived selection read-only and uses existing edit data for menu reorder", async () => {
    const { mockFetch, writes } = fixture();
    const selected: string[] = [];
    render(
      <ProjectsProvider fetchFn={mockFetch}>
        <ProjectListContent
          isProjectRouteActive={false}
          onSelectProject={(p) => selected.push(p.id)}
        />
      </ProjectsProvider>,
    );
    await screen.findByTestId("project-item-a");
    const toggle = screen.getByRole("button", { name: "アーカイブ済み (1)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByTestId("project-item-c"));
    expect(selected).toEqual(["c"]);
    expect(screen.queryByRole("button", { name: "Old の設定" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "A の設定" }));
    fireEvent.click(screen.getByRole("button", { name: "下へ移動" }));
    await waitFor(() => expect(writes).toEqual([{ id: "a", fields: { sort_order: 2 } }]));
    await waitFor(() => {
      const rows = within(screen.getByRole("list", { name: "現行プロジェクト" })).getAllByTestId(
        /^project-item-/,
      );
      expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
        "project-item-b",
        "project-item-a",
      ]);
    });
  });

  test("saves ordinary icon fields only after a deliberate choice", async () => {
    const { mockFetch, writes } = fixture();
    render(
      <ProjectsProvider fetchFn={mockFetch}>
        <ProjectListContent isProjectRouteActive={false} onSelectProject={() => {}} />
      </ProjectsProvider>,
    );
    await screen.findByTestId("project-item-a");
    fireEvent.click(screen.getByRole("button", { name: "A の設定" }));
    fireEvent.click(screen.getByRole("button", { name: "アイコン変更" }));
    const dialog = screen.getByRole("dialog", { name: "プロジェクトアイコン変更" });
    fireEvent.click(within(dialog).getByRole("button", { name: "チーム" }));
    expect(writes).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(writes).toEqual([
        { id: "a", fields: { icon_preset_id: "users", icon_image_data: null } },
      ]),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "プロジェクトアイコン変更" })).toBeNull(),
    );
  });
});
