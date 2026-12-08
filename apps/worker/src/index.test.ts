import { describe, expect, it } from "vitest";
import { app } from "./index";

describe("worker /health", () => {
  it("returns 200 with ok json payload", async () => {
    const response = await app.request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      service: "ai-chat-app-worker",
    });
  });
});
