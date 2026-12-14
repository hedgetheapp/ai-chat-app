import { describe, expect, it } from "vitest";
import { sanitizeRelativeRedirect } from "./redirect";

describe("sanitizeRelativeRedirect", () => {
  it("accepts same-origin relative paths starting with a single slash", () => {
    expect(sanitizeRelativeRedirect("/")).toBe("/");
    expect(sanitizeRelativeRedirect("/tasks")).toBe("/tasks");
    expect(sanitizeRelativeRedirect("/settings/providers/p-1/disable")).toBe(
      "/settings/providers/p-1/disable",
    );
    expect(sanitizeRelativeRedirect("/projects/p-1?tab=chat#bottom")).toBe(
      "/projects/p-1?tab=chat#bottom",
    );
  });

  it("rejects protocol-relative URLs starting with double slashes", () => {
    expect(sanitizeRelativeRedirect("//evil.example")).toBeUndefined();
    expect(sanitizeRelativeRedirect("//evil.example/path")).toBeUndefined();
    expect(sanitizeRelativeRedirect("///evil.example")).toBeUndefined();
  });

  it("rejects paths containing backslashes", () => {
    expect(sanitizeRelativeRedirect("/\\evil.example")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/tasks\\nested")).toBeUndefined();
    expect(sanitizeRelativeRedirect("\\evil.example")).toBeUndefined();
  });

  it("rejects strings containing scheme separators (://)", () => {
    expect(sanitizeRelativeRedirect("https://evil.example")).toBeUndefined();
    expect(sanitizeRelativeRedirect("http://localhost:4173/tasks")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/redirect?next=https://evil.example")).toBeUndefined();
  });

  it("rejects non-leading-slash paths, empty strings, and non-string values", () => {
    expect(sanitizeRelativeRedirect("")).toBeUndefined();
    expect(sanitizeRelativeRedirect("tasks")).toBeUndefined();
    expect(sanitizeRelativeRedirect("javascript:alert(1)")).toBeUndefined();
    expect(sanitizeRelativeRedirect(" /tasks")).toBeUndefined();
    expect(sanitizeRelativeRedirect(undefined)).toBeUndefined();
    expect(sanitizeRelativeRedirect(null)).toBeUndefined();
    expect(sanitizeRelativeRedirect(123)).toBeUndefined();
    expect(sanitizeRelativeRedirect(true)).toBeUndefined();
    expect(sanitizeRelativeRedirect(["/tasks"])).toBeUndefined();
    expect(sanitizeRelativeRedirect({ to: "/tasks" })).toBeUndefined();
  });
});
