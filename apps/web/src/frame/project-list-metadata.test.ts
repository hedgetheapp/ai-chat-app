import { describe, expect, test } from "vitest";
import {
  centerSquare,
  planProjectOrder,
  readProjectIconSettings,
  validProjectImage,
} from "./project-list-metadata";

const a = { id: "a", status: "active", sort_order: 0 } as const;
const b = { id: "b", status: "active", sort_order: 1 } as const;
const c = { id: "c", status: "active", sort_order: 2 } as const;
const archived = { id: "z", status: "archived", sort_order: 1 } as const;

describe("ordinary project icon settings", () => {
  test("accepts older responses and explicit null, rejects foreign source and bad data", () => {
    expect(readProjectIconSettings({})).toEqual({ icon_preset_id: null, icon_image_data: null });
    expect(readProjectIconSettings({ icon_preset_id: "folder", icon_image_data: null })).toEqual({
      icon_preset_id: "folder",
      icon_image_data: null,
    });
    expect(readProjectIconSettings({ icon_preset_id: 1 })).toBeNull();
    expect(
      readProjectIconSettings({ icon_image_data: "https://example.invalid/image" }),
    ).toBeNull();
    expect(validProjectImage("data:image/png;base64,AAAA")).toBe(true);
    expect(validProjectImage("data:image/jpeg;base64,QQ==")).toBe(true);
    expect(validProjectImage("data:image/webp;base64,AAAA\n")).toBe(false);
    expect(validProjectImage("data:image/svg+xml;base64,AAAA")).toBe(false);
    expect(validProjectImage("data:image/png;base64,AAA")).toBe(false);
    expect(validProjectImage("data:image/png;base64," + "A".repeat(262144))).toBe(false);
    expect(validProjectImage("data:image/webp;base64,AAAA")).toBe(true);
    expect(validProjectImage("javascript:alert(1)")).toBe(false);
    expect(validProjectImage(123)).toBe(false);
    expect(
      readProjectIconSettings({ icon_preset_id: "folder", icon_image_data: "bad" }),
    ).toBeNull();
    expect(readProjectIconSettings({ icon_image_data: 123 })).toBeNull();
  });
  test("center crop geometry is independent of portrait/landscape", () => {
    expect(centerSquare(300, 100)).toEqual({ x: 100, y: 0, size: 100 });
    expect(centerSquare(100, 300)).toEqual({ x: 0, y: 100, size: 100 });
    expect(centerSquare(128, 128)).toEqual({ x: 0, y: 0, size: 128 });
    expect(() => centerSquare(0, 128)).toThrow();
  });
});

describe("existing sort-order data only", () => {
  test("moves one active item without touching other rows when there is room", () => {
    expect(planProjectOrder([a, b, c, archived], "a", 1)).toEqual({
      expectedIds: ["b", "a", "c"],
      updates: [{ id: "a", sort_order: 1.5 }],
    });
    expect(planProjectOrder([a, b, c, archived], "c", 0)).toEqual({
      expectedIds: ["c", "a", "b"],
      updates: [{ id: "c", sort_order: -1 }],
    });
    expect(planProjectOrder([a, b, c], "a", 2)).toEqual({
      expectedIds: ["b", "c", "a"],
      updates: [{ id: "a", sort_order: 3 }],
    });
  });
  test("ties use a deterministic plan limited to active rows", () => {
    const plan = planProjectOrder(
      [a, { ...b, sort_order: 0 }, { ...c, sort_order: 0 }, archived],
      "a",
      1,
    );
    expect(plan?.expectedIds).toEqual(["b", "a", "c"]);
    expect(plan?.updates).toEqual([
      { id: "a", sort_order: 1 },
      { id: "c", sort_order: 2 },
    ]);
  });
  test("not found, archive, invalid target, and no-op do not change rows", () => {
    expect(planProjectOrder([a, b, archived], "z", 0)).toBeNull();
    expect(planProjectOrder([a, b], "missing", 0)).toBeNull();
    expect(planProjectOrder([a, b], "a", 2)).toBeNull();
    expect(planProjectOrder([a, b], "a", 0)).toEqual({ expectedIds: ["a", "b"], updates: [] });
  });
});
