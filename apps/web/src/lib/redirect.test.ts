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

  it("rejects control characters and whitespace anywhere in the value (I-5)", () => {
    expect(sanitizeRelativeRedirect("/ta\tsks")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/tasks\n")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/tasks\r\n")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/\u0007tasks")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/tasks path")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/tasks\u007f")).toBeUndefined();
  });

  it("rejects inputs whose meaning changes under URL normalization (I-5)", () => {
    expect(sanitizeRelativeRedirect("/a/../b")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/a/./b")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/%2e%2e/evil")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/%2E/evil")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/tasks?")).toBeUndefined();
    expect(sanitizeRelativeRedirect("/tasks#")).toBeUndefined();
  });

  it("keeps percent-encoded path segments and normal queries intact (I-5)", () => {
    expect(sanitizeRelativeRedirect("/tasks/%E3%82%BF%E3%82%B9%E3%82%AF")).toBe(
      "/tasks/%E3%82%BF%E3%82%B9%E3%82%AF",
    );
    expect(sanitizeRelativeRedirect("/settings?tab=providers&mode=full")).toBe(
      "/settings?tab=providers&mode=full",
    );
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
